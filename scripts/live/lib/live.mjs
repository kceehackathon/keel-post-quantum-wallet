// Shared helpers for the live gates (scripts/live/*.mjs). Diana TESTNET only (Cosmos chain qorechain-diana, EVM 9800).
// Secrets: the dev account comes from .env.local; throwaway test accounts are generated on first use and stored in
// .env.live (git-ignored by ".env.*"). Secrets are never printed. Results go to scripts/live/results/<gate>.json.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { JsonRpcProvider, Wallet, hexlify, formatUnits, getBytes, keccak256, Transaction } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import * as qc from "../../lib/qore-cosmos.mjs";
import { requireDevAccount } from "../../lib/env.mjs";

export { qc };
export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const LIVE_ENV = join(REPO, ".env.live");
export const RESULTS = join(REPO, "scripts", "live", "results");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => new Date().toISOString();

// ---------- accounts ----------
function readEnv(p) {
  const env = {};
  if (existsSync(p)) for (const line of readFileSync(p, "utf8").split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m) env[m[1]] = m[2]; }
  return env;
}
export function devAccount() { return { name: "dev", ...requireDevAccount() }; }
/** A throwaway Diana test account by name (created and stored in .env.live on first use). */
export function liveAccount(name) {
  const key = name.toUpperCase();
  let env = readEnv(LIVE_ENV);
  if (!env[`LIVE_${key}_PK`]) {
    if (!existsSync(LIVE_ENV)) writeFileSync(LIVE_ENV, "# Diana TESTNET throwaway accounts for scripts/live. Secrets. Never commit.\n", { mode: 0o600 });
    let pk; do { pk = hexlify(randomBytes(32)); } while (BigInt(pk) === 0n || BigInt(pk) >= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n);
    appendFileSync(LIVE_ENV, `LIVE_${key}_PK=${pk}\nLIVE_${key}_SEED=${hexlify(randomBytes(32))}\n`);
    env = readEnv(LIVE_ENV);
  }
  return { name, privateKey: env[`LIVE_${key}_PK`], ...qc.accountFromKeys(env[`LIVE_${key}_PK`], env[`LIVE_${key}_SEED`]) };
}
/** A fresh ML-DSA-87 key pair that no account has registered (the "wrong key"). */
export const randomMldsa = () => ml_dsa87.keygen(randomBytes(32));

// ---------- REST with back-off ----------
export async function rest(path, body, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(qc.REST + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "user-agent": qc.UA }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
      const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 800) }; }
      if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) { last = { status: res.status, json }; await sleep(2000 * (i + 1)); continue; }
      return { status: res.status, json };
    } catch (e) { last = { status: 0, json: { error: String(e) } }; await sleep(2000 * (i + 1)); }
  }
  return last;
}
export async function getAccount(qor) {
  const r = await rest(`/cosmos/auth/v1beta1/accounts/${qor}`);
  if (r.status !== 200) return null;
  const base = r.json.account.base_account ?? r.json.account;
  return { accountNumber: BigInt(base.account_number ?? 0), sequence: BigInt(base.sequence ?? 0) };
}
export async function uqor(qor) { const b = (await rest(`/cosmos/bank/v1beta1/balances/${qor}`)).json; return BigInt((b.balances ?? []).find((c) => c.denom === "uqor")?.amount ?? 0); }
export async function pqcAccount(qor) { const r = await rest(`/qorechain/pqc/v1/account/${qor}`); return r.status === 200 ? r.json.account : null; }
export async function windowOf(qor) { return (await rest(`/qorechain/pqc/v1/evm_window/${qor}`)).json; }
export async function cosmosHeight() { return BigInt((await rest("/cosmos/base/tendermint/v1beta1/blocks/latest")).json.block.header.height); }
export async function guardChain() {
  const r = await rest("/cosmos/base/tendermint/v1beta1/node_info");
  if (r.json?.default_node_info?.network !== qc.CHAIN_ID) throw new Error(`refusing: network ${r.json?.default_node_info?.network}`);
  const n = await provider.getNetwork();
  if (n.chainId !== qc.EVM_CHAIN_ID) throw new Error(`refusing: EVM chain id ${n.chainId}`);
}
export const windowSummary = (w) => (w?.found ? { live: w.live, opened: w.opened_height, expiry: w.expiry_height, max_txs: w.max_txs, used_txs: w.used_txs, remaining_txs: w.remaining_txs, max_value: w.max_value, used_value: w.used_value, remaining_value: w.remaining_value, allowed_targets: w.allowed_targets, native_only: w.native_only } : { found: false });

