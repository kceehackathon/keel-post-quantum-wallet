"use strict";
// P20 gas report (A10). KeelPools is called through PoolsModuleHarness.exec (a forwarder standing in for
// KeelAccounts); the forwarder's own cost is measured and subtracted to give KeelPools' share. A10 budgets are for
// whole user transactions (KeelAccounts + KeelPolicy + KeelPools): E swap 230k, E add / remove liquidity 260k.
const { expect } = require("chai");
const { rpc } = require("../helpers/time");
const F = require("./fixture");

const { MODE, WAD } = F;
const wait = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };

describe("pools/gas", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("pools.gas_report", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    const t = F.newHolder("t");
    await F.deposit(ctx, t, 0, 1_000_000n * ctx.U); await F.deposit(ctx, t, 1, 1_000n * WAD);
    // an active market (debt outstanding): every touch accrues, as in production
    const b = F.newHolder("b");
    await F.deposit(ctx, b, 0, 1_000_000n * ctx.U); await F.deposit(ctx, b, 1, 1_000n * WAD);
    await F.asL(ctx, "credit", "borrow", [0, b, 500_000n * ctx.U]);
    await F.asL(ctx, "credit", "borrow", [1, b, 100n * WAD]);
    // warm the oracle history: pokes over 7 hours (ring and buckets written)
    for (let i = 0; i < 70; i++) { await wait(360); await (await ctx.pools.poke(0)).wait(); }
    const gas = async (p) => Number((await (await p).wait()).gasUsed);
    const ex = (fn, args) => F.asP(ctx, "acct", fn, args);
    const rows = [];
    const base = await gas(ctx.acct.exec(ctx.ledger.target, ctx.ledger.interface.encodeFunctionData("marketCount", [])));
    rows.push(["(forwarder baseline: exec of a trivial view)", base]);
    const sw = [];
    for (let i = 0; i < 9; i++) {
      await wait(i % 3 === 0 ? 400 : 60); // some swaps write a ring slot, some the first poke of a new hour
      sw.push(await gas(ex("swap", [t, 0, i % 2 === 0, i % 2 === 0 ? 100n * ctx.U : WAD / 30n, 0, MODE.EVERYDAY])));
    }
    sw.sort((a, b) => a - b);
    const med = sw[4];
    rows.push(["E swap (median of 9; poke + guards + 3 ledger moves)", med]);
    rows.push(["E swap (max of 9)", sw[8]]);
    await wait(60);
    rows.push(["E swap through the limits model (eSwap: + 2 Buckets charges)", await gas(ctx.acct.eSwap(ctx.pools.target, t, 0, false, WAD / 30n, 0))]);
    {
      await wait(60);
      await rpc("evm_setAutomine", [false]);
      const a = await ex("swap", [t, 0, true, 100n * ctx.U, 0, MODE.EVERYDAY]);
      const c = await ex("swap", [t, 0, false, WAD / 30n, 0, MODE.EVERYDAY]);
      await rpc("evm_mine", []);
      await rpc("evm_setAutomine", [true]);
      await a.wait();
      rows.push(["E swap, second in the block (no poke)", Number((await c.wait()).gasUsed)]);
    }
    await wait(3600);
    rows.push(["E swap, first of a new hour (bucket aggregate rebuilt)", await gas(ex("swap", [t, 0, false, WAD / 30n, 0, MODE.EVERYDAY]))]);
    await wait(60);
    rows.push(["EQ swap 5% of depth", await gas(ex("swap", [t, 0, true, 4_000n * ctx.U, 0, MODE.STRONG]))]);
    await wait(60);
    await gas(ex("swap", [t, 0, false, (await F.poolState(ctx, 0)).x * 125n / 10000n * 4n, 0, MODE.STRONG])); // back near pO
    await F.pushTo(ctx, F.newHolder("mm"), 0, (await ctx.pools.oracle(0)).pOWad);
    const adds = [];
    for (let i = 0; i < 5; i++) { await wait(120); adds.push(await gas(ex("addLiquidityEx", [t, 0, WAD, 3_100n * ctx.U, 0, MODE.EVERYDAY]))); }
    adds.sort((a, b) => a - b);
    rows.push(["E add liquidity (median of 5; fold + pro rata + IL figure)", adds[2]]);
    const lp = await ctx.pools.lpOf(0, t);
    const rem = [];
    for (let i = 0; i < 5; i++) { await wait(120); rem.push(await gas(ex("removeLiquidity", [t, 0, lp / 6n, 0, 0, MODE.EVERYDAY]))); }
    rem.sort((a, b) => a - b);
    rows.push(["E remove liquidity (median of 5)", rem[2]]);
    await wait(120);
    rows.push(["poke (ANY)", await gas(ctx.pools.poke(0))]);
    await wait(120);
    rows.push(["fold (ANY)", await gas(ctx.pools.fold(0))]);
    for (const [n, g] of rows) console.log(`      ${n.padEnd(62)} ${String(g).padStart(8)}`);
    console.log(`      KeelPools' share of an E swap: ~${med - base}; A10 budget for the whole E swap tx: 230,000 (+25%: 287,500)`);
    console.log(`      KeelPools' share of an E add / remove: ~${adds[2] - base} / ~${rem[2] - base}; A10 budget for the whole tx: 260,000 (+25%: 325,000)`);
    // KeelPools must leave room for KeelAccounts' E checks and KeelPolicy's two bucket charges (~45k measured by
    // P12 for steady-state policy), inside the +25% acceptance margin
    expect(med - base + 45_000).to.be.at.most(287_500);
    expect(adds[2] - base + 45_000).to.be.at.most(325_000);
    expect(rem[2] - base + 45_000).to.be.at.most(325_000);
  });
});
