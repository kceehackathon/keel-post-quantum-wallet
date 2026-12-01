"use strict";
// Seeded, reproducible randomness for the P02 tests (keccak-256 in counter mode) plus edge-value generators.
const { keccak_256 } = require("@noble/hashes/sha3.js");

const U256 = (1n << 256n) - 1n;

class Rng {
  constructor(seed) {
    this.seed = new TextEncoder().encode(String(seed));
    this.ctr = 0;
    this.pool = new Uint8Array(0);
  }
  bytes(n) {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      if (this.pool.length === 0) {
        const c = new Uint8Array(this.seed.length + 8);
        c.set(this.seed);
        new DataView(c.buffer).setBigUint64(this.seed.length, BigInt(this.ctr++));
        this.pool = keccak_256(c);
      }
      const k = Math.min(n - o, this.pool.length);
      out.set(this.pool.subarray(0, k), o);
      this.pool = this.pool.subarray(k);
      o += k;
    }
    return out;
  }
  big(bits = 256) {
    let v = 0n;
    for (const b of this.bytes(Math.ceil(bits / 8))) v = (v << 8n) | BigInt(b);
    return v & ((1n << BigInt(bits)) - 1n);
  }
  int(n) { return Number(this.big(48) % BigInt(n)); }
  pick(a) { return a[this.int(a.length)]; }
  hex(n) { return "0x" + Array.from(this.bytes(n), (b) => b.toString(16).padStart(2, "0")).join(""); }

  /** uint256 with edge values: 0, 1, max, powers of ten and of two (and +/-1), random bit lengths. */
  u256() {
    const r = this.int(10);
    if (r === 0) return this.pick([0n, 1n, 2n, 9n, 10n, 11n, 99n, 100n, U256, U256 - 1n]);
    if (r === 1) { const k = BigInt(this.int(78)); return 10n ** k + BigInt(this.int(3)) - 1n; }
    if (r === 2) { const k = BigInt(this.int(256)); return (1n << k) + BigInt(this.int(3)) - 1n; }
    if (r === 3) { const k = BigInt(this.int(78)); return this.big(64) * 10n ** k & U256; } // trailing zeros
    return this.big(1 + this.int(256));
  }
  /** decimals: all of 0-255, weighted towards the real ones. */
  decimals() { return this.int(3) === 0 ? this.pick([0, 1, 2, 6, 8, 18]) : this.int(256); }
  /** address, sometimes zero, all-ff, digits only, or a one-nibble variant of the previous one. */
  address() {
    const r = this.int(8);
    let a;
    if (r === 0) a = "0x" + "0".repeat(40);
    else if (r === 1) a = "0x" + "f".repeat(40);
    else if (r === 2) a = "0x" + Array.from({ length: 40 }, () => "0123456789"[this.int(10)]).join("");
    else if (r === 3 && this.last) {
      const i = 2 + this.int(40);
      const c = parseInt(this.last[i], 16);
      a = this.last.slice(0, i) + ((c + 1 + this.int(15)) % 16).toString(16) + this.last.slice(i + 1);
    } else a = this.hex(20);
    this.last = a.toLowerCase();
    return this.last;
  }
}

module.exports = { Rng, U256 };
