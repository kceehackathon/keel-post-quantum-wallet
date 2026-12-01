// Minimal QoreChain Cosmos-lane transaction builder (no extra dependencies: ethers + @noble/post-quantum).
//
// Mirrors the official @qorechain/wallet-adapter 0.6.0 (src/sign-eth.js, src/evm-window.js, src/framing.js)
// and @qorechain/sdk 0.14.0 (MsgRegisterPQCKeyV2 encoder, proofOfPossessionSignBytes). See docs/DEPLOY_RUNBOOK.md.
//
//   account   : eth_secp256k1. 0x address = keccak256(uncompressed pubkey[1:])[12:]; qor1 = bech32("qor", same 20 bytes).
//   classical : secp256k1 over keccak256(SignDoc bytes), 64-byte r||s (low-s), pubkey type /cosmos.evm.crypto.v1.ethsecp256k1.PubKey.
//   hybrid    : ML-DSA-87 (deterministic, empty context) over the v2 sign-bytes
//               "qorechain-pqc-hybrid-v2" || BE64(len chainId) || chainId || BE32(len B0) || B0 || BE32(len A) || A
//               where B0 = TxBody without the extension and A = AuthInfo bytes; the signature goes in TxBody
//               extension_options (field 1023) as /qorechain.pqc.v1.PQCHybridSignature {1: algorithm_id=1, 2: signature}.
import { keccak256, SigningKey, computeAddress, getBytes, hexlify, encodeBase64, decodeBase64 } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

export const CHAIN_ID = "qorechain-diana";
export const EVM_CHAIN_ID = 9800n;
// Browser-safe module (no Node built-ins). In a page, point REST at a same-origin proxy: the public LCD sends no CORS headers (MEASURED).
const ENV = typeof process !== "undefined" && process.env ? process.env : {};
export const REST = ENV.DIANA_REST ?? "https://api-testnet.qore.host";
export const EVM_RPC = ENV.DIANA_RPC ?? "https://evm-testnet.qore.host";
export const UA = "generic-client/1.0";
export const DENOM = "uqor";
export const GAS_PRICE_UQOR = 0.15; // SDK default; chain min_gas_price is 0.1 (MEASURED /cosmos/evm/feemarket/v1/params)

export const TYPE = {
  registerV2: "/qorechain.pqc.v1.MsgRegisterPQCKeyV2",
  openWindow: "/qorechain.pqc.v1.MsgOpenEVMWindow",
  closeWindow: "/qorechain.pqc.v1.MsgCloseEVMWindow",
  hybridSig: "/qorechain.pqc.v1.PQCHybridSignature",
  ethPubKey: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
};
export const ALG_ML_DSA_87 = 1;
const te = new TextEncoder();

