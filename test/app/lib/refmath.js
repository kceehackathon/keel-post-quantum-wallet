"use strict";
// Independent high-precision reference for ln / exp / powers (P01 tests). Pure BigInt fixed point with 70 decimal
// digits; it shares no code or constants with contracts/app/lib/FixedPointMath.sol.
//   ln:  x = m * 2^k with m in [1, 2); ln m = 2 atanh((m - 1) / (m + 1)) = 2 sum z^(2n+1) / (2n+1); ln 2 = 2 atanh(1/3).
//   exp: y = n ln2 + r with |r| <= ln2 / 2; exp r by its Taylor series; times 2^n.

const P = 70n;
const S = 10n ** P; // fixed-point scale of every "Scaled" value below
const WAD = 10n ** 18n;
const S_PER_WAD = S / WAD;

const abs = (v) => (v < 0n ? -v : v);
const bitlen = (v) => BigInt(v.toString(2).length);

/** 2 * atanh(z / S) * S for 0 <= z < S/2 */
function twoAtanh(z) {
  const z2 = (z * z) / S;
  let term = z;
  let sum = 0n;
  for (let n = 1n; term !== 0n; n += 2n) {
    sum += term / n;
    term = (term * z2) / S;
  }
  return 2n * sum;
}

const LN2 = twoAtanh(S / 3n); // ln 2 * S

/** ln(N / D) * S for positive integers N, D */
function lnRatioScaled(N, D) {
  if (N <= 0n || D <= 0n) throw new Error("ln domain");
  let k = bitlen(N) - bitlen(D);
  let num = N;
  let den = D;
  if (k >= 0n) den <<= k;
  else num <<= -k;
  while (num < den) { num <<= 1n; k -= 1n; }
  while (num >= 2n * den) { den <<= 1n; k += 1n; }
  const z = ((num - den) * S) / (num + den); // in [0, 1/3)
  return k * LN2 + twoAtanh(z);
}

/** ln(X / 1e18) * S for a Wad X > 0 */
const lnWadScaled = (X) => lnRatioScaled(X, WAD);

/** exp(ys / S) * S for a scaled exponent ys (any sign) */
function expScaled(ys) {
  // n = round(ys / LN2)
  let n = ys >= 0n ? (ys + LN2 / 2n) / LN2 : -((-ys + LN2 / 2n) / LN2);
  const r = ys - n * LN2; // |r| <= ln2/2 (+ rounding)
  let term = S;
  let sum = 0n;
  for (let k = 1n; abs(term) !== 0n; k += 1n) {
    sum += term;
    term = (term * r) / (S * k);
  }
  return n >= 0n ? sum << n : sum >> -n;
}

/** exp(Y / 1e18) * S for a Wad exponent Y */
const expWadScaled = (Y) => expScaled(Y * S_PER_WAD);

/** (1 + rateBps / 1e4) ^ (dt / period) * S */
function powBpsTimeScaled(rateBps, dt, period) {
  const lnBase = lnRatioScaled(10_000n + rateBps, 10_000n);
  return expScaled((lnBase * dt) / period);
}

/** a Wad integer as a Scaled value */
const wadToScaled = (w) => w * S_PER_WAD;

/** |a - b| / max(|b|, floor) as a JS number (both Scaled) for reporting */
function relErr(a, b, floorScaled = 1n) {
  const den = abs(b) > floorScaled ? abs(b) : floorScaled;
  return Number((abs(a - b) * 10n ** 30n) / den) / 1e30;
}

module.exports = { S, WAD, S_PER_WAD, abs, LN2, lnRatioScaled, lnWadScaled, expScaled, expWadScaled, powBpsTimeScaled, wadToScaled, relErr };
