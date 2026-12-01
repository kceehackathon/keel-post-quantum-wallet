"use strict";
// Seeded PRNG for the P20 fuzz tests (mulberry32), plus the KEEL_FUZZ knob: default "moderate", "long" for CI soak.
function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    /** A BigInt in [lo, hi], log-uniform when `log` is set. */
    big: (lo, hi, log = false) => {
      if (hi <= lo) return lo;
      if (!log) return lo + BigInt(Math.floor(next() * Number(hi - lo)));
      const l = Math.log(Number(lo > 0n ? lo : 1n)), h = Math.log(Number(hi));
      const v = BigInt(Math.floor(Math.exp(l + next() * (h - l))));
      return v < lo ? lo : v > hi ? hi : v;
    },
  };
}
const LONG = process.env.KEEL_FUZZ === "long";
/** Scale an iteration count: default n, KEEL_FUZZ=long -> n * mult. */
const fuzzN = (n, mult = 10) => (LONG ? n * mult : n);
module.exports = { prng, LONG, fuzzN };
