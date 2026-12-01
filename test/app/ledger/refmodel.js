"use strict";
// Independent BigInt transcription of ARCHITECTURE A5.2 (accrual) and A5.3 (rounding) for the P10 tests. It is
// written from the document, not from KeelLedger.sol, and is the oracle of ledger.accrual_matches_model.
const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const BPS = 10_000n;
const YEAR = 31_536_000n;

const down = (a, b, d) => (a * b) / d;
const up = (a, b, d) => (a * b + d - 1n) / d;

/** r_b (Ray, annual) and U (Ray) for cash and debt value, parameters in Bps: {r1, uStar, r2}. R0 = 0 (D35). */
function borrowRate(cash, debtVal, p) {
  if (debtVal === 0n) return { rb: 0n, u: 0n };
  const u = (debtVal * RAY) / (cash + debtVal);
  const uStar = (BigInt(p.uStar) * RAY) / BPS;
  let rb;
  if (u <= uStar) rb = (BigInt(p.r1) * u) / BigInt(p.uStar); // R1 * U / U*
  else rb = (BigInt(p.r1) * RAY) / BPS + (BigInt(p.r2) * (u - uStar)) / (BPS - BigInt(p.uStar)); // R1 + R2 (U - U*) / (1 - U*)
  return { rb, u };
}

/**
 * One accrual step over dt seconds. m = {cash, S, D, I, B, reserve, LF}. Returns a new object.
 *   B'  = B (1 + r_b dt / YEAR)           rounded up
 *   int = D B'/RAY - D B/RAY              each rounded down
 *   reserve += rho * int                  rounded down
 *   I'  = I + (int - rho int) RAY^2 / (S LF)  rounded down
 */
function accrue(m, p, dt) {
  dt = BigInt(dt);
  if (dt === 0n || m.D === 0n) return { ...m };
  const debtOld = (m.D * m.B) / RAY;
  const { rb } = borrowRate(m.cash, debtOld, p);
  if (rb === 0n) return { ...m };
  const B = m.B + up(m.B, rb * dt, YEAR * RAY);
  const interest = (m.D * B) / RAY - debtOld;
  const toRes = (interest * BigInt(p.rho)) / BPS;
  const I = m.I + down(interest - toRes, RAY2, m.S * m.LF);
  return { ...m, B, I, reserve: m.reserve + toRes };
}

const ilf = (m) => m.I * m.LF;
module.exports = {
  RAY, RAY2, BPS, YEAR, borrowRate, accrue,
  sharesDown: (m, x) => down(x, RAY2, ilf(m)),
  sharesUp: (m, x) => up(x, RAY2, ilf(m)),
  valueDown: (m, s) => down(s, ilf(m), RAY2),
  debtSharesUp: (m, x) => up(x, RAY, m.B),
  debtSharesDown: (m, x) => down(x, RAY, m.B),
  debtUp: (m, d) => up(d, m.B, RAY),
};
