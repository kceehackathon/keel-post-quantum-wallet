// The in-page SessionProvider (ARCHITECTURE 3.4, DEPLOY_RUNBOOK 2-3). ESM, for the browser and
// Node scripts. It WRAPS scripts/lib/qore-cosmos.mjs (byte-identical to @qorechain/wallet-adapter 0.6.0 and
// @qorechain/sdk 0.14.0; checked again by session.inpage_encoder_equals_official_sdk) and adds only what a browser
// needs on top of it:
//   - the ML-DSA-87 half comes from the Approver (`coSign`, `proveOwnership`); the page never holds the strong key.
//     qore-cosmos's buildTx signs the hybrid half itself from a secret key, so this file builds B0 and A with
//     buildTx(pqc: null), lets the Approver sign hybridSignBytesV2(chainId, B0, A), and then appends the extension
//     (TxBody field 1023) and signs the SignDoc classically; the result is byte-identical to buildTx with the key;
//   - the LCD base URL is a parameter (default "/lcd", the same-origin rewrite of D72: the public LCD sends no CORS
//     headers), and `fetch` is injectable;
//   - the wallet key is unwrapped only for the moment of each classical signature (`withPrivateKey`).
// The Cosmos sequence is the EVM nonce: callers must re-read the `pending` EVM nonce after every window tx
// (KeelClient does, advancesEvmNonce = true).
import * as qc from "./qore-cosmos.mjs";
import { SigningKey, computeAddress, getBytes, keccak256 } from "ethers";
import providerMod from "./provider.js";
import pqkeyMod from "../pqkey.js";
import bytesMod from "../bytes.js";

const { checkWindowArgs, ProviderError } = providerMod;
const { verify, publicKeyOf, signWithSeed } = pqkeyMod;
const { b64, unb64, equal } = bytesMod;

export const GAS = Object.freeze({ register: 600_000, window: 400_000, close: 300_000 }); // docs values (DEPLOY_RUNBOOK 2.3-2.4)

// ---- the few protobuf bytes appended after qore-cosmos's B0 (same rules as its writer: proto3, fields in order) ----
function varint(n) { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; out.push(b); } while (v > 0n); return out; }
const tag = (f, w) => varint((f << 3) | w);
const lenField = (f, b) => [...tag(f, 2), ...varint(b.length), ...b];
const optBytes = (f, b) => (b && b.length ? lenField(f, b) : []);
const optUint = (f, n) => (BigInt(n ?? 0) === 0n ? [] : [...tag(f, 0), ...varint(n)]);
const te = new TextEncoder();
const u8 = (a) => Uint8Array.from(a);

/** TxBody with the PQC extension = B0 || field 1023 Any{PQCHybridSignature{1: 1, 2: sig}} (B0 has no extension). */
export function bodyWithExtension(b0, pqSig) {
  const ext = u8([...optUint(1, qc.ALG_ML_DSA_87), ...optBytes(2, pqSig)]);
  const any = u8([...optBytes(1, te.encode(qc.TYPE.hybridSig)), ...optBytes(2, ext)]);
  return u8([...b0, ...lenField(1023, any)]);
}
const signDoc = (body, a, chainId, accountNumber) => u8([...optBytes(1, body), ...optBytes(2, a), ...optBytes(3, te.encode(chainId)), ...optUint(4, accountNumber)]);
const txRaw = (body, a, sig) => u8([...optBytes(1, body), ...optBytes(2, a), ...lenField(3, sig)]);
function ethSign(bytes, privateKey) { const s = new SigningKey(privateKey).sign(keccak256(bytes)); return u8([...getBytes(s.r), ...getBytes(s.s)]); }

/**
 * Unsigned parts of a hybrid tx: B0 and A (from qore-cosmos buildTx with pqc = null) and the v2 sign bytes.
 * @returns {{bodyBytes: Uint8Array, authInfoBytes: Uint8Array, signBytes: Uint8Array}}
 */
export function hybridParts({ privateKey, messages, fee, sequence, accountNumber, chainId = qc.CHAIN_ID }) {
  const { bodyBytes, authInfoBytes } = qc.buildTx({ privateKey, pqc: null, messages, fee, sequence, accountNumber, chainId });
  return { bodyBytes, authInfoBytes, signBytes: qc.hybridSignBytesV2(chainId, bodyBytes, authInfoBytes) };
}

/** Assemble the signed hybrid TxRaw from B0, A and the Approver's ML-DSA-87 signature. */
export function assembleHybrid({ privateKey, bodyBytes, authInfoBytes, pqSig, accountNumber, chainId = qc.CHAIN_ID }) {
  const body = bodyWithExtension(bodyBytes, pqSig);
  return { txBytes: txRaw(body, authInfoBytes, ethSign(signDoc(body, authInfoBytes, chainId, accountNumber), privateKey)), bodyBytes: body, authInfoBytes };
}

