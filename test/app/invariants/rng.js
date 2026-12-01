"use strict";
// Seeded PRNG (sfc32) with the helpers the generator needs. Every random choice of a sequence comes from a stream
// derived from (seed, action index), so deleting actions while shrinking does not change the choices of the others.

function sfc32(seed) {
  let a = 0x9e3779b9 ^ seed, b = 0x243f6a88 ^ Math.imul(seed, 31), c = 0xb7e15162 ^ Math.imul(seed, 131), d = 1;
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) >>> 0;
    return t >>> 0;
  };
  for (let i = 0; i < 16; i++) next();
  return next;
}

function makeRng(seed) {
  const next = sfc32(seed >>> 0);
  const r = {
    u32: next,
    float: () => next() / 4294967296,
    int: (lo, hi) => lo + (next() % (hi - lo + 1)),
    chance: (p) => next() / 4294967296 < p,
    pick: (arr) => arr[next() % arr.length],
    /** weighted pick from [[weight, value], ...] */
    wpick: (pairs) => {
      let tot = 0;
      for (const [w] of pairs) tot += w;
      let x = (next() / 4294967296) * tot;
      for (const [w, v] of pairs) { if ((x -= w) < 0) return v; }
      return pairs[pairs.length - 1][1];
    },
    below: (n) => {
      if (n <= 0n) return 0n;
      const bl = n.toString(2).length;
      for (;;) {
        let v = 0n;
        for (let i = 0; i < bl; i += 32) v = (v << 32n) | BigInt(next());
        v &= (1n << BigInt(bl)) - 1n;
        if (v < n) return v;
      }
    },
  };
  return r;
}

/** A stream for (seed, index, salt). */
const sub = (seed, idx, salt = 0) => makeRng((Math.imul(seed ^ 0x5bd1e995, 0x9e3779b1) + Math.imul(idx + 1, 0x85ebca6b) + salt * 0xc2b2ae35) >>> 0);

module.exports = { makeRng, sub };
