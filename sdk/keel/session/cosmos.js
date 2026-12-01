"use strict";
// Cosmos sign-bytes decoder for the Approver (ARCHITECTURE 3.3). The Approver never trusts a
// description of a window: it decodes the exact bytes it is asked to sign and checks them itself.
//
// Decodes the hybrid v2 sign bytes (DEPLOY_RUNBOOK 2.4):
//   "qorechain-pqc-hybrid-v2" || BE64(len chainId) || chainId || BE32(len B0) || B0 || BE32(len A) || A
// with B0 = TxBody WITHOUT the PQC extension and A = AuthInfo, and inside them MsgOpenEVMWindow / MsgCloseEVMWindow.
// The proof-of-possession text "qorechain-pqc-pop-v1|<chain>|1|<qor1>|<hex pubkey>" is parsed too.
// The decoder is strict: unknown fields, wire types other than varint/length, trailing bytes, more than one message,
// a memo, a timeout, extensions in B0, more than one signer, fee payers or granters are all refused.
// Browser-safe CommonJS (ethers only, for address derivation).
const { SigningKey, keccak256, getAddress } = require("ethers");
const { hex, utf8, fromUtf8, beToBig, equal } = require("../bytes");

const HYBRID_V2_DOMAIN = "qorechain-pqc-hybrid-v2";
const POP_DOMAIN = "qorechain-pqc-pop-v1";
const TYPE = Object.freeze({
  openWindow: "/qorechain.pqc.v1.MsgOpenEVMWindow",
  closeWindow: "/qorechain.pqc.v1.MsgCloseEVMWindow",
  ethPubKey: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
});

class DecodeError extends Error {
  constructor(message) { super(`BadSignBytes: ${message}`); this.name = "DecodeError"; this.code = "BadSignBytes"; }
}
const fail = (m) => { throw new DecodeError(m); };

/** Read all fields of one protobuf message: [{f, w, v}] with v a bigint (varint) or Uint8Array (length-delimited). */
function fields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let v = 0n, shift = 0n;
    for (let k = 0; k < 10; k++) {
      if (i >= buf.length) fail("truncated varint");
      const b = buf[i++];
      v |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v;
      shift += 7n;
    }
    fail("varint too long");
  };
  while (i < buf.length) {
    const key = varint();
    const f = Number(key >> 3n), w = Number(key & 7n);
    if (f === 0) fail("field number 0");
    if (w === 0) out.push({ f, w, v: varint() });
    else if (w === 2) {
      const len = Number(varint());
      if (i + len > buf.length) fail("truncated bytes");
      out.push({ f, w, v: buf.slice(i, i + len) });
      i += len;
    } else fail(`wire type ${w}`);
  }
  return out;
}

/** Decode `buf` against a field table {num: [name, "string"|"bytes"|"uint"|"bool"|"msg", repeated?]}; unknown fields refused. */
function decode(buf, table, what) {
  const o = {};
  for (const [, [name, , rep]] of Object.entries(table)) if (rep) o[name] = [];
  const seen = new Set();
  for (const { f, w, v } of fields(buf)) {
    const t = table[f];
    if (!t) fail(`${what}: unknown field ${f}`);
    const [name, type, rep] = t;
    if (!rep && seen.has(f)) fail(`${what}: field ${name} repeated`);
    seen.add(f);
    let val;
    if (type === "uint" || type === "bool") { if (w !== 0) fail(`${what}.${name}: wire type`); val = type === "bool" ? (v === 1n ? true : v === 0n ? false : fail(`${what}.${name}: bool`)) : v; }
    else { if (w !== 2) fail(`${what}.${name}: wire type`); val = type === "string" ? str(v, `${what}.${name}`) : v; }
    if (rep) o[name].push(val); else o[name] = val;
  }
  return o;
}
const str = (u8, what) => { try { return fromUtf8(u8); } catch { return fail(`${what}: not UTF-8`); } };

