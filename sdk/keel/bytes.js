"use strict";
// Uint8Array helpers for sdk/keel (ARCHITECTURE 2.3). Browser-safe: no Buffer, no node: imports, no dependencies.
// The base sdk/bytes.js uses Buffer and is therefore never imported from sdk/keel.

const HEX = "0123456789abcdef";

/** @param {Uint8Array} u8 @returns {string} 0x-prefixed lowercase hex */
function hex(u8) {
  let s = "0x";
  for (let i = 0; i < u8.length; i++) s += HEX[u8[i] >> 4] + HEX[u8[i] & 15];
  return s;
}

/** @param {string} h 0x-prefixed (or bare) even-length hex @returns {Uint8Array} */
function unhex(h) {
  if (typeof h !== "string") throw new TypeError("unhex: expected a string");
  const s = h.startsWith("0x") || h.startsWith("0X") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new RangeError("unhex: not hex");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Concatenate byte arrays. */
function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Big-endian fixed width. @param {bigint|number} n @param {number} len */
function be(n, len) {
  let v = BigInt(n);
  if (v < 0n || v >= 1n << BigInt(8 * len)) throw new RangeError(`value does not fit in ${len} bytes`);
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

/** Big-endian bytes to bigint. */
function beToBig(u8) { let v = 0n; for (const b of u8) v = (v << 8n) | BigInt(b); return v; }

const utf8 = (s) => new TextEncoder().encode(s);
const fromUtf8 = (u8) => new TextDecoder("utf-8", { fatal: true }).decode(u8);

/** Constant-time-ish equality (length leaks; contents compared without early exit). */
function equal(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Standard base64 with padding (RFC 4648 section 4). */
function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 3) {
    const n = (u8[i] << 16) | ((u8[i + 1] ?? 0) << 8) | (u8[i + 2] ?? 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < u8.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < u8.length ? B64[n & 63] : "=");
  }
  return s;
}
/** Strict base64 decode (canonical padding, no whitespace). */
function unb64(s) {
  if (typeof s !== "string" || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new RangeError("unb64: not canonical base64");
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => (s[i + k] === "=" ? 0 : B64.indexOf(s[i + k])));
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  if (b64(out) !== s) throw new RangeError("unb64: not canonical base64");
  return out;
}

/**
 * Overwrite a buffer with zeros. What this does and does not achieve, honestly: it clears THIS Uint8Array's backing
 * store, so a later heap read (or a bug that logs the buffer) finds zeros. It cannot clear copies the engine or a
 * library made (strings, hex conversions, noble's internal expanded keys, WASM linear memory of hash-wasm, the JIT's
 * registers), and JavaScript gives no guarantee the GC has not moved the bytes earlier. It shortens the exposure
 * window; it is not a memory-safety guarantee.
 */
function zeroize(...bufs) { for (const b of bufs) if (b instanceof Uint8Array) b.fill(0); }

/** Cryptographically random bytes from WebCrypto (browser and Node 19+). */
function randomBytes(n) {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") throw new Error("WebCrypto getRandomValues is not available");
  const out = new Uint8Array(n);
  for (let o = 0; o < n; o += 65536) c.getRandomValues(out.subarray(o, Math.min(n, o + 65536)));
  return out;
}

/** WebCrypto SubtleCrypto or a clear error. */
function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw new Error("WebCrypto subtle is not available (needs a secure context in browsers)");
  return s;
}

module.exports = { hex, unhex, cat, be, beToBig, utf8, fromUtf8, equal, b64, unb64, zeroize, randomBytes, subtle };
