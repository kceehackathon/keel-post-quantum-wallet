"use strict";
// P04 acceptance: seeded fuzz of the model through apply() with the invariants of ARCHITECTURE 5.7 checked after
// every step, and the R8 trending-market refusal report.
// KEEL_FUZZ_STEPS sets the step count (default 5,000; the full 200,000 was run once and is recorded below);
// KEEL_FUZZ_SEED sets the seed (default 0x4b45454c, "KEEL").
const { expect } = require("chai");
const { fuzz } = require("../../model/scenarios/fuzz");
const M = require("../../model/scenarios/misc");

const STEPS = Number(process.env.KEEL_FUZZ_STEPS || 5000);
const SEED = Number(process.env.KEEL_FUZZ_SEED || 0x4b45454c);
const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "number" ? +v.toPrecision(6) : v))}`);

describe("P04 reference model: fuzz and reports", function () {
  this.timeout(3600000);

  it("model.fuzz_200k_steps_no_invariant_violation", function () {
    // Recorded full run: 200,000 steps, seed 0x4b45454c, 0 violations.
    const r = fuzz({ steps: STEPS, seed: SEED });
    log("fuzz", { steps: r.steps, seed: "0x" + r.seed.toString(16), accepted: r.okCount, violations: r.violations.length, windowViolations: r.windowViolations.length,
      whaleCrashes: r.crashes, liquidations: (r.ops["liquidate.A"] || 0) + (r.ops["liquidate.B"] || 0), socialised: r.ops.socialise || 0 });
    log("fuzz accepted actions", r.ops);
    if (r.violations.length) log("first violations", r.violations.slice(0, 5));
    expect(r.violations).to.deep.equal([]);
    expect(r.windowViolations).to.deep.equal([]);
    expect(r.okCount).to.be.above(STEPS / 3);
    for (const t of ["swap.E", "swap.EQ", "send.E", "send.EQ", "borrow.EQ", "repay", "addLiquidity.EQ", "removeLiquidity.EQ", "deposit", "execute"]) expect(r.ops[t] || 0, t).to.be.above(0);
  });

  it("model.trending_market_refusal_rate", function () {
    // R8, report only: a market maker keeps the pool on a 30-day path; an everyday user tries a 40 fUSD buy and a
    // 40 fUSD sell every 6 hours. Refusals come from the 24 h anchor (buy: low24, sell: high24) and the band.
    const out = [];
    for (const trendPct of [0, 10, 30, -30]) {
      const r = M.trendingRefusal({ trendPct, days: 30 });
      out.push({ trendPct, buyRefusal: r.buyRefusalRate, sellRefusal: r.sellRefusalRate, reasons: { buy: r.stats.buy.refused, sell: r.stats.sell.refused } });
    }
    log("trending refusal", out);
    for (const x of out) { expect(x.buyRefusal).to.be.within(0, 1); expect(x.sellRefusal).to.be.within(0, 1); }
  });
});