const T_ANY = { 1: ["typeUrl", "string"], 2: ["value", "bytes"] };
const T_BODY = { 1: ["messages", "bytes", true], 2: ["memo", "string"], 3: ["timeoutHeight", "uint"], 1023: ["extensionOptions", "bytes", true], 2047: ["nonCriticalExtensionOptions", "bytes", true] };
const T_OPEN = { 1: ["sender", "string"], 2: ["blocks", "uint"], 3: ["maxTxs", "uint"], 4: ["maxValue", "string"], 5: ["nativeOnly", "bool"],
  6: ["allowedTargets", "string", true], 7: ["validators", "string", true], 8: ["stakingValidators", "string", true], 9: ["ibcReceivers", "string", true] };
const T_CLOSE = { 1: ["sender", "string"] };
const T_AUTH = { 1: ["signerInfos", "bytes", true], 2: ["fee", "bytes"], 3: ["tip", "bytes"] };
const T_SIGNER = { 1: ["publicKey", "bytes"], 2: ["modeInfo", "bytes"], 3: ["sequence", "uint"] };
const T_MODE = { 1: ["single", "bytes"], 2: ["multi", "bytes"] };
const T_SINGLE = { 1: ["mode", "uint"] };
const T_FEE = { 1: ["amount", "bytes", true], 2: ["gasLimit", "uint"], 3: ["payer", "string"], 4: ["granter", "string"] };
const T_COIN = { 1: ["denom", "string"], 2: ["amount", "string"] };
const T_PUB = { 1: ["key", "bytes"] };

/** Split the v2 hybrid framing. @returns {{chainId: string, bodyBytes: Uint8Array, authInfoBytes: Uint8Array}} */
function splitHybridV2(sb) {
  const d = utf8(HYBRID_V2_DOMAIN);
  if (!(sb instanceof Uint8Array) || sb.length < d.length + 16) fail("too short");
  if (!equal(sb.slice(0, d.length), d)) fail("not hybrid v2 sign bytes");
  let i = d.length;
  const take = (n) => { if (i + n > sb.length) fail("truncated framing"); const s = sb.slice(i, i + n); i += n; return s; };
  const cl = beToBig(take(8)); if (cl > 128n) fail("chain id length");
  const chainId = str(take(Number(cl)), "chainId");
  const b0 = take(Number(beToBig(take(4))));
  const a = take(Number(beToBig(take(4))));
  if (i !== sb.length) fail("trailing bytes after AuthInfo");
  return { chainId, bodyBytes: b0, authInfoBytes: a };
}

/** EVM address of a 33-byte compressed eth_secp256k1 key. */
function addressOfCompressed(pk) {
  let un;
  try { un = SigningKey.computePublicKey(hex(pk), false); } catch { fail("signer public key is not a secp256k1 point"); }
  return getAddress("0x" + keccak256("0x" + un.slice(4)).slice(-40));
}

function decodeAuthInfo(a) {
  const ai = decode(a, T_AUTH, "AuthInfo");
  if (ai.signerInfos.length !== 1) fail("exactly one signer expected");
  if (ai.tip !== undefined) fail("AuthInfo.tip is not allowed");
  const si = decode(ai.signerInfos[0], T_SIGNER, "SignerInfo");
  const pkAny = decode(si.publicKey ?? fail("SignerInfo.publicKey missing"), T_ANY, "PubKey Any");
  if (pkAny.typeUrl !== TYPE.ethPubKey) fail(`signer key type ${pkAny.typeUrl}`);
  const pub = decode(pkAny.value ?? new Uint8Array(), T_PUB, "PubKey");
  if (!pub.key || pub.key.length !== 33) fail("signer key must be 33-byte compressed");
  const mode = decode(si.modeInfo ?? fail("modeInfo missing"), T_MODE, "ModeInfo");
  if (!mode.single || mode.multi) fail("single SIGN_MODE_DIRECT expected");
  if ((decode(mode.single, T_SINGLE, "ModeInfo.single").mode ?? 0n) !== 1n) fail("SIGN_MODE_DIRECT (1) expected");
  const fee = decode(ai.fee ?? fail("fee missing"), T_FEE, "Fee");
  if (fee.payer || fee.granter) fail("fee payer / granter not allowed");
  const coins = fee.amount.map((c) => decode(c, T_COIN, "Coin"));
  return { signer: addressOfCompressed(pub.key), signerPubkey: pub.key, sequence: si.sequence ?? 0n, fee: { coins, gasLimit: fee.gasLimit ?? 0n } };
}

