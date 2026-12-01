"use strict";
// P04 acceptance (ADV): credit attacks searched under the architecture's rules. The whale trades only through Keel
// (EQ swaps of <= 10% of depth, anchor loss <= 1,000 a day per account, so it uses sybil accounts), holds prices
// with keeper pokes, and for each crash size both whale strategies are run (hold the crash during liquidations, or
// let the liquidation sales push it lower); the worse one for the victim is kept.
// Set KEEL_MODEL_FULL=1 for the fine grids (0.05 of the pool's fETH, up to 3x); the default grid is coarser.
const { expect } = require("chai");
const C = require("../../model/scenarios/credit_attacks");

const FULL = process.env.KEEL_MODEL_FULL === "1";
const log = (name, o) => console.log(`      [model] ${name}: ${JSON.stringify(o, (k, v) => (typeof v === "number" ? +v.toPrecision(6) : v))}`);
const brief = (c) => c && { zf: c.zf, capitalFETH: c.capitalFETH, drop: c.drop, holdH: c.holdH, shortfall: c.shortfall, saversLoss: c.saversLoss, profitAtP0: c.profitSpot, profitExitConv: c.profitExit, sybils: c.sybils, whaleStrategy: c.repush ? "hold" : "let-fall" };

describe("P04 reference model: credit attacks (ADV)", function () {
  this.timeout(1800000);

  it("model.pump_and_borrow_21_cases_all_lose", function () {
    // 7 pump factors x 3 pre-holdings, each in two variants: borrow in the pump's block, and borrow after holding the
    // pump until pO followed (the design's caveat 2). Every account holding pumped fETH borrows the most it can.
    const r = C.pumpAndBorrow();
    const instant = r.rows.filter((x) => !x.held), held = r.rows.filter((x) => x.held);
    log("pump instant", instant.map((x) => [x.k, x.H, x.borrowed, Object.keys(x.refusals)[0] || "-"]));
    log("pump held", held.map((x) => [x.k, x.H, +x.borrowed.toFixed(0), +x.attackerPnL.toFixed(0), +x.badDebt.toFixed(1)]));
    expect(r.rows.length).to.equal(42);
    for (const x of instant) { expect(x.borrowed).to.equal(0); expect(x.refusals).to.have.property("MarketNotCalm"); }
    for (const x of r.rows) expect(x.attackerPnL).to.be.below(0);
    // DISCREPANCY (reported): the design says "bad debt 0" in all 21 cases. With the pump held until pO follows,
    // sybils that each bought a little fETH borrow at the pumped exit value (the ceiling also grows with sqrt(pO));
    // when a market maker restores the price they are under water. Model: bad debt 304 fUSD at x4 and 4,849 fUSD at
    // x9 (no pre-held fETH); the x9 case exceeds the 2,000 reserve, so savers lose ~2,849 - at a cost of ~144,000 to
    // the attacker (griefing, not profit). Bounded by the ceiling in force when borrowing (13,500 at the x9 pO).
    const bad = held.filter((x) => x.badDebt > 0);
    log("pump bad debt cases", bad.map((x) => ({ k: x.k, H: x.H, badDebt: x.badDebt, attackerPnL: x.attackerPnL })));
    expect(r.maxBadDebt).to.be.above(0);
    for (const x of held) expect(x.badDebt).to.be.at.most(x.borrowed);
    expect(r.maxBadDebt).to.be.at.most(13500);
  });

  it("model.crash_table_ceiling5_cf50", function () {
    const zs = FULL ? null : [0.2, 0.3, 0.4, 0.45, 0.5, 0.7, 1, 2, 3];
    const r = C.crashTable(500, { zs, grid: 0.05, zMax: 3 });
    log("ceiling 5%: first bad debt", brief(r.firstBad));
    log("ceiling 5%: first profit at P0 marks", brief(r.firstProfit));
    log("ceiling 5%: rows 0.5x/1x/2x/3x", r.table.map(brief));
    log("ceiling 5%: max shortfall", r.maxShortfall);
    expect(r.ceiling).to.be.closeTo(4500, 1e-6);
    // design: first bad debt at a 51% drop with 16.2 fETH (54% of the pool). Model: 51.1% with 16.27 fETH, reached
    // when the whale lets the liquidation sales push the price below its crash level.
    expect(r.firstBad.drop).to.be.closeTo(0.51, 0.01);
    expect(r.firstBad.capitalFETH).to.be.closeTo(16.2, 0.35);
    expect(r.firstBad.profitSpot).to.be.below(0);
    // design: "bad debt can never exceed 4,500" - true at a fixed depth:
    expect(r.maxShortfall).to.be.at.most(4500);
    for (const c of r.sweep) expect(c.shortfall).to.be.at.most(4500);
    // DISCREPANCY (reported): the ceiling is read at borrow time from kMin24. An attacker who doubles the pool's
    // depth for 25 h borrows the doubled ceiling (9,000), removes his liquidity (EQ removal has no price rule), then
    // crashes the original pool: the shortfall then exceeds 4,500 and the savers lose more than the stated maximum.
    const d = C.crashDeepenDrain(500, FULL ? [0.5, 1, 2, 3] : [1, 3]);
    log("deepen-borrow-drain-crash", { ceilingAtBorrow: d.ceilingAtBorrow, rows: d.rows.map(brief) });
    expect(d.ceilingAtBorrow).to.be.closeTo(9000, 1);
    expect(Math.max(...d.rows.map((x) => x.shortfall))).to.be.above(4500);
  });

  it("model.crash_table_ceiling10", function () {
    const zs = FULL ? null : [0.3, 0.4, 0.5, 1, 2, 3];
    const r = C.crashTable(1000, { zs, grid: 0.05, zMax: 3, rows: FULL ? [0.5, 1, 2, 3] : [0.5, 3] });
    log("ceiling 10%: first bad debt", brief(r.firstBad));
    log("ceiling 10%: first profit at P0 marks", brief(r.firstProfit));
    log("ceiling 10%: rows", r.table.map(brief));
    expect(r.ceiling).to.be.closeTo(9000, 1e-6);
    // design (Keel's 10%): first bad debt at 21.3 fETH and a 53% drop; first profit at 22.5 fETH (+277, bad debt 528)
    // in the design's convention (collateral valued at its exit value); up to 7,690 of bad debt at 97.5 fETH.
    expect(r.firstBad.capitalFETH).to.be.closeTo(21.3, 0.5);
    expect(r.firstBad.drop).to.be.closeTo(0.53, 0.01);
    const at05 = r.table.find((c) => c.zf === 0.5);
    expect(at05.shortfall).to.be.closeTo(528, 60);
    expect(at05.profitExit).to.be.above(0); // profitable only in the exit-value convention; at P0 marks it loses
    expect(at05.profitSpot).to.be.below(0);
    expect(r.maxShortfall).to.be.closeTo(7700, 300);
    expect(r.maxShortfall).to.be.at.most(9000);
  });

  it("model.honest_partial_906", function () {
    const zs = FULL ? null : [0.3, 0.4, 0.45, 0.5, 0.6, 0.8, 1.0, 1.5];
    const r = C.honestPartial({ zs, grid: 0.05, zMax: 2 });
    log("honest partial: debt", r.debt);
    log("honest partial: smallest liquidating crash (the design's case)", r.first);
    log("honest partial: worst crash", r.worst);
    log("honest partial: sweep", r.sweep.map((c) => [c.zf, +c.drop.toFixed(3), +c.borrowerLoss.toFixed(0), +c.whaleProfit.toFixed(0), c.hAfterFirstLiquidation]));
    // design: borrower at health 2.0 with 5 fETH loses ~906 (whale +758) to a 13.5-fETH crash held >= 3.5 h.
    // Model at the smallest liquidating crash (13.5 fETH, 52% drop, held 3.9 h): borrower -924 at the restored price
    // (-488 if the whole position is valued at its pre-attack exit value), whale +711; health after 1.10-1.15.
    expect(r.first.crashFETH).to.be.closeTo(13.5, 0.31);
    expect(r.first.holdH).to.be.at.least(3.5);
    expect(r.first.borrowerLoss).to.be.closeTo(906, 60);
    expect(r.first.whaleProfit).to.be.closeTo(758, 80);
    expect(r.first.hAfterFirstLiquidation).to.be.within(1.10, 1.15);
    // DISCREPANCY (reported): ~906 is the loss at the *smallest* crash. The whale chooses the crash: past ~60% the 25%
    // clamp binds (health after the first slice ~1.00), and a 75% crash (one pool of fETH, held 7.3 h) sells all 5 fETH:
    // the borrower loses ~11,300 and the whale gains ~10,900. Partial liquidation bounds the loss only near the threshold.
    expect(r.worst.borrowerLoss).to.be.above(10000);
  });
});
