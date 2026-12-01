"use strict";
// Seeded PRNG for the P30 fuzz and search tests (mulberry32). KEEL_FUZZ_SEED overrides the default seeds.

function prng(seed) {
  let s = (Number(process.env.KEEL_FUZZ_SEED || seed) >>> 0) || 1;
  const f = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  f.int = (lo, hi) => lo + Math.floor(f() * (hi - lo + 1));
  f.pick = (arr) => arr[Math.floor(f() * arr.length)];
  f.big = (lo, hi) => lo + (BigInt(Math.floor(f() * 2 ** 32)) * (hi - lo)) / 2n ** 32n;
  return f;
}

/** KEEL_FUZZ scales every search (1 = default, moderate). */
const FUZZ = Math.max(1, Number(process.env.KEEL_FUZZ || 1));

module.exports = { prng, FUZZ };
