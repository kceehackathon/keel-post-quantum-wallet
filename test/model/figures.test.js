"use strict";
// P04 acceptance: the design's worked figures, re-derived by the reference model (model/). Where the model's honest
// value differs from the design's figure, the test asserts the model's value and says so in a comment.
const { expect } = require("chai");
const F = require("../../model/scenarios/figures");

const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "bigint" ? v.toString() : typeof v === "number" ? +v.toPrecision(7) : v))}`);

describe("P04 reference model: design figures", function () {
  this.timeout(600000);

  it("model.rates_fusd_u60_2_43", function () {
    const r = F.ratesU60();
    log("rates", r);
    expect(r.U).to.equal(0.6);
    expect(r.borrowAPR).to.be.closeTo(0.045, 1e-15);
    expect(r.supplyAPR).to.be.closeTo(0.0243, 1e-15);
    // Design: indices 1.003705 / 1.002001 and Ada 10,000 -> 10,020.01 after 30 days, at a constant 4.50%.
    // The model accrues on every touch while cash stays fixed and debt grows, so U (and the rate) creep up:
    // 1.003708 / 1.002002 and 10,020.02. Matches the design within 3e-6 on the indices and 0.02 fUSD on Ada.
    expect(r.B30).to.be.closeTo(1.003705, 1e-5);
    expect(r.I30).to.be.closeTo(1.002001, 1e-5);
    expect(r.ada30).to.be.closeTo(10020.01, 0.02);
    // the state is reachable only through three borrow calls: one call of 150,000 fails the U cap on projected cash
    expect(r.singleCallRefusal).to.equal("UtilisationCap");
  });

  it("model.lp_yield_11_38", function () {
    // DISCREPANCY (reported): the design's 11.38% (10.14% fees + 1.24% interest) is not what the rules give.
    // (1) LPs keep 0.25% of the input, but valued at the pool's own price the sell legs are worth ~0.8% less than their
    //     fUSD leg, so the fee part is 10.06% at exactly 20,000 a day; (2) the interest part is the fUSD half at
    //     2.43% (1.215%); the design's fETH utilisation of 10% is unreachable because the volatile-debt ceiling (D18)
    //     caps fETH debt at 5% of the 30-fETH side = 1.5 fETH. Model: 11.28% (11.30% with the fETH debt injected).
    const r = F.lpYield({ days: 30 });
    const inj = F.lpYield({ days: 30, injectEthU10: true });
    log("lp yield (reachable)", r); log("lp yield (fETH U injected)", inj);
    expect(r.fusdU).to.be.closeTo(0.6, 1e-9);
    expect(r.ethRefusal).to.equal("CeilingReached");
    expect(r.ethBorrowed).to.be.closeTo(1.5, 1e-9);
    expect(r.feeAPR).to.be.closeTo(0.1006, 0.0005);
    expect(r.interestAPR).to.be.closeTo(0.0122, 0.0003);
    expect(r.totalAPR).to.be.closeTo(0.1128, 0.0005);
    expect(inj.totalAPR).to.be.closeTo(0.1130, 0.0005);
    expect(r.totalAPR).to.be.below(0.1138 - 0.0005); // the design figure is not reproduced
  });

  it("model.exit_value_2feth_5625", function () {
    const r = F.exitValue2();
    log("exit value", r);
    expect(r.V).to.be.closeTo(5625, 1e-9);
    expect(r.maxBorrow).to.be.closeTo(2812.5, 1e-9);
    // Health with 1,500 debt: 2.25 in exact arithmetic. The model's TWAP of a constant price (exp of ln) lands a few
    // wei under spot, pO < spot, so H_LT = 2.2499..., which "rounded down" (D48) displays as 2.24, not 2.25.
    expect(r.hLt).to.be.within(2.2499, 2.25);
  });

  it("model.main_screen_11600", function () {
    const r = F.mainScreen();
    log("main screen", { ...r, raw: undefined });
    // Balance at mid: 11,600.00 in the design; the model shows 11,599.99 because the pair value (2,000) and the
    // rounding-down rules each lose a few wei. Every other line matches exactly.
    expect(Number(r.balance)).to.be.closeTo(11600, 0.011);
    expect(r.savingsLine).to.equal("6000.00");
    expect(r.saleValue).to.equal("4285.71");
    expect(r.health).to.equal("2.85");
    expect(r.canBorrow).to.equal("1242.85");
    expect(r.swapOut).to.equal("0.0993");
    // the 300 everyday swap is allowed (fill 99.67% of the anchor) and uses 0.99 of the 10-a-day loss limit
    expect(Number(r.swapAnchorLoss)).to.be.closeTo(0.99, 0.01);
  });

  it("model.stated_max_loss_8125", function () {
    const r = F.statedMaxLoss();
    log("stated max loss", r);
    expect(r.ceilETH).to.be.closeTo(4500, 1e-9);
    expect(r.ceilBTC).to.be.closeTo(4500, 1e-9);
    expect(r.ceilQOR).to.be.closeTo(1125, 1e-9);
    expect(r.reserve).to.equal(2000);
    expect(r.fUSD).to.be.closeTo(8125, 1e-9);
    // As a formula this is exact. Whether it bounds real losses is tested in model.crash_table_ceiling5_cf50
    // (depth-drain variant: it does not when an attacker deepens the pool before borrowing).
  });
});
