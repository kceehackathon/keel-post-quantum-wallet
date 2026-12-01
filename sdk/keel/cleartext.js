"use strict";
// ClearText primitives: a byte-identical mirror of contracts/app/lib/ClearText.sol (ARCHITECTURE 7.3).
// Browser-safe CommonJS: no Buffer, no node: imports. Output is printable ASCII (0x20-0x7E) with LF separators,
// no trailing LF, at most 1,024 bytes. Test: cleartext.parity_10000_random (JS vs the Solidity harness).
const { keccak_256 } = require("@noble/hashes/sha3.js");

const MAX_TEXT_BYTES = 1024;
const MAX_SYMBOL_BYTES = 32;
const U256 = (1n << 256n) - 1n;
const U64 = (1n << 64n) - 1n;
const CHAIN_NAMES = Object.freeze({ 9800: "QoreChain Diana", 31337: "Local test chain" });

/** Error with the Solidity error's name as `code` (TextTooLong, BadSymbol, WrongChain, BadValue). */
class ClearTextError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "ClearTextError";
    this.code = code;
  }
}

const big = (v, max = U256, what = "value") => {
  let b;
  try { b = typeof v === "bigint" ? v : BigInt(v); } catch { throw new ClearTextError("BadValue", `${what} is not an integer`); }
  if (b < 0n || b > max) throw new ClearTextError("BadValue", `${what} out of range`);
  return b;
};

const HEX = "0123456789abcdef";
const toHex = (u8) => { let s = ""; for (const b of u8) s += HEX[b >> 4] + HEX[b & 15]; return s; };
const ascii = (s) => { const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };

/** Decimal integer, no separators, no leading zeros ("0" for zero). @param {bigint|number|string} v */
const formatUint = (v) => big(v).toString(10);

/** Check a symbol: 1-32 characters, each 0x21-0x7E. @returns {string} the symbol */
function checkSymbol(sym) {
  if (typeof sym !== "string" || sym.length === 0 || sym.length > MAX_SYMBOL_BYTES) throw new ClearTextError("BadSymbol", "symbol length");
  for (let i = 0; i < sym.length; i++) {
    const c = sym.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) throw new ClearTextError("BadSymbol", "symbol character");
  }
  return sym;
}

/**
 * Amount: integer part + "." + fraction with trailing zeros trimmed but at least 2 digits + " " + symbol.
 * Nothing is rounded. @param {bigint} v base units @param {number} decimals 0-255 @param {string} symbol
 */
function formatAmount(v, decimals, symbol) {
  const dec = Number(big(decimals, 255n, "decimals"));
  let s = big(v, U256, "amount").toString(10);
  if (s.length <= dec) s = "0".repeat(dec + 1 - s.length) + s;
  const intPart = s.slice(0, s.length - dec);
  let frac = s.slice(s.length - dec);
  while (frac.length < 2) frac += "0";
  let f = frac.length;
  while (f > 2 && frac[f - 1] === "0") f--;
  return `${intPart}.${frac.slice(0, f)} ${checkSymbol(symbol)}`;
}

const addrBytes = (a) => {
  if (a instanceof Uint8Array) { if (a.length !== 20) throw new ClearTextError("BadValue", "address length"); return a; }
  if (typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a)) throw new ClearTextError("BadValue", "address");
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) out[i] = parseInt(a.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
};

/** EIP-55 mixed-case address. @param {string|Uint8Array} a */
function eip55(a) {
  const lower = toHex(addrBytes(a));
  const h = keccak_256(ascii(lower));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const c = lower[i];
    const nib = (h[i >> 1] >> (i % 2 === 0 ? 4 : 0)) & 15;
    out += c >= "a" && nib >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

const ZERO_ADDR = /^0x0{40}$/;
const isZeroAddr = (a) => (a instanceof Uint8Array ? a.every((b) => b === 0) : ZERO_ADDR.test(a));

/** "0x" + 64 lowercase hex digits. @param {string|Uint8Array|bigint} v bytes32 */
function hex32(v) {
  if (typeof v === "bigint") return "0x" + big(v).toString(16).padStart(64, "0");
  if (v instanceof Uint8Array) { if (v.length !== 32) throw new ClearTextError("BadValue", "bytes32 length"); return "0x" + toHex(v); }
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new ClearTextError("BadValue", "bytes32");
  return v.toLowerCase();
}
const isZero32 = (v) => BigInt(hex32(v)) === 0n;

const yesNo = (b) => (b ? "YES" : "NO");

/** Printed chain name; WrongChain for anything but 9800 and 31337. */
function chainName(id) {
  const n = CHAIN_NAMES[String(big(id))];
  if (!n) throw new ClearTextError("WrongChain", `chain ${id}`);
  return n;
}

/** A signing text under construction (mirror of ClearText.Text). Every method returns `this`. */
class Text {
  constructor() { this.s = ""; }
  /** LF + label (labels carry their own trailing space). */
  line(label) { this.s += "\n" + label; return this; }
  put(str) { this.s += str; return this; }
  uint(v) { return this.put(formatUint(v)); }
  amount(v, dec, sym) { return this.put(formatAmount(v, dec, sym)); }
  symbol(sym) { return this.put(checkSymbol(sym)); }
  addr(a) { return this.put(eip55(a)); }
  addrOrNone(a) { return this.put(isZeroAddr(a) ? "none" : eip55(a)); }
  hash(v) { return this.put(hex32(v)); }
  hashOrNone(v) { return this.put(isZero32(v) ? "none" : hex32(v)); }
  bool(b) { return this.put(yesNo(b)); }
  /** Length check, then the bytes (no footer). */
  seal() {
    if (this.s.length > MAX_TEXT_BYTES) throw new ClearTextError("TextTooLong", `${this.s.length} bytes`);
    return ascii(this.s);
  }
  /** "Nonce <n>", "Valid until block <b>", length check, bytes. */
  finish(nonce, deadlineBlock) {
    this.line("Nonce ").uint(nonce).line("Valid until block ").put(big(deadlineBlock, U64, "deadline").toString(10));
    return this.seal();
  }
}

/** Lines 1-4: "KEEL v1 <TAG>", "Chain <id> (<name>)", "App <EIP-55>", "Account <EIP-55>". */
function begin(tag, chainId, app, account) {
  const t = new Text();
  return t.put("KEEL v1 " + tag).line("Chain ").uint(chainId).put(" (" + chainName(chainId) + ")").line("App ").addr(app).line("Account ").addr(account);
}

/** Bytes to string (ASCII). */
const toText = (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return s; };

module.exports = {
  MAX_TEXT_BYTES, MAX_SYMBOL_BYTES, CHAIN_NAMES, ClearTextError, Text, begin,
  formatUint, formatAmount, checkSymbol, eip55, hex32, yesNo, chainName, toText, ascii,
};
