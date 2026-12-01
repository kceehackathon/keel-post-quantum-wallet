"use strict";
// Small byte helpers shared by the SDK. No dependencies.

/** @param {Uint8Array} u8 @returns {string} 0x-prefixed lowercase hex */
const hex = (u8) => "0x" + Buffer.from(u8).toString("hex");

/** @param {string} h 0x-prefixed or bare hex @returns {Uint8Array} */
const unhex = (h) => new Uint8Array(Buffer.from(h.replace(/^0x/, ""), "hex"));

/** Concatenate byte arrays. @param {...Uint8Array} parts @returns {Uint8Array} */
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/** Big-endian fixed-width integer. @param {bigint|number} n @param {number} len bytes @returns {Uint8Array} */
const be = (n, len) => {
  let v = BigInt(n);
  if (v < 0n || v >= 1n << BigInt(8 * len)) throw new RangeError(`value does not fit in ${len} bytes`);
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
};

/** @param {string} s @returns {Uint8Array} UTF-8 bytes */
const utf8 = (s) => new TextEncoder().encode(s);

module.exports = { hex, unhex, cat, be, utf8 };
