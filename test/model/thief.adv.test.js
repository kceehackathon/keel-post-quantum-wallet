"use strict";
// P04 acceptance (ADV): what a thief can take. For every price path (no manipulation with in-band sandwiches; a push
// held until pO follows but < 24 h; a push held > 24 h so the anchors follow too) every extraction path is simulated
// (sends, claimables, links, payee withdrawals, swaps both ways with the whale re-pushing, liquidity add/remove,
// borrow-then-send; with both keys also EQ sends, unsaved withdrawals, EQ swaps, EQ churn and EQ liquidity); the best
// path of each limit group is then combined and re-simulated. "Taken" = the victim's loss at the pre-attack price
// after the whale restores it, excluding recoverable value and honest-payee payments.
// KEEL_MODEL_FULL=1 searches every push factor in model/scenarios/thief.js FACTORS; the default is a subset.
const { expect } = require("chai");
const T = require("../../model/scenarios/thief");

const FULL = process.env.KEEL_MODEL_FULL === "1";
const QUICK = { normal: [1], lt24: [1.02, 2, 10, 0.98, 0.5, 0.1], gt24: [2, 0.5, 0.1] };
const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "number" ? +v.toPrecision(6) : v))}`);
const memo = {};
const search = (keys) => (memo[keys] ||= T.search({ keys, factors: FULL ? T.FACTORS : QUICK }));
const rowsOf = (r, cat) => r.rows.filter((x) => x.category === cat);
const brief = (x) => ({ m: x.m, reachH: x.reachH, sybils: x.sybils, total: x.total, plan: x.plan });

describe("P04 reference model: thief bounds (ADV)", function () {
  this.timeout(1800000);

  it("model.patient_whale_x2_3_6h_refused_by_anchor", function () {
    const base = T.baseWorld();
    const st = T.manipulate(base, 2, "lt24");
    const k = st.k;
    k.do({ type: "startSession", account: "victim", untilBlock: k.s.block + 17280 });
    const o = k.oracle(base.pETH);
    log("x2 push", { reachH: st.reachSec / 3600, pO_over_P0: Number(o.pO) / 3e21, low24_over_P0: Number(o.low24) / 3e21 });
    expect(st.reachSec / 3600).to.be.closeTo(3.6, 0.2);
    // the round-5 attack: the stolen key buys the pushed asset in <= 2%-of-depth chunks. Every size is refused.
    for (const amt of ["1", "10", "100", "500", "1000", "1799"]) {
      const r = k.apply({ type: "swap", account: "victim", by: "E", pool: base.pETH, buyX: true, amountIn: BigInt(amt) * 10n ** 18n });
      expect(r.ok, amt).to.equal(false);
      expect(r.error).to.equal("PriceProtection");
    }
    // search: E swaps (both directions, whale re-pushing) under every push held < 24 h take nothing beyond eLoss
    const r = search("E");
    const swapTaken = rowsOf(r, "lt24").map((x) => ({ m: x.m, buyE: x.paths.buyE, sellE: x.paths.sellE }));
    log("E swaps under pushes held < 24 h", swapTaken);
    for (const x of swapTaken) { expect(x.buyE).to.be.at.most(10 + 1.5); expect(x.sellE).to.be.at.most(10 + 1.5); }
  });

  it("model.manipulated_25h_capped_600_per_day", function () {
    const r = search("E");
    const gt = rowsOf(r, "gt24");
    log("held > 24 h", gt.map((x) => ({ ...brief(x), buyE: x.paths.buyE, sellE: x.paths.sellE, sendNewX: x.paths.sendNewX, lpAddE: x.paths.lpAddE })));
    // the buy side holds: the whole everyday swap allowance at worst (500) + eNew 100; at x2: ~350 (design: 350)
    for (const x of gt) expect(x.paths.buyE + x.paths.sendNewUSD).to.be.at.most(600);
    const x2 = gt.find((x) => x.m === 2);
    expect(x2.paths.buyE + x2.paths.sendNewUSD).to.be.closeTo(350, 5);
    // DISCREPANCY (reported): after a crash held > 24 h the anchors follow the crash and the eSwap bucket counts a
    // sale's fUSD leg, so selling X at 1/10 of its price costs 10x the counted notional; eNew values an X send at
    // max(spot, pO, high24), which is also the crashed price. The day's take is then unbounded in the crash depth:
    // x0.5 -> ~710, x0.2 -> ~2,520, x0.1 -> ~5,560 (send X + E sells), versus the stated <= 600.
    const worst = gt.reduce((a, x) => (x.total > a.total ? x : a));
    log("held > 24 h: worst", brief(worst));
    expect(worst.total).to.be.above(600);
    expect(gt.find((x) => x.m === 0.1).total).to.be.above(5000);
  });

  it("model.thief_session_110_day_550_month", function () {
    const r = search("E");
    const normal = rowsOf(r, "normal")[0];
    log("normal market (in-band sandwiches)", { ...brief(normal), paths: normal.paths });
    // 100 to new people + the swap path. Anchor-measured loss is capped at 10 a day, but 500 of notional can only lose
    // ~1% (the fill rule) plus the 0.3% fee: ~106.5 in total.
    expect(normal.total).to.be.at.most(110);
    expect(normal.paths.withdrawNewE).to.equal(0);
    expect(normal.paths.payeeUSD).to.equal(0);
    const m = T.month({ days: FULL ? 30 : 31, everyH: FULL ? 2 : 6 });
    log("30 days, normal market", { total: m.total, maxAny24h: m.maxDay, maxAny30d: m.max30 });
    expect(m.maxDay).to.be.at.most(110);
    expect(m.max30).to.be.at.most(550);
    // DISCREPANCY (reported): a push held only until pO follows (< 24 h) leaves the anchors behind for swaps, but an
    // everyday liquidity add needs only spot within 0.5% of pO (the [low24, high24] +/- 1% band then always holds),
    // and nothing counts its loss on reversion: the eSwap notional (500) becomes a loss of 500(1 - 1/sqrt(m))^2
    // (pump) or 500(1 - sqrt(m))^2 (crash). Day take: x2 ~143, x10 ~333, x20/x0.05 ~401 (> 110 per day).
    const lt = rowsOf(r, "lt24");
    log("pushes held < 24 h", lt.map(brief));
    const worstLt = lt.reduce((a, x) => (x.total > a.total ? x : a));
    expect(worstLt.plan).to.include("lpAddE");
    expect(worstLt.total).to.be.above(110);
    // DISCREPANCY (reported): "E borrow <= 250 stays in the balance" ignores liquidation. The wallet key enables the
    // victim's fETH as collateral and borrows 250 (health 2.00 allowed); a crash held < 24 h then makes the account
    // liquidatable and pool sales at the crashed price sell the fETH: the victim loses most of a small fETH holding.
    const sweep = [];
    for (const victimEth of [0.4, 0.6, 1, 2]) for (const m of [0.05, 0.1, 0.2]) sweep.push(T.borrowLiquidate({ victimEth, m }));
    log("E borrow + crash + liquidation", sweep.map((x) => [x.victimEth, x.m, x.borrowed, +x.reachH.toFixed(1), x.liqs, +x.taken.toFixed(0), +x.whaleProfit.toFixed(0)]));
    const worstLiq = sweep.reduce((a, x) => (x.taken > a.taken ? x : a));
    expect(worstLiq.reachH).to.be.below(24);
    expect(worstLiq.taken).to.be.above(110);
  });

  it("model.both_keys_no_safe_account_first_24h", function () {
    // Revised safe-account rule: instant only at opening; later held 72 h (none set) or 14 days (one set). The window
    // is half-open, [t0, t0 + 24 h): an EQ send held at t0 matures at exactly t0 + 24 h, outside it.
    const r = T.bothKeysNoSafe({ safeRule: "revised" });
    const old = T.bothKeysNoSafe({ safeRule: "d28" });
    log("both keys, no safe account, revised rule", r);
    log("both keys, no safe account, D28 rule (instant while unset), for contrast", old);
    expect(r.windowSeconds).to.equal(86399);
    expect(r.safeSet).to.equal("held 72 h");
    expect(r.sheetMoveAtT0).to.equal("NoSafeAccount");
    expect(r.sheetMoveAtT0plus24hMinus1s).to.equal("NoSafeAccount");
    expect(r.heldSendBefore24h).to.equal("HeldNotExecutable");
    expect(r.heldSendAt24h).to.equal("executed");
    expect(r.takenInWindow).to.be.at.most(1110);
    // under D28 the thief sets its own safe account and sheet, then sheet-moves the whole position at t0
    expect(old.safeSet).to.equal("instant");
    expect(old.takenInWindow).to.be.above(40000);
  });

  it("model.both_keys_1110_first_24h", function () {
    const r = search("both");
    const normal = rowsOf(r, "normal")[0];
    log("both keys, normal market", { ...brief(normal), paths: normal.paths });
    // eNew 100 + qStranger 1,000 (EQ sends, unsaved withdrawals and EQ swap anchor loss share it, D12) + swap loss
    expect(normal.paths.eqSendNew).to.be.closeTo(1000, 1e-6);
    expect(normal.paths.eqWithdrawNew).to.be.closeTo(1000, 1e-6);
    expect(normal.paths.eqSendHeld).to.equal(0); // above qStranger: held 24 h, recoverable inside the first 24 h
    expect(normal.paths.eqBuy).to.be.at.most(1000);
    // DISCREPANCY (reported, 1): the anchor loss excludes the pool fee, and EQ swaps have no notional cap. Churning
    // round trips (buy, sell back) in 0.3%-of-depth chunks consumes qStranger only for the buy leg's impact while both
    // legs pay 0.30%: 200 round trips cost the victim ~323 with ~257 of qStranger used, so churn + sends > 1,110
    // with no price manipulation at all (to the LPs: a thief who owns the pool's liquidity collects 5/6 of it).
    expect(normal.paths.eqChurn).to.be.above(300);
    const base = T.baseWorld();
    const st = T.manipulate(base, 1, "normal");
    const churnPlus = T.runPlan(base, st, ["eqChurn", "eqSendNew", "sendNewUSD"]);
    log("churn + EQ send + E send, normal market", churnPlus.taken);
    expect(churnPlus.taken).to.be.above(1110);
    // DISCREPANCY (reported, 2): EQ liquidity adds are counted nowhere (not qStranger, not notional). A push held only
    // until pO follows (< 24 h) and an EQ add of the victim's balance at the pushed price lose the impermanent loss of
    // the whole deposit on reversion: x0.5 (held 3.7 h) ~3,660, x0.1 (12.2 h) ~15,100 in the first 24 h.
    const lt = rowsOf(r, "lt24");
    log("both keys, pushes held < 24 h", lt.map((x) => ({ ...brief(x), eqLpAdd: x.paths.eqLpAdd })));
    const worst = lt.reduce((a, x) => (x.total > a.total ? x : a));
    expect(worst.plan).to.include("eqLpAdd");
    expect(worst.total).to.be.above(10000);
    // DISCREPANCY (reported, 3): with a push held > 24 h before the keys are used, EQ swaps lose without being counted
    // (the anchors have followed) and X sends are valued at the crashed price.
    const gt = rowsOf(r, "gt24");
    log("both keys, held > 24 h", gt.map(brief));
    expect(Math.max(...gt.map((x) => x.total))).to.be.above(1110);
  });
});