// ---------- bech32 (BIP-173) ----------
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i]; }
  return chk;
}
const hrpExpand = (hrp) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); } }
  if (pad) { if (bits > 0) out.push((acc << (to - bits)) & maxv); } else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error("bech32: bad padding");
  return out;
}
export function bech32Encode(hrp, bytes) {
  const data = convertBits(bytes, 8, 5, true);
  const pm = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  const chk = []; for (let i = 0; i < 6; i++) chk.push((pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + data.concat(chk).map((d) => CHARSET[d]).join("");
}
export function bech32Decode(str) {
  const s = str.toLowerCase(); const p = s.lastIndexOf("1"); const hrp = s.slice(0, p);
  const data = [...s.slice(p + 1)].map((c) => { const i = CHARSET.indexOf(c); if (i < 0) throw new Error("bech32: bad char"); return i; });
  if (polymod(hrpExpand(hrp).concat(data)) !== 1) throw new Error("bech32: bad checksum");
  return { hrp, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}
export const evmToQor = (addr0x) => bech32Encode("qor", getBytes(addr0x));
export const qorToEvm = (qor) => hexlify(bech32Decode(qor).bytes);

// ---------- protobuf writer (proto3: default values omitted, fields in number order) ----------
function varint(n) { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; out.push(b); } while (v > 0n); return out; }
const tag = (f, w) => varint((f << 3) | w);
const fBytes = (f, b) => (b && b.length ? [...tag(f, 2), ...varint(b.length), ...b] : []);
const fBytesAlways = (f, b) => [...tag(f, 2), ...varint(b.length), ...b]; // repeated / embedded entries are always written
const fString = (f, s) => fBytes(f, te.encode(s ?? ""));
const fUint = (f, n) => (BigInt(n ?? 0) === 0n ? [] : [...tag(f, 0), ...varint(n)]);
const u8 = (arr) => Uint8Array.from(arr);
const anyMsg = (typeUrl, value) => u8([...fString(1, typeUrl), ...fBytes(2, value)]);

// ---------- messages ----------
/** MsgRegisterPQCKeyV2 {1 sender, 2 public_key, 3 algorithm_id, 4 ecdsa_pubkey, 5 key_type, 6 proof_of_possession} */
export function msgRegisterPQCKeyV2({ sender, publicKey, ecdsaPubkey, keyType = "hybrid", proofOfPossession }) {
  return { typeUrl: TYPE.registerV2, value: u8([...fString(1, sender), ...fBytes(2, publicKey), ...fUint(3, ALG_ML_DSA_87), ...fBytes(4, ecdsaPubkey), ...fString(5, keyType), ...fBytes(6, proofOfPossession)]) };
}
/** "qorechain-pqc-pop-v1|chainId|algo|account|hex(public_key)" (SDK proofOfPossessionSignBytes) */
export const popSignBytes = ({ chainId, account, publicKey }) => te.encode(`qorechain-pqc-pop-v1|${chainId}|${ALG_ML_DSA_87}|${account}|${hexlify(publicKey).slice(2)}`);

/** MsgOpenEVMWindow {1 sender, 2 blocks, 3 max_txs, 4 max_value (uqor string), 5 native_only, 6 allowed_targets[], 7 validators[], 8 staking_validators[], 9 ibc_receivers[]} */
export function msgOpenEVMWindow({ sender, blocks, maxTxs, maxValue, nativeOnly = false, allowedTargets = [] }) {
  const b = BigInt(blocks), t = BigInt(maxTxs), v = BigInt(maxValue);
  if (b < 1n || b > 17280n) throw new Error("blocks must be 1..17280");
  if (t < 1n || t > 1000n) throw new Error("maxTxs must be 1..1000");
  if (v <= 0n) throw new Error("maxValue must be > 0 (uqor; covers value + gasLimit*maxFeePerGas of every tx)");
  if (allowedTargets.length > 16) throw new Error("at most 16 allowedTargets");
  return { typeUrl: TYPE.openWindow, value: u8([...fString(1, sender), ...fUint(2, b), ...fUint(3, t), ...fString(4, v.toString()), ...(nativeOnly ? fUint(5, 1) : []),
    ...allowedTargets.flatMap((a) => fBytesAlways(6, te.encode(a.toLowerCase())))]) };
}
export const msgCloseEVMWindow = ({ sender }) => ({ typeUrl: TYPE.closeWindow, value: u8(fString(1, sender)) });

// ---------- tx encoding ----------
function txBody(messages, memo, extensions = []) {
  return u8([...messages.flatMap((m) => fBytesAlways(1, anyMsg(m.typeUrl, m.value))), ...fString(2, memo),
    ...extensions.flatMap((e) => fBytesAlways(1023, anyMsg(e.typeUrl, e.value)))]);
}
function authInfo(compressedPubkey, sequence, fee) {
  const pubAny = anyMsg(TYPE.ethPubKey, u8(fBytes(1, compressedPubkey)));
  const modeInfo = u8(fBytesAlways(1, u8(fUint(1, 1)))); // single { mode: SIGN_MODE_DIRECT = 1 }
  const signerInfo = u8([...fBytesAlways(1, pubAny), ...fBytesAlways(2, modeInfo), ...fUint(3, sequence)]);
  const coins = fee.amount.flatMap((c) => fBytesAlways(1, u8([...fString(1, c.denom), ...fString(2, c.amount)])));
  const feeMsg = u8([...coins, ...fUint(2, fee.gasLimit)]);
  return u8([...fBytesAlways(1, signerInfo), ...fBytesAlways(2, feeMsg)]);
}
const signDoc = (bodyBytes, authInfoBytes, chainId, accountNumber) => u8([...fBytes(1, bodyBytes), ...fBytes(2, authInfoBytes), ...fString(3, chainId), ...fUint(4, accountNumber)]);
const txRaw = (bodyBytes, authInfoBytes, sigs) => u8([...fBytes(1, bodyBytes), ...fBytes(2, authInfoBytes), ...sigs.flatMap((s) => fBytesAlways(3, s))]);

function be(n, len) { const b = new Uint8Array(len); let v = BigInt(n); for (let i = len - 1; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; } return b; }
export function hybridSignBytesV2(chainId, b0, a) {
  const cid = te.encode(chainId);
  return u8([...te.encode("qorechain-pqc-hybrid-v2"), ...be(cid.length, 8), ...cid, ...be(b0.length, 4), ...b0, ...be(a.length, 4), ...a]);
}
function ethSign(bytes, privateKey) {
  const sig = new SigningKey(privateKey).sign(keccak256(bytes)); // low-s canonical
  return u8([...getBytes(sig.r), ...getBytes(sig.s)]);
}
export const mldsaSign = (sk, msg) => ml_dsa87.sign(msg, sk, { extraEntropy: false }); // deterministic, empty context

/**
 * Build a signed TxRaw. `pqc` = {secretKey} for a hybrid tx, or null for the classical-only bootstrap registration.
 * `simulate: true` leaves the classical signature empty (the node skips signature checks in simulation).
 */
export function buildTx({ privateKey, pqc, messages, fee, sequence, accountNumber, chainId = CHAIN_ID, memo = "" }) {
  const pub = getBytes(new SigningKey(privateKey).compressedPublicKey);
  const a = authInfo(pub, sequence, fee);
  let body = txBody(messages, memo);
  if (pqc) {
    const sigP = mldsaSign(pqc.secretKey, hybridSignBytesV2(chainId, body, a));
    const ext = u8([...fUint(1, ALG_ML_DSA_87), ...fBytes(2, sigP)]);
    body = txBody(messages, memo, [{ typeUrl: TYPE.hybridSig, value: ext }]);
  }
  const sigC = ethSign(signDoc(body, a, chainId, accountNumber), privateKey);
  return { txBytes: txRaw(body, a, [sigC]), bodyBytes: body, authInfoBytes: a };
}
export const feeFor = (gasLimit) => ({ amount: [{ denom: DENOM, amount: String(Math.ceil(Number(gasLimit) * GAS_PRICE_UQOR)) }], gasLimit: BigInt(gasLimit) });

// ---------- keys / addresses ----------
export function accountFromKeys(privateKey, mldsaSeedHex) {
  const evm = computeAddress(privateKey);
  const pqc = ml_dsa87.keygen(getBytes(mldsaSeedHex));
  return { evm, qor: evmToQor(evm), compressedPubkey: getBytes(new SigningKey(privateKey).compressedPublicKey), pqc };
}

// ---------- REST ----------
export async function rest(path, body) {
  const res = await fetch(REST + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "user-agent": UA }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, json };
}
export async function getAccount(qor) {
  const r = await rest(`/cosmos/auth/v1beta1/accounts/${qor}`);
  if (r.status !== 200) return null;
  const acc = r.json.account; const base = acc.base_account ?? acc;
  return { accountNumber: BigInt(base.account_number ?? 0), sequence: BigInt(base.sequence ?? 0), pubKey: base.pub_key ?? null, raw: acc };
}
export const getBalance = async (qor) => (await rest(`/cosmos/bank/v1beta1/balances/${qor}`)).json;
export const getPqcAccount = async (qor) => (await rest(`/qorechain/pqc/v1/account/${qor}`));
export const getWindow = async (qor) => (await rest(`/qorechain/pqc/v1/evm_window/${qor}`)).json;
export const b64 = (u) => encodeBase64(u);
export const fromB64 = (s) => decodeBase64(s);
export const bytesEqual = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export const simulate = (txBytes) => rest("/cosmos/tx/v1beta1/simulate", { tx_bytes: b64(txBytes) });
export const broadcast = (txBytes) => rest("/cosmos/tx/v1beta1/txs", { tx_bytes: b64(txBytes), mode: "BROADCAST_MODE_SYNC" });
export async function waitTx(hash, tries = 40) {
  for (let i = 0; i < tries; i++) { const r = await rest(`/cosmos/tx/v1beta1/txs/${hash}`); if (r.status === 200 && r.json.tx_response) return r.json.tx_response; await new Promise((s) => setTimeout(s, 1500)); }
  throw new Error(`tx ${hash} not found after ${tries} polls`);
}
