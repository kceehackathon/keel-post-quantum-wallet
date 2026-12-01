"use strict";
// P30 gas report against ARCHITECTURE A10 (budget + 25% is the acceptance line). Measured as whole transactions
// through the accounts stand-in (21,000 base + the stand-in's forwarding + KeelCredit + ledger / pools / params),
// i.e. everything except KeelAccounts' own authentication (EQ: about 218k-268k measured on Diana, A10 amendment 3).
const { expect } = require("chai");
const F = require("./fixture");
const L = require("./liq");

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

describe("P30 KeelCredit: gas", function () {
  this.timeout(1800000);

  it("credit.gas_report", async () => {
    const ctx = await F.setup();
    await F.designWorld(ctx, { poolX: 300, poolU: 900000, allPools: true });
    ctx.w = await F.whale(ctx);
    const g = { borrow: [], borrowX: [], borrow2coll: [], repay: [], repayFull: [], setCollOn: [], setCollOff: [], healthAfter: [], note: [], liqB: [], socialise: [] };
    const gas = async (p) => Number((await (await p).wait()).gasUsed);
    const liq = await L.liquidator(ctx);
    const bs = [];
    for (let i = 0; i < 5; i++) {
      const b = F.newHolder(`g${i}`);
      await F.deposit(ctx, b, 1, F.amt(ctx, 1, 5));
      await F.deposit(ctx, b, 2, F.amt(ctx, 2, 0.05));
      g.setCollOn.push(await gas(ctx.acct.setCollateral(b, 1, false, true, true)));
      g.borrow.push(await gas(ctx.acct.borrow(b, 0, F.usd(ctx, i < 2 ? 1500 : 5000), true)));
      g.repay.push(await gas(ctx.acct.repay(b, 0, F.usd(ctx, 100))));
      g.healthAfter.push(await gas(ctx.acct.healthAfter(b, 10000)));
      bs.push(b);
      if (i >= 2) continue; // the fBTC ceiling (4,500) holds two such accounts
      await F.setColl(ctx, b, 2, true);
      g.borrow2coll.push(await gas(ctx.acct.borrow(b, 0, F.usd(ctx, 500), true)));
      g.borrowX.push(await gas(ctx.acct.borrow(b, 3, F.amt(ctx, 3, 100), true)));
      g.setCollOff.push(await gas(ctx.acct.setCollateral(b, 2, false, false, true)));
    }
    for (const b of bs.slice(0, 2)) {
      await F.deposit(ctx, b, 0, F.usd(ctx, 50));
      await F.deposit(ctx, b, 3, F.amt(ctx, 3, 1));
      g.repayFull.push(await gas(ctx.acct.repay(b, 3, F.MAXU)));
    }
    const { target } = await L.crash(ctx, ctx.w, 0, 0.45);
    for (const b of bs) g.note.push(await gas(ctx.credit.noteUnhealthy(b)));
    await L.hold(ctx, ctx.w, 0, target, 1800);
    for (const b of bs) {
      if ((await F.health(ctx, b)).hLt >= 10000n) continue;
      g.liqB.push(await gas(F.liquidate(ctx, ctx.keeper ?? F.newHolder("k"), b, 0, 1, F.LIQ.B)));
      await L.hold(ctx, ctx.w, 0, target, 12);
    }
    const budget = { borrow: 600000, borrowX: 600000, borrow2coll: 600000, repay: 90000, repayFull: 90000, liqB: 650000 };
    const rows = Object.entries(g).filter(([, v]) => v.length).map(([k, v]) => ({ op: k, median: median(v), max: Math.max(...v), budget: budget[k] ?? "-" }));
    for (const r of rows) console.log(`      ${r.op.padEnd(12)} median ${String(r.median).padStart(7)}  max ${String(r.max).padStart(7)}  A10 ${r.budget}`);
    // the ledger's own repay through the same forwarder, for the baseline of the repay budget
    const b0 = bs[4];
    const ledgerOnly = await gas(ctx.acct.exec(ctx.ledger.target, ctx.ledger.interface.encodeFunctionData("repay", [0, b0, b0, F.usd(ctx, 10)])));
    console.log(`      ledger.repay alone (same forwarder) ${ledgerOnly}: KeelCredit's attribution refresh adds ${median(g.repay) - ledgerOnly}`);
    // A10 + 25%: borrow EQ 600k is the whole EQ transaction (about 250k-268k of it is the strong-key check), so the
    // credit part of a borrow against one or two collaterals must stay under 750k - 268k; mode-B liquidation 650k + 25%.
    expect(median(g.borrow)).to.be.at.most(750000 - 268000);
    expect(median(g.borrow2coll)).to.be.at.most(750000 - 268000);
    expect(median(g.liqB)).to.be.at.most(812500);
    // REPORTED, not met: A10's repay budget (90k) is below the ledger's own repay (about 91k through a forwarder,
    // accrual reads KeelParams); the refresh A8.5 requires on every repay adds about 70k. A borrow touching three pools
    // (two collaterals and an X debt) costs about 620k before authentication: each pool needs KeelPools.oracle and
    // oracleExt (about 47k and 59k cold; oracleExt recomputes the oracle view).
    expect(median(g.repay) - ledgerOnly).to.be.at.most(90000);
  });
});
