"use strict";
// Seeded, reproducible PRNG for the P01 fuzz tests (sfc32 over 32-bit lanes). Override the seed with
// KEEL_FUZZ_SEED=<int>; every failing assertion prints the seed and the case index.

function makeRng(seed) {
  let a = 0x9e3779b9 ^ seed, b = 0x243f6a88 ^ (seed * 31), c = 0xb7e15162 ^ (seed * 131), d = 1;
  const next32 = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) >>> 0;
    return t >>> 0;
  };
  for (let i = 0; i < 20; i++) next32();
  const rng = {
    u32: next32,
    /** integer in [lo, hi] (Numbers, hi - lo < 2^32) */
    int: (lo, hi) => lo + (next32() % (hi - lo + 1)),
    /** BigInt with exactly `bits` random bits (top bit set when bits > 0) */
    bits: (bits) => {
      if (bits <= 0) return 0n;
      let v = 0n;
      for (let i = 0; i < bits; i += 32) v = (v << 32n) | BigInt(next32());
      v &= (1n << BigInt(bits)) - 1n;
      return v | (1n << BigInt(bits - 1));
    },
    /** BigInt uniform in [0, n) for n > 0 (rejection sampling) */
    below: (n) => {
      const bl = n.toString(2).length;
      for (;;) {
        let v = 0n;
        for (let i = 0; i < bl; i += 32) v = (v << 32n) | BigInt(next32());
        v &= (1n << BigInt(bl)) - 1n;
        if (v < n) return v;
      }
    },
    pick: (arr) => arr[next32() % arr.length],
    chance: (p) => next32() / 4294967296 < p,
  };
  return rng;
}

const SEED = process.env.KEEL_FUZZ_SEED !== undefined ? Number(process.env.KEEL_FUZZ_SEED) : 20261128;

const { expect } = require("chai");
/** Cheap assertion for tight loops (chai's expect costs ~5 ms per call here): builds the message only on failure. */
function ok(cond, msg) {
  if (!cond) expect.fail(typeof msg === "function" ? msg() : msg);
}

module.exports = { makeRng, SEED, ok };
