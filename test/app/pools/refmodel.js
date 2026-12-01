"use strict";
// Independent BigInt mirror of the KeelPools formulas (A5.5 with the A5.3 rounding), used as the test oracle.
const RAY2 = 10n ** 54n;
const BPS = 10000n;
const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => (a * b + d - 1n) / d;
const isqrt = (n) => { if (n < 2n) return n; let x = BigInt(Math.floor(Math.sqrt(Number(n)))); while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; };

/**
 * One swap. s = {x, y, sX, sU}; ilfIn / ilfOut = I*LF of the input / output market.
 * Returns the new state and what the account pays and receives.
 */
function swap(s, buyX, amountIn, ilfIn, ilfOut, feeBps = 30n, protoBps = 5n) {
  const inEff = (amountIn * (BPS - feeBps)) / BPS;
  const proto = (amountIn * protoBps) / BPS;
  const toPool = amountIn - proto;
  const rIn = buyX ? s.y : s.x;
  const rOut = buyX ? s.x : s.y;
  const dOut = mulDiv(rOut, inEff, rIn + inEff);
  const sIn = mulDivUp(toPool, RAY2, ilfIn);
  const sProto = proto === 0n ? 0n : mulDivUp(proto, RAY2, ilfIn);
  const sOut = mulDiv(dOut, RAY2, ilfOut);
  const amountOut = mulDiv(sOut, ilfOut, RAY2);
  const n = { ...s };
  if (buyX) { n.x = rOut - dOut; n.y = rIn + toPool; n.sU = s.sU + sIn; n.sX = s.sX - sOut; }
  else { n.x = rIn + toPool; n.y = rOut - dOut; n.sX = s.sX + sIn; n.sU = s.sU - sOut; }
  return { state: n, amountOut, dOut, sIn, sProto, sOut, proto, inEff };
}

function fold(s, ilfX, ilfU) {
  const vX = mulDiv(s.sX, ilfX, RAY2), vU = mulDiv(s.sU, ilfU, RAY2);
  if (vX <= s.x || vU <= s.y) return { ...s };
  let fx = vX - s.x; const cap = mulDiv(vU - s.y, s.x, s.y); if (cap < fx) fx = cap;
  const fu = mulDiv(fx, s.y, s.x);
  if (fx === 0n || fu === 0n) return { ...s };
  return { ...s, x: s.x + fx, y: s.y + fu };
}

function mint(s, maxX, maxU, ilfX, ilfU) {
  const lx = mulDiv(mulDiv(maxX, RAY2, ilfX), s.L, s.sX);
  const lu = mulDiv(mulDiv(maxU, RAY2, ilfU), s.L, s.sU);
  const lp = lx < lu ? lx : lu;
  const tX = mulDivUp(s.sX, lp, s.L), tU = mulDivUp(s.sU, lp, s.L);
  return { lp, tX, tU, state: { ...s, x: s.x + mulDiv(s.x, lp, s.L), y: s.y + mulDiv(s.y, lp, s.L), sX: s.sX + tX, sU: s.sU + tU, L: s.L + lp } };
}

function burn(s, lp) {
  const gX = mulDiv(s.sX, lp, s.L), gU = mulDiv(s.sU, lp, s.L);
  return { gX, gU, state: { ...s, x: s.x - mulDivUp(s.x, lp, s.L), y: s.y - mulDivUp(s.y, lp, s.L), sX: s.sX - gX, sU: s.sU - gU, L: s.L - lp } };
}

module.exports = { RAY2, mulDiv, mulDivUp, isqrt, swap, fold, mint, burn };
