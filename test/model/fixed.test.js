"use strict";
// The rule changes of docs/MODEL_FINDINGS.md (cfg.rules = "v2"), each proved by the same worst-case
// searches that found the holes. The old-rule tests (thief.adv / credit.adv) stay as the evidence of each hole.
// KEEL_MODEL_FULL=1 searches every push factor; the default is a subset.
const { expect } = require("chai");
const T = require("../../model/scenarios/thief");
const C = require("../../model/scenarios/credit_attacks");
const M = require("../../model/scenarios/misc");

const FULL = process.env.KEEL_MODEL_FULL === "1";
const V2 = { rules: "v2" };
const CATS = ["normal", "lt24", "gt24", "gt7d"];
const FACT = FULL
  ? { normal: [1], lt24: [1.02, 1.1, 1.5, 2, 5, 10, 20, 0.98, 0.9, 0.5, 0.2, 0.1, 0.05], gt24: [1.1, 2, 5, 10, 0.9, 0.5, 0.2, 0.1], gt7d: [1.1, 2, 10, 0.9, 0.5, 0.1] }
  : { normal: [1], lt24: [2, 10, 0.5, 0.1], gt24: [2, 0.5, 0.1], gt7d: [2, 0.5, 0.1] };
const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "number" ? +v.toPrecision(6) : v))}`);
const memo = {};
const search = (keys, extra = {}) => (memo[keys + JSON.stringify(extra)] ||= T.search({ keys, cfg: { ...V2, ...extra }, categories: CATS, factors: FACT }));
const worst = (r, cat) => r.rows.filter((x) => x.category === cat).reduce((a, x) => (!a || x.total > a.total ? x : a), null);
const brief = (x) => x && { m: x.m, total: x.total, plan: x.plan };

describe("P04 reference model: fixed rules (v2)", function () {
  this.timeout(FULL ? 6 * 3600000 : 3600000); // the full both-keys search takes over an hour

  it("model.fixed.f5_f6_f7_wallet_key_bounds", function () {
    const r = search("E");
    const out = Object.fromEntries(CATS.map((c) => [c, brief(worst(r, c))]));
    log("wallet key, worst per market category", out);
    // normal market and any manipulation held < 24 h: 100 to new people + swap loss (fee-inclusive, <= 10)
    for (const c of ["normal", "lt24"]) expect(worst(r, c).total, c).to.be.at.most(110);
    // held > 24 h (any length): buys lose at most their notional (500); X sends and sells are valued at the peak pO
    // since listing, so they cannot exceed their limits in value either
    for (const c of ["gt24", "gt7d"]) expect(worst(r, c).total, c).to.be.at.most(600);
    // F6: liquidity add by the wallet key is refused; F7: borrow / collateral by the wallet key are refused
    for (const x of r.rows) { expect(x.paths.lpAddE, `lpAddE ${x.category} ${x.m}`).to.be.at.most(0.01); expect(x.paths.borrowSendE).to.be.at.most(100); }
    const bl = [];
    for (const victimEth of [0.4, 1, 2]) for (const m of [0.05, 0.1]) bl.push(T.borrowLiquidate({ victimEth, m, cfg: V2 }));
    log("F7 under v2", bl.map((x) => [x.victimEth, x.m, x.collateralRefusal, x.borrowRefusal, +x.taken.toFixed(2)]));
    for (const x of bl) { expect(x.borrowRefusal).to.equal("PhoneKeyRequired"); expect(x.taken).to.be.at.most(0.01); }
  });

  it("model.fixed.wallet_key_30_days_550", function () {
    const m = T.month({ days: 31, everyH: FULL ? 2 : 6, cfg: V2 });
    log("wallet key, 30 days, normal market", { total: m.total, maxAny24h: m.maxDay, maxAny30d: m.max30 });
    expect(m.maxDay).to.be.at.most(110);
    expect(m.max30).to.be.at.most(550);
  });

  it("model.fixed.f8_f9_both_keys_first_24h", function () {
    // default v2: strong-key swaps and adds are counted (fee-inclusive) against the floor / peak of pO since listing
    const r = search("both");
    const out = Object.fromEntries(CATS.map((c) => [c, brief(worst(r, c))]));
    log("both keys (listing floor / peak anchor), worst per category", out);
    // normal market and manipulation < 24 h: 100 + qStranger 1,000 (+ <= 10 of everyday swap loss)
    for (const c of ["normal", "lt24"]) expect(worst(r, c).total, c).to.be.at.most(1110);
    // a manipulation pre-held > 24 h adds the wallet key's own loss on buys (<= its 500 notional): <= 1,600
    for (const c of ["gt24", "gt7d"]) expect(worst(r, c).total, c).to.be.at.most(1600);
    // F9: churn now uses up qStranger at least as fast as it costs the victim
    const base = T.baseWorld(V2), st = T.manipulate(base, 1, "normal");
    const churn = T.runPlan(base, st, ["eqChurn", "eqSendNew", "sendNewUSD"]);
    log("churn + EQ send + E send, normal market", churn.taken);
    expect(churn.taken).to.be.at.most(1110);
    // the alternative anchor (24 h and 7-day extremes) is beaten by a manipulation pre-held > 7 days: honest figure
    const r7 = search("both", { eqAnchor: "7d" });
    log("both keys with the 7-day anchor instead, worst per category", Object.fromEntries(CATS.map((c) => [c, brief(worst(r7, c))])));
    for (const c of ["normal", "lt24"]) expect(worst(r7, c).total, c).to.be.at.most(1110);
    expect(worst(r7, "gt7d").total).to.be.above(1600);
  });
  it("model.fixed.both_keys_no_safe_account_v2", function () {
    const r = T.bothKeysNoSafe({ cfg: V2 });
    log("both keys, no safe account, v2", r);
    expect(r.takenInWindow).to.be.at.most(1110);
    expect(r.safeSet).to.equal("held 72 h");
  });

  // ---- P13 A3b: the borrow limit (any key; default 0; raise held 48 h) and the held-send health rule ---------------
  it("model.fixed.borrow_limit_default_0_raise_held_48h", function () {
    const W = require("../../model/world");
    const { u } = W;
    const w = W.designWorld({ cfg: V2 });
    const k = w.k;
    W.account(k, "ann", { [w.USD]: u(10000), [w.ETH]: u(2) });
    k.do({ type: "setCollateral", account: "ann", by: "EQ", asset: w.ETH, on: true });
    const borrow = (amt, asset = 0) => k.apply({ type: "borrow", account: "ann", by: "EQ", asset, amount: amt });
    // never raised: every strong-key borrow is refused, fUSD or fETH
    expect(borrow(u(60)).error).to.equal("LimitExceeded");
    expect(borrow(u(60)).args).to.deep.equal([5]);
    k.do({ type: "setCollateral", account: "ann", by: "EQ", asset: w.USD, on: true });
    expect(borrow(u("0.05"), w.ETH).error).to.equal("LimitExceeded");
    // a raise needs the strong key and waits 48 h; the wallet key alone cannot raise
    expect(k.apply({ type: "setLimits", account: "ann", by: "M", limits: { eBorrowMax: u(1000) } }).error).to.equal("BadLimits");
    expect(k.apply({ type: "setLimits", account: "ann", by: "EQ", limits: { eBorrowMax: u(1_000_001) } }).error).to.equal("BadLimits");
    const id = k.do({ type: "setLimits", account: "ann", by: "EQ", limits: { eBorrowMax: u(1000) } });
    W.runFor(k, 48 * 3600 - 60, 3600);
    expect(k.apply({ type: "execute", heldId: id }).error).to.equal("HeldNotExecutable");
    expect(borrow(u(60)).error).to.equal("LimitExceeded");
    W.runFor(k, 120, 60);
    k.do({ type: "execute", heldId: id });
    // within the limit: accepted; the whole debt (fETH at pHi) counts, so 1,000 is the cap across assets
    expect(borrow(u(900)).ok).to.equal(true);
    const r = borrow(u(150));
    expect([r.error, r.args]).to.deep.equal(["LimitExceeded", [5]]);
    // a later lowering (instant, no strong key) voids a raise queued before it
    const id2 = k.do({ type: "setLimits", account: "ann", by: "EQ", limits: { eBorrowMax: u(5000) } });
    k.do({ type: "setLimits", account: "ann", by: "M", limits: { eBorrowMax: u(950) } });
    W.runFor(k, 49 * 3600, 3600);
    expect(k.apply({ type: "execute", heldId: id2 }).error).to.equal("HeldNotExecutable");
    expect(k._pol("ann").limits.eBorrowMax).to.equal(u(950));
  });

  it("model.fixed.held_send_health_rule_at_queue_and_execution", function () {
    const W = require("../../model/world");
    const { u } = W;
    const out = {};
    for (const rules of ["v1", "v2"]) {
      const w = W.designWorld({ cfg: { rules } });
      const k = w.k;
      W.account(k, "bea", { [w.USD]: u(20000) });
      k.presetBorrowLimit("bea", u(1_000_000));
      k.do({ type: "setCollateral", account: "bea", by: "EQ", asset: w.USD, on: true });
      k.do({ type: "borrow", account: "bea", by: "EQ", asset: w.ETH, amount: u("1.4") }); // fETH debt, fUSD collateral
      // a held send of most of the fUSD collateral (above qStranger, so it is held and escrowed)
      const q = k.apply({ type: "send", account: "bea", by: "EQ", to: "x", asset: w.USD, amount: u(17000) });
      // a smaller held send that passes at queue time, then the debt's price rises before it executes
      const q2 = k.apply({ type: "send", account: "bea", by: "EQ", to: "x", asset: w.USD, amount: u(12000) });
      let exec = null;
      if (q2.ok) {
        const wh = new W.Whale(k, "wh"), pump = (W.P0 * 8n) / 5n;
        W.holdUntilFollowed(k, wh, w.pETH, pump, 40n, 23 * 3600, 600);
        W.runFor(k, 24 * 3600, 3600, () => { wh.pushTo(w.pETH, pump); });
        exec = k.apply({ type: "execute", heldId: q2.result.held });
      }
      out[rules] = { bigHeld: q.ok ? "queued" : q.error, smallHeld: q2.ok ? "queued" : q2.error, execAfterPump: exec && (exec.ok ? "executed" : exec.error) };
    }
    log("held sends with debt (v1 had no health rule on the held path)", out);
    expect(out.v1.bigHeld).to.equal("queued"); // the gap, kept as evidence
    expect(out.v2.bigHeld).to.equal("Unhealthy");
    expect(out.v2.smallHeld).to.equal("queued");
    expect(out.v2.execAfterPump).to.equal("Unhealthy");
  });

  it("model.fixed.both_keys_borrow_then_move_never_raised_le_1110", function () {
    // the strong-key borrow-then-crash / pump plays (now also inside the both-keys search, group eqBorrow): with the
    // borrow limit never raised nothing can be borrowed, so they take nothing
    const rows = T.borrowPlays({ L: null, cfg: V2 });
    log("borrow plays, borrow limit never raised", rows.map((x) => [x.play, x.f, x.shrink, x.refusal, +x.taken.toFixed(2)]));
    for (const x of rows) { expect(x.refusal).to.equal("LimitExceeded"); expect(x.borrowed).to.equal(0); expect(x.taken).to.be.at.most(0.01); }
  });

  it("model.fixed.both_keys_borrow_limit_table", function () {
    // what an owner-set borrow limit L exposes in the first 24 h with both keys stolen (published as a table, no
    // formula): each row is one play (borrow to the limit, shrink the collateral, take the stranger allowance, then
    // the whale moves the price < 24 h and keepers liquidate), plus the wallet key's 100 + 10 not included here
    const table = [];
    for (const L of [500, 1000, 5000]) for (const x of T.borrowPlays({ L, cfg: V2 })) {
      table.push({ L, play: x.play, f: x.f, shrink: x.shrink, borrowed: +x.borrowed.toFixed(2), liqs: x.liqs, taken: +x.taken.toFixed(2) });
      expect(x.borrowed).to.be.at.most(L + 0.01); // never more debt than the limit (fETH debt valued at P0 here)
    }
    log("both keys, first 24 h, by borrow limit", table);
    const worst = (L) => Math.max(...table.filter((r) => r.L === L).map((r) => r.taken));
    log("worst per L", { 500: worst(500), 1000: worst(1000), 5000: worst(5000) });
    // the class is real once borrowing is switched on: above the no-borrowing bound
    expect(worst(5000)).to.be.above(1110);
  });

  it("model.fixed.f1_pump_and_borrow_no_bad_debt", function () {
    const r = C.pumpAndBorrow({ cfg: V2, variants: [false, true] });
    log("pump and borrow v2", { maxPnL: r.maxPnL, maxBadDebt: r.maxBadDebt, borrowedMax: Math.max(...r.rows.map((x) => x.borrowed)) });
    for (const x of r.rows) expect(x.attackerPnL).to.be.below(0);
    expect(r.maxBadDebt).to.equal(0);
    expect(Math.max(...r.rows.map((x) => x.borrowed))).to.be.at.most(4500.01); // the ceiling no longer grows with a pump
  });

  it("model.fixed.f3_deepen_drain_within_stated_max_loss", function () {
    const rows = [];
    for (const days of [26 / 24, 8, 22]) {
      const d = C.crashDeepenDrain(500, FULL ? [1, 2, 3] : [1, 3], { cfg: V2, deepenSeconds: Math.round(days * 86400) });
      for (const x of d.rows) rows.push({ deepenDays: +days.toFixed(2), ceilingAtBorrow: d.ceilingAtBorrow, zf: x.zf, debt: x.debt, statedAtBorrow: x.statedAtBorrow, statedAfterDrain: x.statedAfterDrain, shortfall: x.shortfall, saversLoss: x.saversLoss });
      // the ratchet: the effective ceiling grows at most x1.25 per 7 days
      expect(d.ceilingAtBorrow).to.be.at.most(4500 * Math.pow(1.25, days / 7) + 1);
    }
    log("deepen-borrow-drain-crash v2", rows);
    for (const x of rows) {
      expect(x.saversLoss).to.be.at.most(x.statedAtBorrow + 0.01); // savers never lose more than the figure shown
      expect(x.statedAfterDrain).to.be.at.least(x.statedAtBorrow - 0.01); // and the figure does not fall with the depth
    }
  });

  it("model.fixed.f4_borrower_loss_table", function () {
    // inherent: published as a table, not fixed by a mechanism. Borrower at health 2.0 with 5 fETH (debt 3,857).
    const r = C.honestPartial({ cfg: V2, zs: FULL ? null : [0.45, 0.5, 0.6, 0.8, 1.0, 1.5], grid: 0.05, zMax: 2 });
    const table = r.sweep.map((c) => ({ crashFETH: c.crashFETH, drop: +c.drop.toFixed(3), holdH: c.holdH, borrowerLoss: Math.round(c.borrowerLoss), collateralSold: +c.collateralSold.toFixed(3), hAfterFirst: c.hAfterFirstLiquidation }));
    log("borrower loss table (v2)", table);
    expect(r.first.hAfterFirstLiquidation).to.be.within(1.10, 1.15);
    for (const c of r.sweep) expect(c.borrowerLoss).to.be.at.most(5 * 3000 + 1); // never more than the collateral at P0 (the borrowed fUSD stays)
  });

  it("model.fixed.fuzz_v2_no_invariant_violation", function () {
    const { fuzz } = require("../../model/scenarios/fuzz");
    const steps = Number(process.env.KEEL_FUZZ_STEPS || 5000), seed = Number(process.env.KEEL_FUZZ_SEED || 0x4b45454c);
    const r = fuzz({ steps, seed, cfg: V2 });
    log("fuzz v2", { steps, seed: "0x" + seed.toString(16), accepted: r.okCount, violations: r.violations.length, windowViolations: r.windowViolations.length, held: Object.keys(r.ops).filter((k) => /execute/.test(k)).map((k) => r.ops[k]) });
    if (r.violations.length) log("first violations", r.violations.slice(0, 5));
    expect(r.violations).to.deep.equal([]);
    expect(r.windowViolations).to.deep.equal([]);
  });

  it("model.fixed.trending_refusal_v2", function () {
    const out = [];
    for (const by of ["E", "EQ"]) for (const trendPct of [0, 10, 30, -30]) {
      const r = M.trendingRefusal({ trendPct, days: 30, cfg: V2, by });
      out.push({ by, trendPct, buyRefusal: r.buyRefusalRate, sellRefusal: r.sellRefusalRate, held: { buy: r.stats.buy.refused.held || 0, sell: r.stats.sell.refused.held || 0 } });
    }
    log("trending refusal v2 (40 fUSD each way every 6 h)", out);
    for (const x of out) expect(x.buyRefusal).to.be.within(0, 1);
  });
});
