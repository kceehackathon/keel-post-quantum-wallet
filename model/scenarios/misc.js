"use strict";
// Oracle BigInt-vs-float cross-check, trending-market refusal rate (R8), sliding-window check of
// the rolling buckets.
const { WAD, toNum, units } = require("../math");
const W = require("../world");
const BK = require("../buckets");
const { FloatOracle } = require("../oracle_float");
const { rng } = require("./fuzz");
const { u, P0 } = W;

/** random price walk; after every poke the BigInt oracle is compared with the float one. Returns max relative errors */
function oracleCrossCheck({ steps = 600, seed = 7 } = {}) {
  const w = W.designWorld({ warm: 0 });
  const k = w.k, p = w.pETH, P = () => k.pool(p);
  const whale = new W.Whale(k, "walker");
  const f = new FloatOracle(P().o.lastTs, Number(P().o.pO) / 1e18, Number(P().cx * P().cu));
  const r = rng(seed);
  const err = { pO: 0, twap: 0, k6h: 0, low24: 0, high24: 0, kMin24: 0 };
  let target = P0;
  for (let i = 0; i < steps; i++) {
    k.exec({ type: "advance", seconds: 30 + Math.floor(r() * 1500) });
    const spotBefore = Number(k.spot(p)) / 1e18, kBefore = Number(P().cx * P().cu);
    k.exec({ type: "poke", pool: p });
    f.poke(k.s.now, spotBefore, kBefore);
    const o = k.oracle(p), fv = f.view(k.s.now, Number(o.kNow));
    const rel = (a, b) => Math.abs(a / b - 1);
    err.pO = Math.max(err.pO, rel(Number(o.pO) / 1e18, fv.pO));
    err.twap = Math.max(err.twap, rel(Number(o.twap) / 1e18, fv.twap));
    err.k6h = Math.max(err.k6h, rel(Number(o.k6h), fv.k6h));
    err.low24 = Math.max(err.low24, rel(Number(o.low24) / 1e18, fv.low24));
    err.high24 = Math.max(err.high24, rel(Number(o.high24) / 1e18, fv.high24));
    err.kMin24 = Math.max(err.kMin24, rel(Number(o.kMin24), fv.kMin24));
    // the walker moves the price in the same block, after the poke (random walk, occasional jumps)
    const jump = r() < 0.05 ? (r() < 0.5 ? 0.6 : 1.6) : 1 + (r() - 0.5) * 0.06;
    target = (target * BigInt(Math.round(jump * 1e6))) / 1_000_000n;
    if (target < u(300)) target = u(300); if (target > u(30000)) target = u(30000);
    whale.pushTo(p, target, 5n);
  }
  return err;
}

/** R8: a 30-day trending path (+/- trendPct over the month, with hourly noise) kept by a market maker; an everyday
 *  user tries a 40 fUSD buy and a 40 fUSD-worth sell every 6 hours. Returns the PriceProtection refusal rates. */
function trendingRefusal({ trendPct = 30, noisePct = 0.5, days = 30, seed = 11, cfg = {}, by = "E" } = {}) {
  const w = W.designWorld({ cfg });
  const k = w.k, p = w.pETH, r = rng(seed);
  const mm = new W.Whale(k, "mm");
  W.account(k, "user", { [w.USD]: u(100000), [w.ETH]: u(30) });
  // the user raised the everyday swap limit to its hard maximum (EQ, held 48 h) so that only price rules refuse
  const id = k.do({ type: "setLimits", account: "user", by: "EQ", limits: { eSwap: u(5000) } });
  W.runFor(k, 48 * 3600 + 60, 3600);
  k.do({ type: "execute", heldId: id });
  const stats = { buy: { tries: 0, ok: 0, refused: {} }, sell: { tries: 0, ok: 0, refused: {} } };
  for (let h = 0; h < days * 24; h++) {
    const path = 1 + (trendPct / 100) * (h / (days * 24)) + (r() - 0.5) * 2 * (noisePct / 100);
    mm.pushTo(p, (P0 * BigInt(Math.round(path * 1e6))) / 1_000_000n, 5n);
    if (h % 6 === 0) { // <= 5 x (40 + 40) = 400 of notional in any 25 hourly buckets, inside the 500 eSwap limit
      if (k.s.block > k.s.accounts.user.sessionUntil - 50) k.do({ type: "startSession", account: "user", untilBlock: k.s.block + 17280 });
      for (const buyX of [true, false]) {
        const s = stats[buyX ? "buy" : "sell"]; s.tries++;
        const amountIn = buyX ? u(40) : (u(40) * WAD) / k.spot(p);
        const res = k.apply({ type: "swap", account: "user", by, pool: p, buyX, amountIn, minOut: 0n });
        if (res.ok && res.result && res.result.held !== undefined) s.refused.held = (s.refused.held || 0) + 1; else if (res.ok) s.ok++; else { const key = res.args && res.args.length ? `${res.error}(${res.args})` : res.error; s.refused[key] = (s.refused[key] || 0) + 1; }
      }
    }
    W.runFor(k, 3600, 1200);
  }
  const rate = (s) => (s.refused.PriceProtection || 0) / s.tries; // refusals by the band / 24 h anchor
  return { trendPct, buyRefusalRate: rate(stats.buy), sellRefusalRate: rate(stats.sell), stats };
}

/** A6.3: random charges against a rolling day limit; the largest sum inside any sliding 24 h window */
function bucketsSlidingWindow({ charges = 20000, seed = 5, limit = 100 } = {}) {
  const r = rng(seed), b = BK.newBuckets(), L = units(limit), log = [];
  let t = 1_764_000_000;
  for (let i = 0; i < charges; i++) {
    t += Math.floor(r() * r() * 7200);
    const amt = units((r() * limit * 0.6).toFixed(3));
    if (BK.fits(b, t, amt, L, 5n * L)) { BK.add(b, t, amt); log.push([t, amt]); }
  }
  let worstDay = 0n, worstMonth = 0n, i0 = 0, i1 = 0, sD = 0n, sM = 0n;
  for (let j = 0; j < log.length; j++) {
    sD += log[j][1]; sM += log[j][1];
    while (log[i0][0] <= log[j][0] - 86400) { sD -= log[i0][1]; i0++; }
    while (log[i1][0] <= log[j][0] - 30 * 86400) { sM -= log[i1][1]; i1++; }
    if (sD > worstDay) worstDay = sD; if (sM > worstMonth) worstMonth = sM;
  }
  return { accepted: log.length, worstDay: toNum(worstDay), worstMonth: toNum(worstMonth), limit, monthLimit: 5 * limit };
}

module.exports = { oracleCrossCheck, trendingRefusal, bucketsSlidingWindow };