/** Classical-only registration tx (the bootstrap-exempt first tx), entirely by qore-cosmos. */
export function registrationTx({ privateKey, sender, publicKey, proof, sequence, accountNumber, chainId = qc.CHAIN_ID, gas = GAS.register }) {
  const ecdsaPubkey = getBytes(new SigningKey(privateKey).compressedPublicKey);
  const msg = qc.msgRegisterPQCKeyV2({ sender, publicKey, ecdsaPubkey, keyType: "hybrid", proofOfPossession: proof });
  return qc.buildTx({ privateKey, pqc: null, messages: [msg], fee: qc.feeFor(gas), sequence, accountNumber, chainId });
}

/**
 * Create the in-page provider.
 * @param {object} o
 * @param {(address: string, fn: (privateKeyHex: string) => Promise<any>) => Promise<any>} o.withPrivateKey wallet key access
 *   (WalletKey.withPrivateKey, bound per address)
 * @param {string} [o.lcd] LCD base URL (default "/lcd"; Node scripts pass https://api-testnet.qore.host)
 * @param {Function} [o.fetch] fetch implementation (default globalThis.fetch)
 * @param {string} [o.chainId] Cosmos chain id (default qorechain-diana)
 * @param {{register?: number, window?: number, close?: number}} [o.gas] gas limits (no simulation: one Approver prompt per tx)
 * @param {{pollMs?: number, tries?: number}} [o.poll] inclusion polling
 */