function decodeMessage(anyBytes) {
  const any = decode(anyBytes, T_ANY, "Any");
  const v = any.value ?? new Uint8Array();
  if (any.typeUrl === TYPE.openWindow) {
    const m = decode(v, T_OPEN, "MsgOpenEVMWindow");
    if (!/^[0-9]+$/.test(m.maxValue ?? "")) fail("max_value must be a decimal uqor string");
    return { type: "open-window", typeUrl: any.typeUrl, sender: m.sender ?? "", blocks: m.blocks ?? 0n, maxTxs: m.maxTxs ?? 0n, maxValueUqor: BigInt(m.maxValue),
      nativeOnly: m.nativeOnly ?? false, allowedTargets: m.allowedTargets, validators: m.validators, stakingValidators: m.stakingValidators, ibcReceivers: m.ibcReceivers };
  }
  if (any.typeUrl === TYPE.closeWindow) return { type: "close-window", typeUrl: any.typeUrl, sender: decode(v, T_CLOSE, "MsgCloseEVMWindow").sender ?? "" };
  return fail(`message type ${any.typeUrl} is not one the Approver signs`);
}

/**
 * Decode hybrid v2 sign bytes into chain id, the single message, signer and fee.
 * @param {Uint8Array} signBytes
 * @returns {{chainId: string, message: object, signer: string, sequence: bigint, fee: {coins: {denom: string, amount: string}[], gasLimit: bigint}}}
 */
function decodeHybridSignBytes(signBytes) {
  const { chainId, bodyBytes, authInfoBytes } = splitHybridV2(signBytes);
  const body = decode(bodyBytes, T_BODY, "TxBody");
  if (body.messages.length !== 1) fail("exactly one message expected");
  if (body.memo) fail("memo not allowed");
  if (body.timeoutHeight) fail("timeout height not allowed");
  if (body.extensionOptions.length || body.nonCriticalExtensionOptions.length) fail("B0 must not carry extensions");
  return { chainId, message: decodeMessage(body.messages[0]), ...decodeAuthInfo(authInfoBytes), bodyBytes, authInfoBytes };
}

// BIP-173 bech32 encoder (independent of scripts/lib/qore-cosmos.mjs on purpose: the Approver checks the sender with
// its own code; session.inpage_encoder_equals_official_sdk compares both with @qorechain/sdk).
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i]; }
  return chk;
}
/** 0x address -> qor1 (same 20 bytes). */
function qorOf(addr0x) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr0x)) fail("address");
  const bytes = []; for (let i = 0; i < 20; i++) bytes.push(parseInt(addr0x.slice(2 + 2 * i, 4 + 2 * i), 16));
  const data = []; let acc = 0, bits = 0;
  for (const v of bytes) { acc = (acc << 8) | v; bits += 8; while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); } }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const hrp = "qor";
  const exp = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  const pm = polymod(exp.concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  const chk = []; for (let i = 0; i < 6; i++) chk.push((pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + data.concat(chk).map((d) => CHARSET[d]).join("");
}

/** Parse "qorechain-pqc-pop-v1|<chain>|<alg>|<qor1>|<hex pubkey>". */
function decodePopText(bytes) {
  let s;
  try { s = fromUtf8(bytes); } catch { return fail("possession text is not UTF-8"); }
  const p = s.split("|");
  if (p.length !== 5 || p[0] !== POP_DOMAIN) fail("not a possession-proof text");
  if (!/^[0-9]+$/.test(p[2])) fail("algorithm");
  if (!/^qor1[02-9ac-hj-np-z]+$/.test(p[3])) fail("account");
  if (!/^[0-9a-f]+$/.test(p[4]) || p[4].length % 2) fail("public key hex");
  return { chainId: p[1], algorithmId: Number(p[2]), account: p[3], publicKeyHex: "0x" + p[4], text: s };
}

module.exports = { HYBRID_V2_DOMAIN, POP_DOMAIN, TYPE, DecodeError, fields, splitHybridV2, decodeHybridSignBytes, decodePopText, addressOfCompressed, qorOf };
