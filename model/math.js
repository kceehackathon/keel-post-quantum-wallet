"use strict";
// Fixed-point helpers for the Keel reference model (BigInt only; no floats on any path with authority).
// lnWad / expWad are independent high-precision implementations (36-digit internal scale), not a Solady port:
// the model is an oracle, so it must not share an implementation with the code under test. They agree with the
// true values to well under 1 wei of a Wad; the Solidity port (FixedPointMath.sol) rounds differently by at most a few wei.

const WAD = 10n ** 18n;
const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const BPS = 10_000n;
const YEAR = 31_536_000n;
const INF = 2n ** 255n; // "infinite" health or buy-back cost
const MAX_TS = 2 ** 53 - 1; // stands for type(uint64).max in the model (owner freeze)

class KeelError extends Error {
  constructor(name, args = []) {
    super(args.length ? `${name}(${args.join(",")})` : name);
    this.keel = name;
    this.args = args;
  }
}
const fail = (name, ...args) => { throw new KeelError(name, args); };

const min = (a, b) => (a < b ? a : b);
const max = (a, b) => (a > b ? a : b);
const abs = (a) => (a < 0n ? -a : a);
const mulDiv = (a, b, d) => (a * b) / d; // floor for non-negative operands
const mulDivUp = (a, b, d) => { const p = a * b; return p === 0n ? 0n : (p - 1n) / d + 1n; };
const divUp = (a, d) => (a === 0n ? 0n : (a - 1n) / d + 1n);

function sqrt(n) { // floor
  if (n < 0n) throw new Error("sqrt of negative");
  if (n < 2n) return n;
  // start above the root (float estimate x 2), then Newton decreases monotonically to floor(sqrt(n))
  let x = BigInt(Math.ceil(Math.sqrt(Number(n)))) * 2n + 1n;
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) break; x = y; }
  return x;
}

// ---- natural log and exponential, Wad in, Wad out -------------------------------------------------------------
const S36 = 10n ** 36n;
const LN2_S36 = 693147180559945309417232121458176568n; // ln 2 x 1e36
function bitLen(n) { return n === 0n ? 0 : n.toString(2).length; }
function roundDiv(a, d) { // round half away from zero
  const q = a / d, r = a % d;
  if (2n * abs(r) >= d) return a < 0n ? q - 1n : q + 1n;
  return q;
}
function lnS36(X) { // X > 0 at scale 1e36 -> ln(X / 1e36) at scale 1e36
  let k = BigInt(bitLen(X) - bitLen(S36));
  let Y = k >= 0n ? X >> k : X << -k;
  while (Y >= 2n * S36) { Y >>= 1n; k += 1n; }
  while (Y < S36) { Y <<= 1n; k -= 1n; }
  const s = ((Y - S36) * S36) / (Y + S36);
  const s2 = (s * s) / S36;
  let term = s, sum = s;
  for (let n = 3n; term !== 0n; n += 2n) { term = (term * s2) / S36; sum += term / n; }
  return k * LN2_S36 + 2n * sum;
}
function lnWad(x) {
  if (x <= 0n) throw new KeelError("LnOfNonPositive");
  return roundDiv(lnS36(x * WAD), WAD);
}
// ln of a raw integer (for k = x*y), Wad out
function lnInt(n) { if (n <= 0n) throw new KeelError("LnOfNonPositive"); return roundDiv(lnS36(n * S36), WAD); }
function expS36(X) { // e^(X/1e36) at scale 1e36, X may be negative
  const k = roundDiv(X, LN2_S36);
  const r = X - k * LN2_S36;
  let term = S36, sum = S36;
  for (let n = 1n; term !== 0n; n += 1n) { term = (term * r) / (n * S36); sum += term; }
  return { sum, k };
}
function expWad(x) {
  if (x <= -42139678854452767551n) return 0n;
  if (x >= 135305999368893231589n) throw new KeelError("ExpOverflow");
  const { sum, k } = expS36(x * WAD);
  return k >= 0n ? (sum << k) / WAD : sum / (WAD << -k);
}
// e^(lnK) where lnK is ln of a raw integer in Wad: returns the integer (floor)
function expToInt(lnK) {
  const { sum, k } = expS36(lnK * WAD);
  return k >= 0n ? (sum << k) / S36 : sum / (S36 << -k);
}

const LN_1_1 = lnWad(11n * 10n ** 17n);
// speed-limit factor f = 1.1^(dt/1800), Wad
function speedFactor(dt) { return expWad((LN_1_1 * BigInt(dt)) / 1800n); }

// ---- decimal helpers ------------------------------------------------------------------------------------------
// units("1250.5", 18) -> 1250500000000000000000n ; units(3, 18) -> 3e18
function units(v, dec = 18) {
  const s = typeof v === "bigint" ? v.toString() : typeof v === "number" ? v.toFixed(Math.min(20, dec)) : String(v);
  const neg = s.startsWith("-");
  const [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  const frac = (f + "0".repeat(dec)).slice(0, dec);
  const r = BigInt(i || "0") * 10n ** BigInt(dec) + BigInt(frac || "0");
  return neg ? -r : r;
}
// fmt(1250500000000000000000n, 18, 2) -> "1250.50" (truncated, never rounded up)
function fmt(v, dec = 18, places = 2) {
  const neg = v < 0n; const a = neg ? -v : v;
  const base = 10n ** BigInt(dec);
  const i = a / base; let f = (a % base).toString().padStart(dec, "0").slice(0, places);
  return (neg ? "-" : "") + i.toString() + (places ? "." + f : "");
}
const toNum = (v, dec = 18) => Number(v) / 10 ** dec; // reporting only

module.exports = {
  WAD, RAY, RAY2, BPS, YEAR, INF, MAX_TS, KeelError, fail, min, max, abs, mulDiv, mulDivUp, divUp, sqrt,
  lnWad, lnInt, expWad, expToInt, speedFactor, LN_1_1, units, fmt, toNum, roundDiv,
};
