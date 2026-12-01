"use strict";
// P30 (ADV, L4): the reference model's credit attacks replayed on the REAL contracts, side by side with the model
// (rules v2): pump-and-borrow, the savers' crash tables (ceiling 5% and 10%), deepen-borrow-drain-crash, the honest
// borrower's loss table (MODEL_FINDINGS section 3). KEEL_FUZZ >= 2 runs the full grids.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixture");
const SC = require("./scenarios");
const { FUZZ } = require("./prng");
const { rpc } = require("../helpers/time");
const C = require("../../../model/scenarios/credit_attacks");
const W = require("../../../model/world");

const V2 = { rules: "v2" };
const fmt = (o) => JSON.stringify(o, (k, v) => (typeof v === "number" ? +v.toPrecision(5) : typeof v === "bigint" ? v.toString() : v));
const log = (name, o) => console.log(`      [${name}] ${fmt(o)}`);

describe("P30 KeelCredit: model attacks on the contracts", function () {
  this.timeout(6 * 3600000);

  it("credit.honest_partial_906", async () => {
    // MODEL_FINDINGS section 3: honest borrower at health 2.0 with 5 fETH (debt 3,857), pool 30 / 90,000; the whale
    // crashes and holds, keepers sell in mode B; loss at the restored price. Both columns side by side; for each
    // crash the worse of the two whale strategies (hold during liquidations, or let the sales push it lower).
    const ctx = await SC.designWorld();
    let base = await rpc("evm_snapshot", []);
    const fresh = async () => { await rpc("evm_revert", [base]); base = await rpc("evm_snapshot", []); };
    const zs = [0.45, 0.5, 0.6, 0.8, 1.0, 1.5];
    const variants = [true, false];
    const mBase = C.honestBase(2.0, 5, V2);
    const rows = [];
    for (const zf of zs) {
      let c = null, m = null;
      for (const repush of variants) {
        await fresh();

        const x = await SC.honestCase(ctx, zf, { repush });
        if (!c || x.borrowerLoss > c.borrowerLoss) c = x;
        const y = C.honestCase(mBase, zf, { repush });
        if (!m || y.borrowerLoss > m.borrowerLoss) m = y;
      }
      rows.push({ crashFETH: c.crashFETH, drop: +c.drop.toFixed(3), holdH: [+m.holdH.toFixed(1), +c.holdH.toFixed(1)], loss: [Math.round(m.borrowerLoss), Math.round(c.borrowerLoss)],
        sold: [+m.collateralSold.toFixed(3), +c.collateralSold.toFixed(3)], hAfterFirst: [m.hAfterFirstLiquidation, c.hAfterFirstLiquidation] });
      // the loss never exceeds the collateral at P0 (the borrowed fUSD stays with the borrower)
      expect(c.borrowerLoss).to.be.at.most(5 * 3000 + 1);
      // the first slice closes to 1.10-1.15 when the 25% clamp does not bind
      if (c.hAfterFirstLiquidation !== null && c.hAfterFirstLiquidation >= 1.1) expect(c.hAfterFirstLiquidation).to.be.within(1.1, 1.15);
      // the contracts agree with the model within the oracle's tick and the whale's chunking: 6% of the loss + 60
      expect(Math.abs(c.borrowerLoss - m.borrowerLoss)).to.be.at.most(0.06 * Math.max(c.borrowerLoss, m.borrowerLoss) + 60);
    }
    log("borrower loss table [model, contracts]", rows);
    ctx.table = rows;
    // the smallest crash that liquidates (13.5 fETH, 52%): first slice back to 1.10-1.15 and a loss near 906-924
    const first = rows[0];
    expect(first.hAfterFirst[1]).to.be.within(1.10, 1.15);
    expect(first.loss[1]).to.be.closeTo(924, 120);
    // (the price brake that delayed this first liquidation by its 12 h budget was deleted: the first liquidation now
    // comes after the automatic 30-minute flag, at the loss in rows[0]; FORMAL_SAFETY C6 / AUDIT S1-4)
  });

  it("credit.crash_tables_match_model_5_and_10pct", async () => {
    // model.crash_table_ceiling5_cf50 / ceiling10 under v2: the attacker borrows the whole collateral ceiling, a whale
    // crashes by zf x the pool's fETH and either holds or lets the liquidation sales push it lower; savers lose the
    // shortfall beyond the reserve. Rows [model, contracts]; the worse whale strategy per row, as the model.
    const out = {};
    for (const ceilingBps of [500, 1000]) {
      const ctx = await SC.designWorld({ tunableParams: ceilingBps !== 500 });
      if (ceilingBps === 1000) {
        // A configuration the deployment cannot reach (fETH ceiling is fixed at 5% in KeelParams): kept as a stress row
        // with KeelParamsTunable (TEST ONLY), stepped as the old admin path allowed and the ratchet x1.25 per 7 days: 500 -> 625 -> 781 -> 976 -> 1000
        for (const c of [625, 781, 976, 1000]) {
          const p = await ctx.params.marketParams(1);
          const cur = Object.fromEntries(["r1Bps", "uStarBps", "r2Bps", "reserveFactorBps", "cfBps", "ltBps", "ceilingBps", "borrowCapUBps", "bufferBps", "collateralEnabled", "borrowEnabled"].map((k) => [k, p[k]]));
          await (await ctx.params.setMarketParams(1, { ...cur, ceilingBps: c })).wait();
          for (let d = 0; d < 7; d++) { await F.advance(86400); await F.pokeAll(ctx); await (await ctx.credit.pokeCeiling(1)).wait(); }
        }
        for (let d = 0; d < 7; d++) { await F.advance(86400); await F.pokeAll(ctx); await (await ctx.credit.pokeCeiling(1)).wait(); }
      }
      const [ceil] = await ctx.credit.ceilings(1);
      expect(Number(ceil) / 1e18).to.be.closeTo(ceilingBps * 9, 3);
      let base = await rpc("evm_snapshot", []);
      const fresh = async () => { await rpc("evm_revert", [base]); base = await rpc("evm_snapshot", []); };
      const mBase = C.crashBase(ceilingBps, V2);
      const zs = FUZZ >= 2 ? [0.3, 0.5, 1, 2, 3] : ceilingBps === 500 ? [0.5, 1, 3] : [0.5, 2];
      const rows = [];
      for (const zf of zs) {
        let c = null, m = null;
        for (const repush of [true, false]) {
          await fresh();
          const x = await SC.crashCase(ctx, zf, { repush });
          if (!c || x.shortfall > c.shortfall) c = x;
          const y = C.crashCase(mBase, zf, { repush });
          if (!m || y.shortfall > m.shortfall) m = y;
        }
        rows.push({ zf, drop: +c.drop.toFixed(3), shortfall: [Math.round(m.shortfall), Math.round(c.shortfall)], saversLoss: [Math.round(m.saversLoss), Math.round(c.saversLoss)],
          statedAtBorrow: [Math.round(m.statedAtBorrow), Math.round(c.statedAtBorrow)], whale: c.repush ? "hold" : "let-fall" });
        // C11 on the contracts: savers lose at most the figure shown at borrow time; bad debt at most the ceiling
        expect(c.saversLoss).to.be.at.most(c.statedAtBorrow + 0.01);
        expect(c.shortfall).to.be.at.most(c.ceilingAtBorrow + 0.01);
        expect(Math.abs(c.shortfall - m.shortfall)).to.be.at.most(0.05 * Math.max(c.shortfall, m.shortfall) + 50);
      }
      out[ceilingBps] = rows;
      log(`crash table ceiling ${ceilingBps / 100}% [model, contracts]`, rows);
    }
  });

  it("credit.pump_and_borrow_21_cases_all_lose", async () => {
    // model.fixed.f1_pump_and_borrow_no_bad_debt on the contracts: 7 pump factors x 3 pre-holdings, (a) the pump and
    // the borrows in ONE block: MarketNotCalm; (b) the pump held until pO follows: the v2 ceiling (7-day low, kMin7d,
    // ratchet) does not grow, total borrowing <= 4,500, no bad debt, the attacker loses. KEEL_FUZZ >= 3 runs all 21
    // held cases (the instant ones always run).
    const ctx = await SC.designWorld();
    let base = await rpc("evm_snapshot", []);
    const fresh = async () => { await rpc("evm_revert", [base]); base = await rpc("evm_snapshot", []); };
    const factors = [1.05, 1.2, 1.5, 2, 3, 4, 9], holdings = [0, 10, 30];
    const w = W.designWorld({ cfg: V2 }); W.account(w.k, "keeper", {}, false);
    const instant = [], held = [];
    for (const kf of factors) for (const H of holdings) {
      await fresh();
      const x = await SC.pumpCase(ctx, kf, H, false);
      instant.push([kf, H, x.borrowed, Object.keys(x.refusals).join("/") || "-"]);
      expect(x.borrowed).to.equal(0);
      expect(x.refusals).to.have.property("MarketNotCalm");
    }
    log("pump in the borrow's block (contracts)", instant);
    const heldSet = FUZZ >= 3 ? factors.flatMap((k) => holdings.map((H) => [k, H])) : [[1.2, 0], [2, 10], [4, 0], [9, 0], [9, 30]];
    let maxBorrowed = 0;
    for (const [kf, H] of heldSet) {
      await fresh();
      const x = await SC.pumpCase(ctx, kf, H, true);
      const y = C.pumpCase(w, kf, H, true);
      held.push({ k: kf, H, borrowed: [Math.round(y.borrowed), Math.round(x.borrowed)], badDebt: [+y.badDebt.toFixed(1), +x.badDebt.toFixed(1)], attackerPnL: [Math.round(y.attackerPnL), Math.round(x.attackerPnL)] });
      expect(x.badDebt).to.equal(0);
      expect(x.attackerPnL).to.be.below(0);
      maxBorrowed = Math.max(maxBorrowed, x.borrowed);
    }
    log("pump held until pO follows [model, contracts]", held);
    expect(maxBorrowed).to.be.at.most(4500.01);
  });

  it("credit.deepen_borrow_drain_crash_within_stated", async () => {
    // model.fixed.f3_deepen_drain_within_stated_max_loss on the contracts: a second LP doubles the pool for 1, 8 or
    // 22 days; the attacker borrows the (ratcheted) ceiling, removes the liquidity and a whale crashes the shallow
    // pool. The ceiling grows at most x1.25 per 7 days and savers never lose more than the figure shown at borrow.
    const days = FUZZ >= 2 ? [26 / 24, 8, 22] : [26 / 24, 8, 22];
    const zs = FUZZ >= 2 ? [1, 2, 3] : [1, 3];
    const rows = [];
    for (const d of days) {
      const ctx = await SC.designWorld();
      const mrow = C.crashDeepenDrain(500, zs, { cfg: V2, deepenSeconds: Math.round(d * 86400) });
      // deepen once, then each crash from the same state
      const deep = F.newHolder("deep");
      await F.deposit(ctx, deep, 1, F.amt(ctx, 1, 30));
      await F.deposit(ctx, deep, 0, F.usd(ctx, 90000));
      await F.addLiq(ctx, deep, 0, F.amt(ctx, 1, 30), F.usd(ctx, 90000));
      const secs = Math.round(d * 86400), step = secs > 3 * 86400 ? 3600 : 600;
      for (let t = 0; t < secs; t += step) {
        await F.advance(Math.min(step, secs - t)); await F.pokeAll(ctx);
        if (t % 3600 < step) await (await ctx.credit.pokeCeiling(1)).wait(); // the model updates the ratchet on every poke
      }
      let base = await rpc("evm_snapshot", []);
      for (const zf of zs) {
        let c = null;
        for (const repush of [true, false]) {
          await rpc("evm_revert", [base]); base = await rpc("evm_snapshot", []);
          const x = await SC.crashCase(ctx, zf, { drain: true, repush, deep });
          if (!c || x.saversLoss > c.saversLoss) c = x;
        }
        const m = mrow.rows.find((r) => r.zf === zf);
        rows.push({ deepenDays: +d.toFixed(2), zf, ceilingAtBorrow: [Math.round(mrow.ceilingAtBorrow), Math.round(c.ceilingAtBorrow)], statedAtBorrow: [Math.round(m.statedAtBorrow), Math.round(c.statedAtBorrow)],
          statedAfterDrain: [Math.round(m.statedAfterDrain), Math.round(c.statedAfterDrain)], saversLoss: [Math.round(m.saversLoss), Math.round(c.saversLoss)] });
        expect(c.ceilingAtBorrow).to.be.at.most(4500 * Math.pow(1.25, d / 7) + 1);
        expect(c.saversLoss).to.be.at.most(c.statedAtBorrow + 0.01);
        expect(c.statedAfterDrain).to.be.at.least(c.statedAtBorrow - 0.05); // the debt is 0.01 under the ceiling, which grew for a few seconds
      }
    }
    log("deepen-borrow-drain-crash [model, contracts]", rows);
  });

  it("credit.bad_debt_le_ceiling_fuzz", async () => {
    // (ADV, C11) the savers' loss search on the contracts: random combinations of deepening (x1-x3 for 0-22 days),
    // several attackers who borrow the whole remaining ceiling and walk away with the fUSD, honest borrowers, the drain,
    // a crash of 30% to 99% held or let fall into the liquidation sales. Savers' realised loss (socialised beyond the
    // reserve) must not exceed the stated maximum loss read right after the borrows. Reports the worst ratio.
    const r = require("./prng").prng(0x5a7e);
    const ctx = await SC.designWorld();
    let base = await rpc("evm_snapshot", []);
    const N = 6 * FUZZ;
    const fixed = [
      { name: "deepen x1 22d, borrow, drain, crash 94% let-fall", deepenF: 1, deepenDays: 22, attackers: 1, drain: true, zf: 3, repush: false },
      { name: "deepen x3 8d, 3 attackers + 1 honest, drain, crash 99% hold", deepenF: 3, deepenDays: 8, attackers: 3, honest: 1, drain: true, zf: 9, repush: true },
      { name: "no deepen, 2 attackers, crash 99% let-fall", deepenF: 0, attackers: 2, drain: false, zf: 9, repush: false },
      { name: "crash 30% held, 2 honest + 1 attacker", deepenF: 0, attackers: 1, honest: 2, drain: false, zf: 0.2, repush: true },
    ];
    const cases = [...fixed];
    for (let i = 0; i < N; i++) {
      const deepenF = r.pick([0, 1, 1, 2, 3]);
      cases.push({ name: `random #${i}`, deepenF, deepenDays: deepenF ? r.pick([1.1, 4, 8, 15, 22]) : 0, attackers: r.int(1, 3), honest: r.int(0, 2), drain: deepenF > 0 && r() < 0.8,
        zf: r.pick([0.2, 0.35, 0.5, 1, 2, 3, 6, 9]), repush: r() < 0.5 });
    }
    let worst = { ratio: 0 };
    const rows = [];
    for (const s of cases) {
      await rpc("evm_revert", [base]); base = await rpc("evm_snapshot", []);
      const x = await SC.attack(ctx, s);
      const loss = SC.toNum(x.loss), st = SC.toNum(x.maxStated), last = SC.toNum(x.lastStated);
      const ratio = st > 0 ? loss / st : 0;
      rows.push({ case: s.name, drop: +x.drop.toFixed(3), victims: x.victims, shortfall: Math.round(SC.toNum(x.shortfall)), saversLoss: Math.round(loss), statedAtBorrows: Math.round(st), ratio: +ratio.toFixed(3) });
      if (ratio > worst.ratio) worst = { ratio, case: s.name, loss, stated: st };
      expect(loss, s.name).to.be.at.most(last + 0.01);
      // the ceiling never grew faster than x1.25 per 7 days from where it started
      const c0 = SC.toNum(x.c0);
      for (const c of x.ceilings) expect(SC.toNum(c.c)).to.be.at.most(c0 * Math.pow(1.25, ((s.deepenDays || 0) + (s.weeks || 0) * 7) / 7) + 1);
    }
    log("savers' loss search (contracts)", rows);
    log("worst ratio savers' loss / stated at borrow", worst);
    expect(worst.ratio).to.be.at.most(1);
  });

  it("credit.ratchet_over_weeks_within_stated", async () => {
    // (ADV) a patient attacker deepens the pool x3 and keeps it deep for 6 weeks, borrowing the new room every week,
    // then drains and crashes. The ceiling grows at most x1.25 per 7 days; savers lose at most the last stated figure.
    const ctx = await SC.designWorld();
    const x = await SC.attack(ctx, { deepenF: 3, deepenDays: 0, weeks: 6, attackers: 1, honest: 0, drain: true, zf: 9, repush: false });
    const c = x.ceilings.map((e) => Math.round(SC.toNum(e.c)));
    log("ceiling per week (contracts)", c);
    for (let w = 1; w < x.ceilings.length; w++) {
      const g = SC.toNum(x.ceilings[w].c) / SC.toNum(x.ceilings[w - 1].c);
      const dt = (x.ceilings[w].t - x.ceilings[w - 1].t) / (7 * 86400);
      expect(g).to.be.at.most(Math.pow(1.25, dt) * 1.0001);
    }
    log("ratchet attack: loss vs stated", { saversLoss: Math.round(SC.toNum(x.loss)), statedAtLastBorrow: Math.round(SC.toNum(x.lastStated)), statedAfterDrain: Math.round(SC.toNum(x.statedAfterDrain)) });
    expect(SC.toNum(x.loss)).to.be.at.most(SC.toNum(x.lastStated) + 0.01);
    expect(SC.toNum(x.statedAfterDrain)).to.be.at.least(SC.toNum(x.lastStated) - 0.05);
  });

  it("credit.claim_failing.stated_at_borrow_beaten_by_interest_drift", async () => {
    // DOCUMENTED FAILING CLAIM (R17). "Savers lose at most the figure read when the debt was taken" is false once
    // interest accrues: an attribution is a snapshot of the debt at the last touch, so the borrow-time figure does
    // not include the interest that accrues afterwards (only 10% of it reaches the reserve). The search above never
    // beats the figure (worst 0.98) because it runs for days; here the attackers' debt is left for 10 years at the
    // design world's low utilisation (no other savers: LPs' fUSD is the savings), then a 99.9% crash. The LIVE figure
    // is a bound again as soon as anyone refreshes the attributions (refreshAttribution, ANY; keepers daily).
    const ctx = await SC.designWorld({ savers: 0, whaleUsd: 0 });
    const a1 = await SC.borrowRoom(ctx, "a1", F.usd(ctx, 2250));
    const a2 = await SC.borrowRoom(ctx, "a2", F.usd(ctx, 2250));
    for (const a of [a1, a2]) await (await ctx.acct.exec(ctx.ledger.target, ctx.ledger.interface.encodeFunctionData("transferValue", [0, a.a, ctx.saver, a.D]))).wait();
    const statedAtBorrow = await ctx.credit.statedMaxLoss(0);
    const d0 = (await F.debt(ctx, 0, a1.a)) + (await F.debt(ctx, 0, a2.a));
    await F.advance(10 * 365 * 86400);
    await F.pokeAll(ctx);
    const d1 = (await F.debt(ctx, 0, a1.a)) + (await F.debt(ctx, 0, a2.a));
    const statedStale = await ctx.credit.statedMaxLoss(0);
    for (const a of [a1, a2]) await (await ctx.credit.refreshAttribution(a.a)).wait();
    const statedLive = await ctx.credit.statedMaxLoss(0);
    const s0 = await F.poolState(ctx, 0);
    await F.whaleSwap(ctx, ctx.w, 0, false, s0.x * 30n);
    const target = await F.spotWad(ctx, 0);
    await require("./liq").holdAt(ctx, ctx.w, 0, target, { band: 40n, step: 1800, max: 60 * 3600 });
    const loop = await SC.keeperLoopAll(ctx, [a1.a, a2.a], 0, target, { step: 1800 });
    const loss = loop.soc.soc;
    log("interest drift", { debtAtBorrow: SC.toNum(d0), debtAfter10y: SC.toNum(d1), statedAtBorrow: SC.toNum(statedAtBorrow), statedStale: SC.toNum(statedStale), statedLiveAfterRefresh: SC.toNum(statedLive), saversLoss: SC.toNum(loss), ratioToBorrowTime: SC.toNum(loss) / SC.toNum(statedAtBorrow) });
    expect(loss > statedAtBorrow, "the borrow-time figure is beaten by accrued interest").to.equal(true);
    // (up to the interest of the 60 hours between the refresh and the socialise)
    expect(SC.toNum(loss)).to.be.at.most(SC.toNum(statedLive) * 1.0005, "the refreshed live figure bounds the loss");
  });
});