// ---------- extra Cosmos messages (field numbers from @qorechain/sdk 0.14.0 / cosmos-sdk) ----------
const te = new TextEncoder();
function varint(n) { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; out.push(b); } while (v > 0n); return out; }
const tag = (f, w) => varint((f << 3) | w);
const fBytes = (f, b) => (b && b.length ? [...tag(f, 2), ...varint(b.length), ...b] : []);
const fStr = (f, s) => fBytes(f, te.encode(s ?? ""));
const fUint = (f, n) => (BigInt(n ?? 0) === 0n ? [] : [...tag(f, 0), ...varint(n)]);
const u8 = (a) => Uint8Array.from(a);
export const msgSend = ({ from, to, amount }) => ({ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: u8([...fStr(1, from), ...fStr(2, to), ...fBytes(3, u8([...fStr(1, "uqor"), ...fStr(2, String(amount))]))]) });
/** MsgRegisterPQCKey (v1) {1 sender, 2 dilithium_pubkey, 3 ecdsa_pubkey, 4 key_type} */
export const msgRegisterV1 = ({ sender, publicKey, ecdsaPubkey, keyType = "hybrid" }) => ({ typeUrl: "/qorechain.pqc.v1.MsgRegisterPQCKey", value: u8([...fStr(1, sender), ...fBytes(2, publicKey), ...fBytes(3, ecdsaPubkey), ...fStr(4, keyType)]) });
/** MsgRotatePQCKey {1 sender, 2 old_public_key, 3 new_public_key, 4 old_signature, 5 new_signature} */
export const msgRotate = ({ sender, oldPublicKey, newPublicKey, oldSignature, newSignature }) => ({ typeUrl: "/qorechain.pqc.v1.MsgRotatePQCKey", value: u8([...fStr(1, sender), ...fBytes(2, oldPublicKey), ...fBytes(3, newPublicKey), ...fBytes(4, oldSignature), ...fBytes(5, newSignature)]) });
/** "qorechain-pqc-rotate-v1|chainId|algo|account|hex(old)|hex(new)" (SDK rotationSignBytes) */
export const rotateSignBytes = ({ account, oldPub, newPub }) => te.encode(`qorechain-pqc-rotate-v1|${qc.CHAIN_ID}|1|${account}|${hexlify(oldPub).slice(2)}|${hexlify(newPub).slice(2)}`);
/** MsgMigratePQCKey {1 sender, 2 old_public_key, 3 new_public_key, 4 new_algorithm_id, 5 old_signature, 6 new_signature} */
export const msgMigrate = ({ sender, oldPublicKey, newPublicKey, newAlgorithmId, oldSignature, newSignature }) => ({ typeUrl: "/qorechain.pqc.v1.MsgMigratePQCKey", value: u8([...fStr(1, sender), ...fBytes(2, oldPublicKey), ...fBytes(3, newPublicKey), ...fUint(4, newAlgorithmId), ...fBytes(5, oldSignature), ...fBytes(6, newSignature)]) });
/** MsgAuthorizeEVMDelegation {1 sender, 2 delegate (0x), 3 blocks} */
export const msgAuthorizeDelegation = ({ sender, delegate, blocks }) => ({ typeUrl: "/qorechain.pqc.v1.MsgAuthorizeEVMDelegation", value: u8([...fStr(1, sender), ...fStr(2, delegate.toLowerCase()), ...fUint(3, blocks)]) });

/**
 * Wrap a signed EVM tx in a Cosmos-lane MsgEthereumTx exactly as the EVM RPC does (layout decoded from our deploy tx
 * 42EF0B36…D559: MsgEthereumTx {5 from (20 B), 6 raw}, body extension ExtensionOptionsEthereumTx, fee in aqor =
 * gasLimit x maxFeePerGas, no signer infos) and broadcast it through the LCD: the second submission route.
 */