export function createInpageProvider(o) {
  if (typeof o?.withPrivateKey !== "function") throw new ProviderError("BadConfig", "withPrivateKey is required");
  const lcd = (o.lcd ?? "/lcd").replace(/\/+$/, "");
  const doFetch = o.fetch ?? globalThis.fetch?.bind(globalThis);
  const chainId = o.chainId ?? qc.CHAIN_ID;
  const gas = { ...GAS, ...(o.gas ?? {}) };
  const poll = { pollMs: 1500, tries: 40, ...(o.poll ?? {}) };

  async function rest(path, body) {
    const res = await doFetch(lcd + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
    return { status: res.status, json };
  }
  async function account(qor) {
    const r = await rest(`/cosmos/auth/v1beta1/accounts/${qor}`);
    if (r.status !== 200 || !r.json.account) throw new ProviderError("NotFunded", `${qor} is not on chain yet (fund it first)`);
    const base = r.json.account.base_account ?? r.json.account;
    return { accountNumber: BigInt(base.account_number ?? 0), sequence: BigInt(base.sequence ?? 0) };
  }
  async function registered(qor) {
    const r = await rest(`/qorechain/pqc/v1/account/${qor}`);
    return r.status === 200 && r.json.account ? unb64(r.json.account.public_key) : null;
  }
  async function broadcastAndWait(txBytes, label) {
    const b = await rest("/cosmos/tx/v1beta1/txs", { tx_bytes: b64(txBytes), mode: "BROADCAST_MODE_SYNC" });
    const tr = b.json?.tx_response;
    if (!tr || tr.code !== 0) throw new ProviderError("Refused", `${label}: broadcast refused: ${JSON.stringify(b.json).slice(0, 300)}`);
    for (let i = 0; i < poll.tries; i++) {
      const r = await rest(`/cosmos/tx/v1beta1/txs/${tr.txhash}`);
      if (r.status === 200 && r.json.tx_response) {
        const res = r.json.tx_response;
        if (res.code !== 0) throw new ProviderError("Failed", `${label}: tx ${tr.txhash} failed code ${res.code}: ${res.raw_log}`);
        return { txHash: res.txhash, height: BigInt(res.height) };
      }
      await new Promise((s) => setTimeout(s, poll.pollMs));
    }
    throw new ProviderError("Timeout", `${label}: ${tr.txhash} not included after ${poll.tries} polls`);
  }
  async function hybrid(address, messages, coSign, display, label, gasLimit) {
    const qor = qc.evmToQor(address);
    const pk = await registered(qor);
    if (!pk) throw new ProviderError("NoPqKey", "register the Approver key first");
    const acc = await account(qor);
    const fee = qc.feeFor(gasLimit);
    const parts = await o.withPrivateKey(address, async (privateKey) => hybridParts({ privateKey, messages, fee, sequence: acc.sequence, accountNumber: acc.accountNumber, chainId }));
    const pqSig = await coSign(parts.signBytes, display); // the Approver decodes and checks these bytes itself
    if (!verify(pqSig, parts.signBytes, pk)) throw new ProviderError("BadHybridSignature", "the Approver's signature does not verify under the registered key");
    const { txBytes } = await o.withPrivateKey(address, async (privateKey) => assembleHybrid({ privateKey, bodyBytes: parts.bodyBytes, authInfoBytes: parts.authInfoBytes, pqSig, accountNumber: acc.accountNumber, chainId }));
    return broadcastAndWait(txBytes, label);
  }

  const provider = {
    id: "inpage",
    advancesEvmNonce: true,
    capabilities: () => ({ registerKey: true, openWindow: true, closeWindow: true, queryWindow: true }),

    async registerKey({ address, pqPublicKey, proveOwnership }) {
      const qor = qc.evmToQor(address);
      const have = await registered(qor);
      if (have) {
        if (equal(have, pqPublicKey)) return { txHash: null, alreadyRegistered: true };
        throw new ProviderError("KeyRegistered", "a DIFFERENT PQC key is registered for this account");
      }
      const acc = await account(qor);
      const pop = qc.popSignBytes({ chainId, account: qor, publicKey: pqPublicKey });
      const proof = await proveOwnership(pop);
      if (!verify(proof, pop, pqPublicKey)) throw new ProviderError("BadPossession", "the possession proof does not verify");
      const { txBytes } = await o.withPrivateKey(address, async (privateKey) => registrationTx({ privateKey, sender: qor, publicKey: pqPublicKey, proof, sequence: acc.sequence, accountNumber: acc.accountNumber, chainId, gas: gas.register }));
      const r = await broadcastAndWait(txBytes, "register");
      return { txHash: r.txHash };
    },

    async openWindow(a) {
      checkWindowArgs(a);
      const msg = qc.msgOpenEVMWindow({ sender: qc.evmToQor(a.address), blocks: a.blocks, maxTxs: a.maxTxs, maxValue: a.maxValueUqor, allowedTargets: a.allowedTargets });
      const r = await hybrid(a.address, [msg], a.coSign, { blocks: a.blocks, maxTxs: a.maxTxs, maxValueUqor: a.maxValueUqor, allowedTargets: [...a.allowedTargets] }, "window", gas.window);
      const w = await provider.queryWindow({ address: a.address });
      return { txHash: r.txHash, openedAtBlock: r.height, untilBlock: w ? w.untilBlock : r.height + BigInt(a.blocks) };
    },

    async closeWindow({ address, coSign }) {
      const r = await hybrid(address, [qc.msgCloseEVMWindow({ sender: qc.evmToQor(address) })], coSign, { close: true }, "close", gas.close);
      return { txHash: r.txHash };
    },

    async queryWindow({ address }) {
      const w = (await rest(`/qorechain/pqc/v1/evm_window/${qc.evmToQor(address)}`)).json;
      if (!w?.found || !w.live) return null;
      const latest = (await rest("/cosmos/base/tendermint/v1beta1/blocks/latest")).json;
      const h = BigInt(latest?.block?.header?.height ?? latest?.sdk_block?.header?.height ?? 0);
      if (h === 0n) throw new ProviderError("Unavailable", "could not read the latest height");
      return { untilBlock: h + BigInt(w.remaining_blocks), txsLeft: Number(w.remaining_txs), valueLeftUqor: BigInt(w.remaining_value), targets: (w.allowed_targets ?? []).map((t) => t.toLowerCase()) };
    },
  };
  return provider;
}

/**
 * Register the ML-DSA-87 key of an account whose holder has BOTH of its keys at hand: the recovery sheet's safe
 * account (D27: KeelAccounts accepts a safe account only once it has its own registered key). The Approver derives both
 * keys from the 24 words (sdk/keel/sheet.js) right after the sheet is confirmed, and calls this once the safe account
 * holds a little QOR for the fee: a classical-only MsgRegisterPQCKeyV2 (the account's first tx, bootstrap-exempt) with a
 * proof of possession signed by the safe account's own ML-DSA key. Nothing is kept: the caller wipes the seed.
 * @param {{privateKey: string, mldsaSeed: Uint8Array, lcd?: string, fetch?: Function, chainId?: string, poll?: object}} o
 * @returns {Promise<{address: string, txHash: string|null, alreadyRegistered?: boolean}>}
 */
export async function registerOwnKey(o) {
  const { privateKey, mldsaSeed } = o;
  const address = computeAddress(new SigningKey(privateKey).publicKey);
  const pqPublicKey = publicKeyOf(mldsaSeed);
  const p = createInpageProvider({ lcd: o.lcd, fetch: o.fetch, chainId: o.chainId, poll: o.poll, withPrivateKey: async (_a, fn) => fn(privateKey) });
  const r = await p.registerKey({ address, pqPublicKey, proveOwnership: async (pop) => signWithSeed(mldsaSeed, pop).sig });
  return { address, ...r };
}

/** The account's spendable uqor (bank balance), or 0n when it is not on chain yet. */
export async function uqorBalance({ address, lcd = "/lcd", fetch: f }) {
  const doFetch = f ?? globalThis.fetch?.bind(globalThis);
  const res = await doFetch(`${lcd.replace(/\/+$/, "")}/cosmos/bank/v1beta1/balances/${qc.evmToQor(address)}`);
  if (res.status !== 200) return 0n;
  const j = await res.json();
  return BigInt((j.balances ?? []).find((c) => c.denom === qc.DENOM)?.amount ?? 0);
}

export { qc as qoreCosmos };
