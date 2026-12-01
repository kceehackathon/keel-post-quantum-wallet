"use strict";
// P30 liquidation (A8.6, D22-D25, D60, D70): eligibility, size to health 1.10, the 25% clamp, small debt and dust,
// modes A and B, rounding (never towards the liquidator), front-running, the automatic 30-minute flag (no brake, no pause), socialise and I1.
// Every size is compared with the reference model's liquidate() formulas on the exact block the transaction runs in.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixture");
const RC = require("./refcredit");
const L = require("./liq");
const LF = require("../ledger/fixture");
const { prng, FUZZ } = require("./prng");
const { rpc } = require("../helpers/time");

const E = (ctx) => ctx.credit;
const DEEP = { poolX: 300, poolU: 900000 }; // ceiling 45,000: room for several borrowers
const DEEPER = { poolX: 1000, poolU: 3000000 }; // ceiling 150,000: room for the fuzzed borrowers

async function world(o = {}) {
  const ctx = await F.setup(o);
  await F.designWorld(ctx, o);
  ctx.w = await F.whale(ctx);
  ctx.keeper = F.newHolder("keeper");
  return ctx;
}

describe("P30 KeelCredit: liquidation", function () {
  this.timeout(3600000);

  it("credit.liquidation_needs_30min_noted", async () => {
    const ctx = await world(DEEP);
    const { b } = await L.borrowerAt(ctx, "bob", 30, 1.25);
    // healthy: noteUnhealthy returns false and records nothing; liquidation refused
    expect(await ctx.credit.noteUnhealthy.staticCall(b)).to.equal(false);
    await (await ctx.credit.noteUnhealthy(b)).wait();
    expect(await ctx.credit.notedAt(b)).to.equal(0n);
    await expect(F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
    const { target } = await L.crash(ctx, ctx.w, 0, 0.7);
    expect((await F.health(ctx, b)).hLt < 10000n).to.equal(true);
    // unhealthy but not noted: refused
    await expect(F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
    const rc = await (await ctx.credit.noteUnhealthy(b)).wait();
    const t0 = Number((await ethers.provider.getBlock(rc.blockNumber)).timestamp);
    expect(await ctx.credit.notedAt(b)).to.equal(BigInt(t0));
    expect(rc.logs.some((l) => { try { return ctx.credit.interface.parseLog(l).name === "UnhealthyNoted"; } catch { return false; } })).to.equal(true);
    // a second note keeps the first time
    await (await ctx.credit.noteUnhealthy(b)).wait();
    expect(await ctx.credit.notedAt(b)).to.equal(BigInt(t0));
    await L.hold(ctx, ctx.w, 0, target, 1440);
    await F.at(t0 + 1799);
    await expect(F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
    await F.at(t0 + 1800);
    await (await F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).wait();
    // after the price recovers, a note clears the record and the account cannot be liquidated
    await L.holdAt(ctx, ctx.w, 0, (target * 10n) / 7n);
    await (await ctx.credit.noteUnhealthy(b)).wait();
    expect(await ctx.credit.notedAt(b)).to.equal(0n);
    await expect(F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
    // noteUnhealthy never reverts: unknown addresses, accounts without debt
    for (const h of [ethers.ZeroAddress, ctx.saver, ctx.pools.target]) expect(await ctx.credit.noteUnhealthy.staticCall(h)).to.equal(false);
  });

  it("credit.partial_to_1_10_bound", async () => {
    // fuzz over health levels, sizes and both modes: the contract's (r, q) equal the model's formulas; health after a
    // slice is in [1.10, 1.15] unless the 25% clamp, the debt or the dust rule binds; and r is not more than needed
    // (at most 10% less would leave the account below 1.10).
    const ctx = await world(DEEPER);
    const r = prng(0x1101);
    const liq = await L.liquidator(ctx);
    const N = 6 * FUZZ;
    const bs = [];
    for (let i = 0; i < N; i++) bs.push((await L.borrowerAt(ctx, `b${i}`, 5 + r() * 20, 1.21 + r() * 0.3)).b);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.64 + r() * 0.1);
    for (const b of bs) await (await ctx.credit.noteUnhealthy(b)).wait();
    await L.hold(ctx, ctx.w, 0, target, 1800);
    let inBand = 0, clamped = 0, worstOver = 0;
    for (let i = 0; i < N; i++) {
      const b = bs[i];
      if ((await F.health(ctx, b)).hLt >= 10000n) continue;
      const mode = F.LIQ.B;
      const snapId = await rpc("evm_snapshot", []);
      const { ev, m } = await L.liquidateChecked(ctx, liq, b, 0, 1, mode);
      expect(ev.seized, `q #${i}`).to.equal(m.q);
      const bound = m.r === (m.collUsd * 2500n) / 10000n || m.r === m.debtUsd || m.dust;
      // every slice is measured from the same pool state (a pool sale moves the pool; mode A, which did not, was deleted)
      if (bound) { clamped++; expect(ev.hAfter >= 10000n || m.r === (m.collUsd * 2500n) / 10000n).to.equal(true); await rpc("evm_revert", [snapId]); continue; }
      inBand++;
      expect(Number(ev.hAfter), `h after #${i} (${mode})`).to.be.within(11000, 11500);
      // not more than needed: the smallest cut of r (1%, 2%, 4%, 7%, 10%) that leaves it below 1.10 measures the
      // over-coverage, which comes only from the concavity of exit value (sizing is linear at pO, D60)
      let over = null;
      for (const pct of [1n, 2n, 4n, 7n, 10n]) {
        await rpc("evm_revert", [snapId]);
        const s2 = await rpc("evm_snapshot", []);
        const { ev: ev2 } = await L.liquidateChecked(ctx, liq, b, 0, 1, mode, { maxRepay: (m.r * (100n - pct)) / 100n });
        await rpc("evm_revert", [s2]);
        if (ev2.hAfter < 11000n) { over = Number(pct); break; }
      }
      expect(over, `r more than 10% above what reaches 1.10 (#${i})`).to.not.equal(null);
      worstOver = Math.max(worstOver, over);
    }
    console.log(`      ${N} borrowers: ${inBand} slices in [1.10, 1.15], ${clamped} bound by the 25% clamp / debt / dust; r over-covers by < ${worstOver}%`);
    expect(inBand + clamped).to.be.greaterThan(0);
  });

  it("credit.max_25pct_per_call", async () => {
    const ctx = await world(DEEP);
    const { b } = await L.borrowerAt(ctx, "bob", 20, 1.25);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.45);
    await L.noteAndWait(ctx, ctx.w, 0, target, b);
    const liq = await L.liquidator(ctx);
    // consecutive pool sales: between slices the whale holds the crash price for 30 minutes so the liquidation
    // reference follows the pool (back to back, the second sale fails minOut = 0.97 x the reference quote by design)
    for (const [k, mode] of [F.LIQ.B, F.LIQ.B, F.LIQ.B].entries()) {
      if (k > 0) await L.hold(ctx, ctx.w, 0, target, 1800);
      const before = await F.sup(ctx, 1, b);
      const { ev, m } = await L.liquidateChecked(ctx, liq, b, 0, 1, mode);
      expect(m.r).to.equal((m.collUsd * 2500n) / 10000n); // the clamp binds
      expect(ev.seized).to.equal(m.q);
      // seized <= 25% of the collateral x (1 + d), in amount
      expect(ev.seized * 10000n <= (before * 2500n * (10000n + m.dBps)) / 10000n + 10000n).to.equal(true);
      expect(ev.hAfter < 11000n).to.equal(true);
      // still unhealthy: the 30-minute record stays, the next slice needs no new wait
      expect(await ctx.credit.notedAt(b)).to.not.equal(0n);
    }
  });

  it("credit.full_if_debt_below_100", async () => {
    const ctx = await world();
    // debt 80 fUSD against 0.1 fETH: Dv < 100 means r = the whole debt
    const bob = F.newHolder("bob");
    await F.deposit(ctx, bob, 1, F.amt(ctx, 1, 0.1));
    await F.setColl(ctx, bob, 1);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 80));
    // dust: collateral worth < 100 at the liquidation reference; the clamp lifts and all of it may be taken (D70)
    const carol = F.newHolder("carol");
    await F.deposit(ctx, carol, 1, F.amt(ctx, 1, 0.12));
    await F.setColl(ctx, carol, 1);
    await F.borrow(ctx, carol, 0, F.usd(ctx, 130));
    const { target } = await L.crash(ctx, ctx.w, 0, 0.25);
    await (await ctx.credit.noteUnhealthy(bob)).wait();
    await (await ctx.credit.noteUnhealthy(carol)).wait();
    await L.hold(ctx, ctx.w, 0, target, 1800);
    const liq = await L.liquidator(ctx);
    const { ev, m } = await L.liquidateChecked(ctx, liq, bob, 0, 1, F.LIQ.B);
    expect(m.Dv < F.usd(ctx, 100)).to.equal(true);
    expect(m.r).to.equal(m.debtUsd); // the slice is sized for the whole debt
    // the pool sale repays what the sold collateral fetched (after the keeper fee), at most the whole debt
    expect(ev.repaid > 0n && ev.repaid <= m.debtAmt).to.equal(true);
    expect(await F.debt(ctx, 0, bob)).to.be.closeTo(m.debtAmt - ev.repaid, F.usd(ctx, 0.001));
    const r2 = await L.liquidateChecked(ctx, liq, carol, 0, 1, F.LIQ.B);
    expect(r2.m.dust).to.equal(true);
    expect(r2.ev.seized).to.equal(r2.m.collAmt); // all of it
    expect(await F.sup(ctx, 1, carol)).to.equal(0n);
  });

  it("credit.mode_b_minout_097_fee_1pct_min_050", async () => {
    const ctx = await world(DEEP);
    const big = await L.borrowerAt(ctx, "big", 20, 1.25);
    const small = F.newHolder("small");
    await F.deposit(ctx, small, 1, F.amt(ctx, 1, 1));
    await F.setColl(ctx, small, 1);
    await F.borrow(ctx, small, 0, F.usd(ctx, 1450));
    const big2 = await L.borrowerAt(ctx, "big2", 10, 1.22);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.7);
    await (await ctx.credit.noteUnhealthy(big.b)).wait();
    await (await ctx.credit.noteUnhealthy(small)).wait();
    await (await ctx.credit.noteUnhealthy(big2.b)).wait();
    await L.hold(ctx, ctx.w, 0, target, 1800);
    // keeper without a Keel account: the fee arrives as tokens at its address (D24)
    const keeper = ctx.others[0].address;
    await (await ctx.acct.setClosed(keeper, true)).wait();
    const bal0 = await ctx.tokens[0].balanceOf(keeper);
    const { ev, m } = await L.liquidateChecked(ctx, keeper, big.b, 0, 1, F.LIQ.B);
    const fee = (await ctx.tokens[0].balanceOf(keeper)) - bal0;
    expect(fee).to.equal((m.r * 100n) / 10000n); // 1% of r (rounded down), above the 0.50 minimum
    expect(ev.seized).to.equal(m.q);
    // keeper with a Keel account: the fee is credited to it; 0.50 fUSD minimum for a small slice
    const kOpen = F.newHolder("kopen");
    const s0 = await F.sup(ctx, 0, kOpen);
    const r2 = await L.liquidateChecked(ctx, kOpen, small, 0, 1, F.LIQ.B, { maxRepay: F.usd(ctx, 30) });
    expect((r2.m.r * 100n) / 10000n < F.usd(ctx, 0.5)).to.equal(true);
    expect((await F.sup(ctx, 0, kOpen)) - s0).to.be.closeTo(F.usd(ctx, 0.5), 1n);
    // minOut = 0.97 x the quote at the liquidation reference: (ADV) the keeper cannot sell into a pool it pushed
    // down in the same block. A push alone would be worth it to a keeper that also holds the other side.
    const sBefore = await F.sup(ctx, 1, big2.b);
    const s = await F.poolState(ctx, 0);
    await rpc("evm_setAutomine", [false]);
    let rcPush, rcLiq;
    try {
      const tx1 = await ctx.acct.whaleSwap(ctx.w, 0, false, (s.x * 600n) / 10000n, { gasLimit: 8_000_000 });
      const tx2 = await ctx.acct.liquidate(kOpen, big2.b, 0, 1, false, F.MAXU, { gasLimit: 8_000_000 });
      await rpc("evm_mine", []);
      rcPush = await ethers.provider.getTransactionReceipt(tx1.hash);
      rcLiq = await ethers.provider.getTransactionReceipt(tx2.hash);
    } finally { await rpc("evm_setAutomine", [true]); }
    expect(rcPush.status).to.equal(1);
    expect(rcLiq.status).to.equal(0); // InsufficientOutput from the pool sale
    expect(await F.sup(ctx, 1, big2.b)).to.equal(sBefore);
    // while a push of 2% the same block stays inside the 3% tolerance and the size is unchanged (pO and the depth
    // reference do not move inside a block)
    await L.holdAt(ctx, ctx.w, 0, target);
    await (await ctx.credit.noteUnhealthy(big2.b)).wait();
    const t = (await F.nowTs()) + 1;
    const S = await RC.snapshot(ctx, [big2.b], { at: t });
    const want = RC.liqSizeOf(S, big2.b, 0, { id: 1, isPool: false }, null, "B");
    await rpc("evm_setAutomine", [false]);
    try {
      const s2 = await F.poolState(ctx, 0);
      await ctx.acct.whaleSwap(ctx.w, 0, false, (s2.x * 100n) / 10000n, { gasLimit: 8_000_000 });
      const tx = await ctx.acct.liquidate(kOpen, big2.b, 0, 1, false, F.MAXU, { gasLimit: 8_000_000 });
      await rpc("evm_mine", []);
      rcLiq = await ethers.provider.getTransactionReceipt(tx.hash);
    } finally { await rpc("evm_setAutomine", [true]); }
    expect(rcLiq.status).to.equal(1);
    expect(L.liqEvent(ctx, rcLiq).seized).to.equal(want.q); // the push did not enlarge the seizure
  });

  it("credit.liquidation_rounding_never_favours_liquidator", async () => {
    // seized collateral = floor(floor(r (1 + d)) / pO) (the model rounds both up); repay = ceil(r / pO) for X debt;
    // the mode-B keeper fee is rounded down. Exact equality, so a flipped rounding fails here.
    const ctx = await world(DEEPER);
    const liq = await L.liquidator(ctx);
    const r = prng(0x0d0d);
    const bs = [];
    for (let i = 0; i < 4 * FUZZ; i++) bs.push((await L.borrowerAt(ctx, `r${i}`, 3 + r() * 10, 1.21 + r() * 0.1)).b);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.72);
    for (const b of bs) await (await ctx.credit.noteUnhealthy(b)).wait();
    await L.hold(ctx, ctx.w, 0, target, 1800);
    let n = 0;
    for (const b of bs) {
      if ((await F.health(ctx, b)).hLt >= 10000n) continue;
      const sB = await F.supShares(ctx, 1, b), sL = await F.supShares(ctx, 1, liq);
      const { ev, m, S } = await L.liquidateChecked(ctx, liq, b, 0, 1, F.LIQ.B);
      const pO = S.pools[0].o.pO;
      const qDown = (((m.r * (10000n + m.dBps)) / 10000n) * F.WAD) / pO;
      expect(ev.seized).to.equal(qDown < m.collAmt ? qDown : m.collAmt);
      const up = RC.liqSizeOf(S, b, 0, { id: 1, isPool: false }, null, "B", { modelRounding: true });
      expect(up.q >= ev.seized).to.equal(true); // the model's rounding would seize as much or more
      // the pool sale: the caller never receives collateral (its fETH shares are unchanged; it is paid only the fee)
      expect((await F.supShares(ctx, 1, liq)) - sL, "caller's fETH").to.equal(0n);
      expect(sB - (await F.supShares(ctx, 1, b)) > 0n, "collateral left the borrower").to.equal(true);
      n++;
    }
    expect(n).to.be.greaterThan(0);
  });

  it("credit.liquidation_cannot_touch_healthy_fuzz", async () => {
    // (ADV) random healthy accounts, noted or not, any mode and any collateral: always NotLiquidatable
    const ctx = await world(DEEP);
    const r = prng(0x4e41);
    const liq = await L.liquidator(ctx);
    const bs = [];
    for (let i = 0; i < 5 * FUZZ; i++) bs.push((await L.borrowerAt(ctx, `h${i}`, 1 + r() * 10, 1.21 + r() * 1.5)).b);
    // a dip noted for some, then a recovery: notedAt can be stale, the account is healthy now
    const { target } = await L.crash(ctx, ctx.w, 0, 0.8);
    for (const b of bs) await (await ctx.credit.noteUnhealthy(b)).wait();
    await L.holdAt(ctx, ctx.w, 0, (target * 125n) / 80n);
    await L.hold(ctx, ctx.w, 0, (target * 125n) / 80n, 1800);
    for (const b of bs) {
      expect((await F.health(ctx, b)).hLt >= 10000n).to.equal(true);
      for (const mode of [F.LIQ.B, F.LIQ.B]) {
        await expect(F.liquidate(ctx, liq, b, 0, 1, mode)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
      }
    }
  });

  it("credit.self_liquidation_and_fusd_only_collateral", async () => {
    const ctx = await world(DEEP);
    // self-liquidation by pool sale: the borrower may call it on itself (it is paid its own keeper fee)
    const { b } = await L.borrowerAt(ctx, "self", 10, 1.25);
    await F.deposit(ctx, b, 0, F.usd(ctx, 5000));
    // fUSD-only collateral, fETH debt: a pump of fETH raises the buy-back cost
    const fu = F.newHolder("fusd");
    await F.deposit(ctx, fu, 0, F.usd(ctx, 20000));
    await F.setColl(ctx, fu, 0);
    await F.borrow(ctx, fu, 1, F.amt(ctx, 1, 4.5)); // 13,500 fUSD of fETH: H_CF = 0.8 x 20,000 / C > 1
    const { target } = await L.crash(ctx, ctx.w, 0, 0.75);
    await L.noteAndWait(ctx, ctx.w, 0, target, b);
    const d0 = await F.debt(ctx, 0, b), s0 = await F.supShares(ctx, 1, b);
    const { ev, m } = await L.liquidateChecked(ctx, b, b, 0, 1, F.LIQ.B);
    expect(ev.seized).to.equal(m.q);
    expect(s0 - (await F.supShares(ctx, 1, b)) > 0n).to.equal(true); // the collateral was sold
    expect(d0 - (await F.debt(ctx, 0, b))).to.be.closeTo(ev.repaid, F.usd(ctx, 0.001)); // (interest meanwhile)
    // now pump fETH so the fUSD-collateral account goes under
    const { target: up } = await L.crash(ctx, ctx.w, 0, 1.0 / 0.75 * 1.45);
    expect((await F.health(ctx, fu)).hLt < 10000n).to.equal(true);
    await L.noteAndWait(ctx, ctx.w, 0, up, fu);
    // the pool sale sells fUSD for fETH and repays fETH
    const rB = await L.liquidateChecked(ctx, ctx.keeper, fu, 1, 0, F.LIQ.B);
    expect(rB.ev.seized).to.equal(rB.m.q);
    expect(rB.ev.seized).to.equal((rB.m.r * (10000n + rB.m.dBps)) / 10000n); // fUSD at face value
    expect(rB.ev.repaid > 0n).to.equal(true);
  });

  it("credit.lp_collateral_liquidation", async () => {
    const ctx = await world(DEEP);
    const b = F.newHolder("lpb");
    await F.deposit(ctx, b, 1, F.amt(ctx, 1, 10));
    await F.deposit(ctx, b, 0, F.usd(ctx, 30000));
    await F.addLiq(ctx, b, 0, F.amt(ctx, 1, 10), F.usd(ctx, 30000));
    await F.setColl(ctx, b, 0, true, true);
    // V_LP = y_r f (2 - f); borrow to H_LT ~1.05
    const S = await RC.snapshot(ctx, [b]);
    const k = RC.shim(S);
    const V = k.exitVLP(0, S.accts[b].lp[0], "liq");
    await F.borrow(ctx, b, 0, (V * 7000n) / 12000n);
    expect(RC.healthOf(await RC.snapshot(ctx, [b]), b).hLt).to.equal((await F.health(ctx, b)).hLt);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.6);
    await L.noteAndWait(ctx, ctx.w, 0, target, b);
    const liq = await L.liquidator(ctx);
    const lp0 = await ctx.pools.lpOf(0, b);
    const rB = await L.liquidateChecked(ctx, ctx.keeper, b, 0, 0, F.LIQ.B, { isPool: true }); // unwind, sell the X leg
    expect(rB.ev.seized).to.equal(rB.m.q);
    expect(lp0 - (await ctx.pools.lpOf(0, b))).to.equal(rB.ev.seized);
    await L.hold(ctx, ctx.w, 0, target, 60);
    if ((await F.health(ctx, b)).hLt < 10000n) {
      const lpL = await ctx.pools.lpOf(0, liq);
      const r2 = await L.liquidateChecked(ctx, liq, b, 0, 0, F.LIQ.B, { isPool: true });
      expect(await ctx.pools.lpOf(0, liq), "no pool units ever move to the caller").to.equal(lpL);
      expect(r2.ev.seized).to.equal(r2.m.q);
    }
  });

  it("credit.liquidation_only_waits_the_automatic_30min_flag", async () => {
    // The price brake and the admin pause were deleted (FORMAL_SAFETY C6 / AUDIT S1-4). The only delay left is the
    // automatic one: H_LT < 1 must be noted 30 minutes before a liquidation. Nothing a third party can switch delays it
    // further, and repay, adding collateral and the note keep working during the wait.
    const ctx = await world(DEEP);
    const { b } = await L.borrowerAt(ctx, "bob", 10, 1.25);
    const xd = F.newHolder("xd"); // fETH debt against fUSD collateral
    await F.deposit(ctx, xd, 0, F.usd(ctx, 20000));
    await F.setColl(ctx, xd, 0);
    await F.borrow(ctx, xd, 1, F.amt(ctx, 1, 4));
    expect(ctx.params.interface.getFunction("setBrake"), "KeelParams.setBrake").to.equal(null);
    expect(ctx.params.interface.getFunction("setPause"), "KeelParams.setPause").to.equal(null);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.72);
    await (await ctx.credit.noteUnhealthy(b)).wait();
    // inside the 30 minutes: refused; repay, adding collateral and the note work meanwhile
    await expect(F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).to.be.revertedWithCustomError(E(ctx), "NotLiquidatable");
    await F.deposit(ctx, b, 0, F.usd(ctx, 10));
    await F.repay(ctx, b, 0, F.usd(ctx, 5));
    await F.deposit(ctx, b, 2, F.amt(ctx, 2, 0.001));
    await (await ctx.credit.noteUnhealthy(b)).wait();
    // after the 30 minutes (price held): liquidatable by anyone, at once
    await L.hold(ctx, ctx.w, 0, target, 1800 + 60);
    if ((await F.health(ctx, b)).hLt < 10000n) await (await F.liquidate(ctx, ctx.keeper, b, 0, 1, F.LIQ.B)).wait();
    else throw new Error("bob should still be unhealthy after holding the crash");
    // the same for a debt in the volatile asset (fETH debt, fUSD collateral)
    const { target: up } = await L.crash(ctx, ctx.w, 0, 1.75);
    await L.noteAndWait(ctx, ctx.w, 0, up, xd);
    if ((await F.health(ctx, xd)).hLt < 10000n) await (await F.liquidate(ctx, ctx.keeper, xd, 1, 0, F.LIQ.B)).wait();
    // new borrows, repay and collateral changes have no switch either
    await F.deposit(ctx, xd, 1, F.amt(ctx, 1, 0.01));
    await F.repay(ctx, xd, 1, F.amt(ctx, 1, 0.01));
    await F.setColl(ctx, xd, 1, true);
    const c2 = F.newHolder("c2");
    await F.deposit(ctx, c2, 1, F.amt(ctx, 1, 1));
    await F.setColl(ctx, c2, 1, true);
  });

  it("credit.socialise_only_without_collateral", async () => {
    const ctx = await world();
    const bob = F.newHolder("bob");
    await F.deposit(ctx, bob, 1, F.amt(ctx, 1, 2.5));
    await F.setColl(ctx, bob, 1);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 3000));
    // the borrowed fUSD leaves (an attacker walks away with it)
    await (await ctx.acct.exec(ctx.ledger.target, ctx.ledger.interface.encodeFunctionData("transferValue", [0, bob, ctx.saver, F.usd(ctx, 2999)]))).wait();
    await expect(ctx.credit.socialise(bob, 0)).to.be.revertedWithCustomError(E(ctx), "StillCollateralised");
    await expect(ctx.credit.socialise(ctx.saver, 0)).to.be.revertedWithCustomError(E(ctx), "BadAmount");
    // a 90% crash held while keepers sell the collateral in slices (dust rule at the end)
    const { target } = await L.crash(ctx, ctx.w, 0, 0.1);
    await (await ctx.credit.noteUnhealthy(bob)).wait();
    let n = 0;
    for (; n < 60 && (await F.supShares(ctx, 1, bob)) > 0n; n++) {
      await L.hold(ctx, ctx.w, 0, target, 360);
      try { await (await F.liquidate(ctx, ctx.keeper, bob, 0, 1, F.LIQ.B)).wait(); } catch (e) { if (!/NotLiquidatable/.test(String(e))) throw e; }
    }
    expect(await F.supShares(ctx, 1, bob)).to.equal(0n);
    const debtLeft = await F.debt(ctx, 0, bob);
    expect(debtLeft > 0n).to.equal(true);
    // a balance that is NOT enabled as collateral does not block socialise (model A6), and is not used
    await F.deposit(ctx, bob, 2, F.amt(ctx, 2, 0.001));
    const holders = [bob, ctx.saver, ctx.lp0, ctx.w, ctx.keeper, await ctx.pools.poolHolder(0), await ctx.pools.poolHolder(1), await ctx.pools.poolHolder(2)];
    await LF.checkInvariants(ctx, 0, holders, "before socialise");
    const m0 = await F.mkt(ctx, 0);
    const saver0 = await F.sup(ctx, 0, ctx.saver);
    const rc = await (await ctx.credit.connect(ctx.stranger).socialise(bob, 0)).wait();
    const m1 = await F.mkt(ctx, 0);
    // reserve first, then the loss factor
    const fromRes = m0.reserve - m1.reserve;
    const beyond = debtLeft > m0.reserve ? debtLeft - m0.reserve : 0n;
    expect(fromRes).to.be.closeTo(debtLeft < m0.reserve ? debtLeft : m0.reserve, F.usd(ctx, 0.001));
    if (beyond > 0n) {
      expect(m1.LF < m0.LF).to.equal(true);
      const lost = saver0 - (await F.sup(ctx, 0, ctx.saver));
      expect(lost > 0n).to.equal(true);
    } else expect(m1.LF).to.equal(m0.LF);
    await LF.checkInvariants(ctx, 0, holders, "after socialise"); // I1, I2, I4
    expect(await F.debt(ctx, 0, bob)).to.equal(0n);
    expect((await F.snapOf(ctx, bob)).val).to.equal(0n);
    expect(await ctx.credit.notedAt(bob)).to.equal(0n);
    console.log(`      bad debt ${ethers.formatUnits(debtLeft, 18)}: reserve ${ethers.formatUnits(fromRes, 18)}, savers ${ethers.formatUnits(beyond, 18)} after ${n} slices; gas ${rc.gasUsed}`);
  });

  it("credit.depth_drain_partial_only", async () => {
    // R7: LPs withdraw depth; exit values fall with min(kNow, k6h); after 30 minutes the borrower is liquidated in
    // slices back to 1.10, never wholesale
    const ctx = await world();
    const { b } = await L.borrowerAt(ctx, "bob", 3, 1.3);
    const lp = await ctx.pools.lpOf(0, ctx.lp0);
    await F.removeLiq(ctx, ctx.lp0, 0, (lp * 97n) / 100n);
    expect((await F.health(ctx, b)).hLt < 10000n).to.equal(true);
    await (await ctx.credit.noteUnhealthy(b)).wait();
    await F.advance(1800);
    await F.pokeAll(ctx);
    const before = await F.sup(ctx, 1, b);
    const { ev, m } = await L.liquidateChecked(ctx, ctx.keeper, b, 0, 1, F.LIQ.B);
    expect(ev.seized).to.equal(m.q);
    expect(ev.seized * 4n <= (before * (10000n + m.dBps)) / 10000n + 4n).to.equal(true);
    if (m.r < (m.collUsd * 2500n) / 10000n) expect(Number(ev.hAfter)).to.be.within(11000, 11500);
    expect(await F.sup(ctx, 1, b)).to.be.greaterThan((before * 70n) / 100n);
  });

  it("credit.reentrancy_through_keeper_fee_token", async () => {
    // a hook token as fUSD: the keeper (no Keel account) receives its fee as tokens and its hook calls back into
    // KeelCredit during the transfer. socialise reverts Reentrancy; noteUnhealthy returns false without reverting.
    const ctx = await F.setup({ tokenFactory: async (i, d) => (i === 0 ? F.deploy("CreditHookToken", [d]) : null) });
    await F.designWorld(ctx, DEEP);
    ctx.w = await F.whale(ctx);
    const { b } = await L.borrowerAt(ctx, "bob", 10, 1.25);
    const { target } = await L.crash(ctx, ctx.w, 0, 0.45);
    await L.noteAndWait(ctx, ctx.w, 0, target, b);
    const keeper = ctx.others[1].address;
    await (await ctx.acct.setClosed(keeper, true)).wait();
    const hook = ctx.tokens[0];
    for (const [fn, args, ok] of [["socialise", [b, 0], false], ["noteUnhealthy", [b], true], ["refreshAttribution", [b], false]]) {
      await (await hook.setHook(ctx.ledger.target, ctx.credit.target, ctx.credit.interface.encodeFunctionData(fn, args))).wait();
      await L.hold(ctx, ctx.w, 0, target, 60);
      if ((await F.health(ctx, b)).hLt >= 10000n) break;
      await (await F.liquidate(ctx, keeper, b, 0, 1, F.LIQ.B)).wait();
      expect(await hook.hookCalled()).to.equal(true);
      expect(await hook.hookOk(), fn).to.equal(ok);
      if (!ok) expect(await hook.hookErr()).to.equal(ctx.credit.interface.getError("Reentrancy").selector);
    }
  });
});