export async function broadcastEvmViaLcd(rawHex, fromEvm, gasLimit, maxFeePerGas) {
  const txRaw = wrapEvmTx(rawHex, fromEvm, gasLimit, maxFeePerGas);
  const b = await rest("/cosmos/tx/v1beta1/txs", { tx_bytes: qc.b64(txRaw), mode: "BROADCAST_MODE_SYNC" });
  const tr = b.json?.tx_response;
  return tr ? { code: tr.code, codespace: tr.codespace, txhash: tr.txhash, raw_log: String(tr.raw_log ?? "").slice(0, 700) } : { http: b.status, raw: JSON.stringify(b.json).slice(0, 700) };
}
export function wrapEvmTx(rawHex, fromEvm, gasLimit, maxFeePerGas) {
  const msg = u8([...fBytes(5, getBytes(fromEvm)), ...fBytes(6, getBytes(rawHex))]);
  const anyB = (t, v) => u8([...fStr(1, t), ...fBytes(2, v)]);
  const body = u8([...[...tag(1, 2), ...varint(anyB("/cosmos.evm.vm.v1.MsgEthereumTx", msg).length), ...anyB("/cosmos.evm.vm.v1.MsgEthereumTx", msg)],
    ...(() => { const e = anyB("/cosmos.evm.vm.v1.ExtensionOptionsEthereumTx", u8([])); return [...tag(1023, 2), ...varint(e.length), ...e]; })()]);
  const coin = u8([...fStr(1, "aqor"), ...fStr(2, String(BigInt(gasLimit) * BigInt(maxFeePerGas)))]);
  const feeB = u8([...tag(1, 2), ...varint(coin.length), ...coin, ...fUint(2, gasLimit)]);
  const auth = u8([...tag(2, 2), ...varint(feeB.length), ...feeB]);
  return u8([...fBytes(1, body), ...fBytes(2, auth)]);
}

/**
 * Sign and broadcast a Cosmos tx for `acct`. pqcSecretKey: null = classical only; any ML-DSA-87 secret key = hybrid
 * signed with THAT key (it need not be the registered one). Returns every stage, never throws on refusal.
 */
export async function cosmosTx(acct, messages, { pqcSecretKey = null, gas = null, simulateFirst = true, label = "" } = {}) {
  const out = { label, from: acct.qor, messages: messages.map((m) => m.typeUrl), hybrid: !!pqcSecretKey };
  const a = await getAccount(acct.qor);
  if (!a) return { ...out, error: "account not on chain" };
  out.sequence = String(a.sequence);
  const base = { privateKey: acct.privateKey, pqc: pqcSecretKey ? { secretKey: pqcSecretKey } : null, messages, sequence: a.sequence, accountNumber: a.accountNumber };
  let gasLimit = gas;
  if (simulateFirst) {
    const sim = await rest("/cosmos/tx/v1beta1/simulate", { tx_bytes: qc.b64(qc.buildTx({ ...base, fee: qc.feeFor(5_000_000) }).txBytes) });
    out.simulate = sim.status === 200 ? { ok: true, gas_used: sim.json.gas_info?.gas_used } : { ok: false, http: sim.status, code: sim.json.code, message: String(sim.json.message ?? JSON.stringify(sim.json)).slice(0, 700) };
    if (!gasLimit) gasLimit = sim.status === 200 ? Math.max(200_000, Math.ceil(Number(sim.json.gas_info.gas_used) * 1.3)) : 600_000;
  }
  gasLimit ??= 600_000;
  const fee = qc.feeFor(gasLimit);
  out.gasLimit = gasLimit; out.feeUqor = fee.amount[0].amount;
  const before = await uqor(acct.qor);
  const { txBytes } = qc.buildTx({ ...base, fee });
  const b = await rest("/cosmos/tx/v1beta1/txs", { tx_bytes: qc.b64(txBytes), mode: "BROADCAST_MODE_SYNC" });
  const tr = b.json?.tx_response;
  if (!tr) { out.broadcast = { http: b.status, raw: JSON.stringify(b.json).slice(0, 700) }; return out; }
  out.broadcast = { code: tr.code, codespace: tr.codespace, txhash: tr.txhash, raw_log: String(tr.raw_log ?? "").slice(0, 700) };
  if (tr.code !== 0) { await sleep(3000); out.chargedUqor = String(before - (await uqor(acct.qor))); return out; }
  for (let i = 0; i < 40; i++) {
    const r = await rest(`/cosmos/tx/v1beta1/txs/${tr.txhash}`);
    if (r.status === 200 && r.json.tx_response) { const x = r.json.tx_response; out.result = { code: x.code, codespace: x.codespace, height: x.height, gas_used: x.gas_used, gas_wanted: x.gas_wanted, raw_log: String(x.raw_log ?? "").slice(0, 700) }; break; }
    await sleep(1500);
  }
  out.chargedUqor = String(before - (await uqor(acct.qor)));
  return out;
}

