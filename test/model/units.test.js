"use strict";
// P04: component checks of the reference model (not in the P04 acceptance list): fixed-point maths, the BigInt
// oracle against a float re-implementation, rolling buckets, rollback, rounding, liquidation
// sizing, and the JSON scenario files.
const { expect } = require("chai");
const m = require("../../model/math");
const M = require("../../model/scenarios/misc");
const R = require("../../model/scenarios/replay");
const W = require("../../model/world");
const { Keel } = require("../../model/keel");

const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : typeof v === "number" ? +v.toPrecision(6) : v))}`);

describe("P04 reference model: components", function () {
  this.timeout(600000);

  it("model.math_ln_exp_sqrt_against_float", function () {
    for (const x of [1n, 10n ** 12n, 5n * 10n ** 17n, 10n ** 18n, 11n * 10n ** 17n, 3000n * 10n ** 18n, 10n ** 48n]) {
      expect(Number(m.lnWad(x)) / 1e18).to.be.closeTo(Math.log(Number(x) / 1e18), 1e-12);
    }
    for (const x of [-(10n * 10n ** 18n), -(10n ** 18n), 0n, 10n ** 18n, 50n * 10n ** 18n]) {
      const e = Number(m.expWad(x)) / 1e18, f = Math.exp(Number(x) / 1e18);
      expect(e / f).to.be.closeTo(1, 1e-12);
    }
    const f = m.speedFactor(1800); expect(f >= 1099999999999999990n && f <= 1100000000000000000n).to.equal(true);
    for (let i = 1; i < 2000; i++) { const n = BigInt(i) ** 7n * 987654321n + BigInt(i); const r = m.sqrt(n); expect(r * r <= n && (r + 1n) * (r + 1n) > n).to.equal(true); }
  });

  it("model.oracle_bigint_matches_float", function () {
    const e = M.oracleCrossCheck({ steps: 400 });
    log("max relative error, BigInt vs float oracle", e);
    for (const k in e) expect(e[k], k).to.be.below(1e-9);
  });

  it("model.buckets_no_sliding_window_exceeds_limit", function () {
    const r = M.bucketsSlidingWindow({ charges: 20000 });
    log("rolling buckets", r);
    expect(r.worstDay).to.be.at.most(100);
    expect(r.worstMonth).to.be.at.most(500);
  });

  it("model.apply_rolls_back_on_refusal", function () {
    const w = W.designWorld({ warm: 3600 });
    const k = w.k;
    W.account(k, "ada", { 0: W.u(1000) });
    const before = structuredClone(k.s);
    const r = k.apply({ type: "send", account: "ada", by: "E", to: "bola", asset: 0, amount: W.u(101) });
    expect(r).to.deep.include({ ok: false, error: "LimitExceeded" });
    expect(r.args).to.deep.equal([1]);
    expect(k.s).to.deep.equal(before); // key order may differ after a restore; content may not
  });

  it("model.rounding_round_trip_never_gains", function () {
    const w = W.designWorld({ warm: 3600 });
    const k = w.k, p = w.pETH;
    W.account(k, "ada", { 0: W.u(5000), 1: W.u(1) });
    const v0 = W.netValue(k, "ada", { 1: k.spot(p) });
    for (let i = 1; i < 40; i++) {
      const amt = 10n ** BigInt(i % 19) + BigInt(i);
      const b = k.apply({ type: "swap", account: "ada", by: "EQ", pool: p, buyX: true, amountIn: amt });
      if (b.ok) k.apply({ type: "swap", account: "ada", by: "EQ", pool: p, buyX: false, amountIn: b.result.amountOut });
      k.apply({ type: "send", account: "ada", by: "EQ", to: "lp0", asset: 0, amount: amt });
      k.apply({ type: "send", account: "lp0", by: "EQ", to: "ada", asset: 0, amount: amt });
    }
    expect(W.netValue(k, "ada", { 1: k.spot(p) }) <= v0).to.equal(true);
  });

  it("model.liquidation_partial_to_1_10", function () {
    const w = W.designWorld();
    const k = w.k, p = w.pETH;
    W.account(k, "bob", { 1: W.u(5) }, false);
    W.account(k, "keeper", {}, false);
    k.do({ type: "setCollateral", account: "bob", by: "EQ", asset: 1, on: true });
    k.do({ type: "borrow", account: "bob", by: "EQ", asset: 0, amount: W.u(3857) });
    const whale = new W.Whale(k, "wh");
    whale.trade(p, false, W.u(13.8));
    const target = k.spot(p);
    W.holdUntilFollowed(k, whale, p, target, 40n, 20 * 3600, 360);
    k.do({ type: "noteUnhealthy", account: "bob" });
    expect(k.apply({ type: "liquidate", caller: "keeper", account: "bob", debtAsset: 0, coll: { id: 1, isPool: false }, mode: "B" }).error).to.equal("NotLiquidatable"); // 30-minute delay
    W.runFor(k, 1800, 360, () => { whale.pushTo(p, target); });
    const r = k.do({ type: "liquidate", caller: "keeper", account: "bob", debtAsset: 0, coll: { id: 1, isPool: false }, mode: "B" });
    log("liquidation", { r: m.toNum(r.r), q: m.toNum(r.q), hBefore: Number(r.hBefore) / 1e4, hAfter: Number(r.hAfter) / 1e4, fee: m.toNum(r.fee) });
    expect(Number(r.hAfter) / 1e4).to.be.within(1.10, 1.15);
    expect(r.q < W.u(5) / 4n).to.equal(true);
  });

  it("model.reserve_is_junior_claim", function () {
    // Revised reading: the reserve is a junior claim. Interest adds to it with no tokens arriving, so the token
    // invariant is balanceOf >= cash (here: outside tokens + cash = minted, cash unchanged by accrual), solvency counts
    // the reserve after the suppliers, and a socialised loss consumes the reserve first. The model already works so.
    const w = W.designWorld({ warm: 3600 });
    const k = w.k;
    W.account(k, "looper", { 0: W.u(100000) }, false);
    k.do({ type: "setCollateral", account: "looper", by: "EQ", asset: 0, on: true });
    for (let i = 0; i < 3; i++) k.do({ type: "borrow", account: "looper", by: "EQ", asset: 0, amount: W.u(60000) });
    const m0 = { ...k.s.markets[0] };
    k.do({ type: "advance", seconds: 30 * 86400 }); k.accrue(0);
    const m1 = k.s.markets[0];
    log("reserve after 30 days of interest", { cash0: m.toNum(m0.cash), cash1: m.toNum(m1.cash), reserve0: m.toNum(m0.reserve), reserve1: m.toNum(m1.reserve) });
    expect(m1.cash).to.equal(m0.cash);            // no tokens arrived
    expect(m1.reserve > m0.reserve).to.equal(true); // yet the reserve grew (rho of the interest)
    const rhs = m.mulDivUp(m1.S, m1.I * m1.LF, m.RAY2), lhs = m1.cash + m.mulDiv(m1.D, m1.B, m.RAY);
    expect(lhs + 2n >= rhs + m1.reserve).to.equal(true); // suppliers first, reserve after them, still covered
  });

  it("model.scenario_files_replay", function () {
    for (const f of R.files()) { const { log: l } = R.replay(R.load(f)); expect(l.length, f).to.be.above(5); }
  });
});