/** Open an EVM window for `acct` (hybrid-signed with its registered key). */
export async function openWindow(acct, { blocks = 2400, maxTxs = 10, maxValue = 10_000_000, allowedTargets = [], nativeOnly = false } = {}) {
  const r = await cosmosTx(acct, [qc.msgOpenEVMWindow({ sender: acct.qor, blocks, maxTxs, maxValue, nativeOnly, allowedTargets })], { pqcSecretKey: acct.pqc.secretKey, label: "open window" });
  if (r.result?.code !== 0) throw new Error("open window failed: " + JSON.stringify(r));
  return r;
}
export async function closeWindow(acct) {
  const r = await cosmosTx(acct, [qc.msgCloseEVMWindow({ sender: acct.qor })], { pqcSecretKey: acct.pqc.secretKey, label: "close window" });
  if (r.result?.code !== 0) throw new Error("close window failed: " + JSON.stringify(r));
  return r;
}
/** Register `acct`'s own ML-DSA-87 key (classical-only bootstrap tx, with proof of possession). */
export async function register(acct) {
  if (await pqcAccount(acct.qor)) return { skipped: "already registered" };
  const proof = qc.mldsaSign(acct.pqc.secretKey, qc.popSignBytes({ chainId: qc.CHAIN_ID, account: acct.qor, publicKey: acct.pqc.publicKey }));
  const msg = qc.msgRegisterPQCKeyV2({ sender: acct.qor, publicKey: acct.pqc.publicKey, ecdsaPubkey: acct.compressedPubkey, keyType: "hybrid", proofOfPossession: proof });
  return cosmosTx(acct, [msg], { pqcSecretKey: null, label: "register" });
}

// ---------- EVM ----------
export const provider = new JsonRpcProvider(qc.EVM_RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
export async function rpc(method, params, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    const res = await fetch(qc.EVM_RPC, { method: "POST", headers: { "content-type": "application/json", "user-agent": qc.UA }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(60_000) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    const text = await res.text(); let j; try { j = JSON.parse(text); } catch { j = { error: { code: res.status, message: text.slice(0, 400) } }; }
    if (res.status === 429 || res.status >= 500 || res.status === 0) { last = j; await sleep(2000 * (i + 1)); continue; }
    return j;
  }
  return last;
}
export async function nonceOf(addr) { return BigInt((await rpc("eth_getTransactionCount", [addr, "pending"])).result); }
export async function weiOf(addr) { return BigInt((await rpc("eth_getBalance", [addr, "latest"])).result); }
export async function evmHeight() { return BigInt((await rpc("eth_blockNumber", [])).result); }
export async function fees() {
  const blk = (await rpc("eth_getBlockByNumber", ["latest", false])).result;
  const base = BigInt(blk.baseFeePerGas ?? 100_000_000_000n);
  const tip = 12_500_000_000n; // eth_gasPrice 112.5 gwei - base 100 gwei (runbook)
  return { maxFeePerGas: base + base / 2n + tip, maxPriorityFeePerGas: tip, baseFee: base };
}
/** Window value a tx consumes: value + gasLimit * maxFeePerGas, wei -> uqor rounded up. */
export const windowCostUqor = (tx) => (BigInt(tx.value ?? 0) + BigInt(tx.gasLimit) * BigInt(tx.maxFeePerGas) + 10n ** 12n - 1n) / 10n ** 12n;

/** Sign (but do not send) a type-2 tx. `tx` fields: to (null = create), data, value, gasLimit, nonce, fees. */
export async function signEvm(acct, tx) {
  const w = new Wallet(acct.privateKey);
  const f = tx.maxFeePerGas ? tx : { ...tx, ...(await fees()) };
  const req = { type: 2, chainId: 9800, nonce: Number(tx.nonce ?? (await nonceOf(acct.evm))), to: tx.to ?? null, data: tx.data ?? "0x", value: BigInt(tx.value ?? 0), gasLimit: BigInt(tx.gasLimit), maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
  if (tx.authorizationList) { req.type = 4; req.authorizationList = tx.authorizationList; }
  const raw = await w.signTransaction(req);
  return { raw, hash: keccak256(raw), req: { ...req, value: String(req.value), gasLimit: String(req.gasLimit), maxFeePerGas: String(req.maxFeePerGas), maxPriorityFeePerGas: String(req.maxPriorityFeePerGas) }, windowCostUqor: String(windowCostUqor({ ...req })) };
}
export async function estimate(from, tx) {
  const r = await rpc("eth_estimateGas", [{ from, to: tx.to ?? undefined, data: tx.data ?? "0x", value: "0x" + BigInt(tx.value ?? 0).toString(16) }]);
  return r.result ? { ok: true, gas: BigInt(r.result) } : { ok: false, error: r.error };
}
/** Submit a signed raw tx and wait for its receipt. Records the refusal exactly as the RPC returns it. */
export async function submitRaw(raw, { wait = true } = {}) {
  const r = await rpc("eth_sendRawTransaction", [raw]);
  if (r.error) return { admitted: false, error: r.error };
  const out = { admitted: true, hash: r.result };
  if (!wait) return out;
  for (let i = 0; i < 60; i++) {
    const rc = (await rpc("eth_getTransactionReceipt", [r.result])).result;
    if (rc) return { ...out, status: Number(rc.status), block: Number(rc.blockNumber), gasUsed: String(BigInt(rc.gasUsed)), effectiveGasPrice: String(BigInt(rc.effectiveGasPrice ?? 0)), feeQOR: formatUnits(BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice ?? 0), 18), contractAddress: rc.contractAddress, logs: rc.logs?.length ?? 0, rawLogs: rc.logs };
    await sleep(1500);
  }
  return { ...out, receipt: "not found after 90 s" };
}
/** Full send: estimate (unless gasLimit given), sign at the pending nonce, submit, wait. Records balance/nonce deltas. */
export async function sendEvm(acct, tx, { label = "" } = {}) {
  const out = { label, from: acct.evm, to: tx.to ?? "(create)", value: String(tx.value ?? 0), calldataBytes: ((tx.data ?? "0x").length - 2) / 2 };
  let gasLimit = tx.gasLimit;
  if (!gasLimit) { const e = await estimate(acct.evm, tx); out.estimate = e.ok ? String(e.gas) : e.error; gasLimit = e.ok ? (e.gas * 115n) / 100n + 10_000n : 1_000_000n; }
  const nonce = await nonceOf(acct.evm); const weiBefore = await weiOf(acct.evm);
  const s = await signEvm(acct, { ...tx, gasLimit, nonce });
  Object.assign(out, { nonce: String(nonce), gasLimit: String(gasLimit), maxFeePerGas: s.req.maxFeePerGas, windowCostUqor: s.windowCostUqor, signedHash: s.hash });
  const r = await submitRaw(s.raw);
  Object.assign(out, r); delete out.rawLogs;
  if (!r.admitted) await sleep(2500);
  out.nonceAfter = String(await nonceOf(acct.evm));
  out.weiCharged = String(weiBefore - (await weiOf(acct.evm)) - (r.admitted ? 0n : 0n));
  return { ...out, _logs: r.rawLogs };
}

// ---------- results ----------
export function record(gate, data) {
  mkdirSync(RESULTS, { recursive: true });
  const p = join(RESULTS, `${gate}.json`);
  const prev = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
  prev.push({ at: now(), ...data });
  writeFileSync(p, JSON.stringify(prev, (k, v) => (typeof v === "bigint" ? v.toString() : k === "_logs" ? undefined : v), 2));
  return p;
}
export const show = (x) => console.log(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : k === "_logs" ? undefined : v), 2));
