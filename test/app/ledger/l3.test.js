"use strict";
// P10 KeelLedger L3: borrow in place, repay, socialise (reserve first, then the loss factor), auto-repay on flush.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc, increaseTime } = require("../helpers/time");
const { makeRng } = require("../lib/prng");
const F = require("./fixture");

const { RAY, RAY2, SEED, MAX, as, deposit, shares, value, debtShares, mkt, ceilDiv } = F;
const U = 10n ** 6n;

describe("ledger/KeelLedger L3", function () {
  let ctx, snap, alice, bob, carol;
  before(async () => {
    ctx = await F.setup();
    [alice, bob, carol] = [F.newHolder(), F.newHolder(), F.newHolder()];
  });
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("ledger.borrow_in_place_cash_unchanged", async () => {
    await deposit(ctx, alice, 0, 10_000n * U);
    await increaseTime(3600);
    const m0 = await mkt(ctx, 0);
    const bal0 = await ctx.tokens[0].balanceOf(ctx.ledger.target);
    await as(ctx, "credit", "borrow", [0, bob, 1_234n * U + 7n]);
    const m1 = await mkt(ctx, 0);
    // no token moved, cash unchanged; debt and supply rose (debt rounded up, supply down)
    expect(m1.cash).to.equal(m0.cash);
    expect(await ctx.tokens[0].balanceOf(ctx.ledger.target)).to.equal(bal0);
    expect(m1.D - m0.D).to.equal(ceilDiv((1_234n * U + 7n) * RAY, m1.B));
    expect(m1.S - m0.S).to.equal(((1_234n * U + 7n) * RAY2) / (m1.I * m1.LF));
    const [dsh, owed] = await ctx.ledger.debtOf(0, bob);
    expect(owed).to.be.at.least(1_234n * U + 7n);
    expect(await value(ctx, 0, bob)).to.be.at.most(1_234n * U + 7n);
    expect(await ctx.ledger.debtMask(bob)).to.equal(1);
    expect(dsh).to.equal(m1.D);
    // utilisation is now positive; the borrower's money sits in the same balance
    const [, rb, u] = await ctx.ledger.rates(0);
    expect(u > 0n && rb > 0n).to.equal(true);
    // only KeelCredit borrows; zero refused
    await expect(as(ctx, "accounts", "borrow", [0, bob, 1n])).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    await expect(as(ctx, "credit", "borrow", [0, bob, 0n])).to.be.revertedWithCustomError(ctx.ledger, "BadAmount");
    await F.checkInvariants(ctx, 0, [alice, bob]);
  });

  it("ledger.repay_full_charges_rounded_up_debt", async () => {
    await deposit(ctx, alice, 0, 10_000n * U);
    await as(ctx, "credit", "borrow", [0, bob, 3_000n * U]);
    await as(ctx, "accounts", "withdrawTo", [0, bob, bob, 3_000n * U]);
    await increaseTime(97 * 86_400 + 11);
    await deposit(ctx, bob, 0, 3_500n * U);
    const m = await mkt(ctx, 0);
    const [dsh, owed] = await ctx.ledger.debtOf(0, bob);
    expect(owed).to.equal(ceilDiv(dsh * m.B, RAY));
    expect(owed * RAY > dsh * m.B, "pick a time where the debt is not a whole number").to.equal(true);
    const s0 = await shares(ctx, 0, bob);
    // a repay of "more than the debt" (or max) charges exactly the rounded-up debt, one block later
    await rpc("evm_setAutomine", [false]);
    const tx = await as(ctx, "accounts", "repay", [0, bob, bob, MAX]);
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Repaid");
    const m2 = await mkt(ctx, 0);
    const owedThen = ceilDiv(dsh * m2.B, RAY);
    expect(ev.args.amount).to.equal(owedThen);
    expect(s0 - (await shares(ctx, 0, bob))).to.equal(ceilDiv(owedThen * RAY2, m2.I * m2.LF));
    expect(await debtShares(ctx, 0, bob)).to.equal(0n);
    expect(await ctx.ledger.debtMask(bob)).to.equal(0);
    // nothing left to repay; a repay below one debt share is refused (it would burn supply for nothing)
    await expect(as(ctx, "accounts", "repay", [0, bob, bob, 1n])).to.be.revertedWithCustomError(ctx.ledger, "BadAmount");
    await as(ctx, "credit", "borrow", [0, carol, 100n * U]);
    await increaseTime(400 * 86_400);
    await ctx.ledger.sweepToReserve(0);
    if ((await mkt(ctx, 0)).B > RAY) await expect(as(ctx, "accounts", "repay", [0, carol, carol, 1n])).to.be.revertedWithCustomError(ctx.ledger, "BadAmount");
    // a payer without enough supply is refused; a payer with enough may repay another's debt (KeelCredit mode A)
    await expect(as(ctx, "credit", "repay", [0, F.newHolder(), carol, MAX])).to.be.revertedWithCustomError(ctx.ledger, "InsufficientBalance");
    await expect(as(ctx, "credit", "repay", [0, alice, carol, MAX])).to.not.be.reverted;
    expect(await debtShares(ctx, 0, carol)).to.equal(0n);
    await F.checkInvariants(ctx, 0, [alice, bob, carol]);
  });

  /** alice supplies, bob borrows and takes the cash out, then bob's collateral is gone: his debt is bad. */
  async function badDebt(a, borrow, supply) {
    await deposit(ctx, alice, a, supply);
    await as(ctx, "credit", "borrow", [a, bob, borrow]);
    await as(ctx, "accounts", "withdrawTo", [a, bob, bob, borrow]);
  }

  it("ledger.socialise_reserve_first_then_lossfactor", async () => {
    // reserve 300 (a swept donation), bad debt 200: the reserve pays, LF is untouched
    await badDebt(0, 200n * U, 10_000n * U);
    await ctx.tokens[0].mint(ctx.ledger.target, 300n * U);
    await ctx.ledger.sweepToReserve(0);
    let m0 = await mkt(ctx, 0);
    const vA0 = await value(ctx, 0, alice);
    let [, owed] = await ctx.ledger.debtOf(0, bob);
    await expect(as(ctx, "credit", "socialise", [0, bob])).to.emit(ctx.ledger, "LossSocialised");
    let m1 = await mkt(ctx, 0);
    expect(m1.LF).to.equal(RAY);
    expect(m0.reserve - m1.reserve >= owed).to.equal(true); // the debt, rounded up, as of the tx's block
    expect(await value(ctx, 0, alice) >= vA0).to.equal(true);
    expect(await debtShares(ctx, 0, bob)).to.equal(0n);
    expect(await ctx.ledger.debtMask(bob)).to.equal(0);
    expect(await ctx.mods.pools.onLossCalls()).to.equal(0n); // nothing socialised beyond the reserve
    await F.checkInvariants(ctx, 0, [alice, bob]);

    // second loss of 1,000 against a reserve of ~100: the reserve goes to 0, the rest lowers LF pro rata
    await as(ctx, "credit", "borrow", [0, carol, 1_000n * U]);
    await as(ctx, "accounts", "withdrawTo", [0, carol, carol, 1_000n * U]);
    m0 = await mkt(ctx, 0);
    const resBefore = m0.reserve;
    const vA = await value(ctx, 0, alice);
    const tx = await as(ctx, "credit", "socialise", [0, carol]);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "LossSocialised");
    m1 = await mkt(ctx, 0);
    expect(ev.args.fromReserve >= resBefore, "the whole reserve (as of the tx) pays first").to.equal(true);
    expect(m1.reserve).to.equal(0n);
    expect(ev.args.socialised > 0n).to.equal(true);
    expect(ev.args.newLossFactor).to.equal(m1.LF);
    expect(m1.LF < RAY).to.equal(true);
    expect(m1.I >= m0.I).to.equal(true); // the supply index never falls
    // every supplier loses the same fraction (alice and the DEAD seed alike), about socialised / claims
    const lossA = vA - (await value(ctx, 0, alice));
    const claims = (m0.S * m0.I * m0.LF) / RAY2;
    expect(lossA * claims / vA).to.be.closeTo(ev.args.socialised, 2n);
    expect(await ctx.mods.pools.onLossCalls()).to.equal(1n);
    expect(await ctx.mods.pools.lastLossAsset()).to.equal(0n);
    await F.checkInvariants(ctx, 0, [alice, bob, carol]);
    // a borrower with no debt: nothing to socialise, nothing changes
    await expect(as(ctx, "credit", "socialise", [0, carol])).to.not.emit(ctx.ledger, "LossSocialised");
    expect((await mkt(ctx, 0)).LF).to.equal(m1.LF);
  });

  it("ledger.I1_holds_after_loss", async () => {
    // random bad debts of random sizes on markets of 6, 8, 18 decimals, including losses larger than all claims
    const rng = makeRng(0x1055);
    const units = [10n ** 6n, 10n ** 8n, 10n ** 18n];
    const holders = [alice, bob, carol];
    for (let i = 0; i < 24; i++) {
      const a = rng.int(0, 2);
      const sup = rng.below(100_000n * units[a]) + 1n;
      await deposit(ctx, alice, a, sup);
      const b = F.newHolder();
      holders.push(b);
      const cash = (await mkt(ctx, a)).cash;
      const x = rng.below(cash) + 1n;
      await as(ctx, "credit", "borrow", [a, b, x]);
      await as(ctx, "accounts", "withdrawTo", [a, b, b, x]);
      if (rng.int(0, 2) === 0) { await ctx.tokens[a].mint(ctx.ledger.target, rng.below(1000n * units[a])); await ctx.ledger.sweepToReserve(a); }
      await increaseTime(rng.int(1, 30 * 86400));
      const before = await mkt(ctx, a);
      await as(ctx, "credit", "socialise", [a, b]);
      const after = await F.checkInvariants(ctx, a, holders, `loss ${i}`);
      expect(after.I >= before.I && after.LF <= before.LF && after.LF > 0n).to.equal(true);
      // the market keeps working after the loss: deposits, withdrawals, sends
      await deposit(ctx, carol, a, 1000n);
      const vc = await value(ctx, a, carol);
      if (vc > 0n && (await mkt(ctx, a)).cash >= vc) await as(ctx, "accounts", "withdrawTo", [a, carol, carol, vc]);
      await F.checkInvariants(ctx, a, holders, `after loss ${i}`);
    }
  });

  it("ledger.lossfactor_only_falls_with_event", async () => {
    // (ADV) drive every other mutator from every module (and strangers), with time passing: LF never moves
    await badDebt(0, 500n * U, 5_000n * U);
    await deposit(ctx, carol, 0, 50n * U);
    const LF0 = (await mkt(ctx, 0)).LF;
    const attempts = [
      ["accounts", "transferValue", [0, alice, carol, 7n]], ["policy", "moveShares", [0, alice, carol, 7n]],
      ["pools", "toReserve", [0, alice, 7n]], ["accounts", "withdrawTo", [0, alice, alice, 7n]],
      ["desk", "withdrawSharesTo", [0, alice, alice, 7n]], ["accounts", "movePosition", [carol, F.newHolder()]], ["credit", "borrow", [0, carol, 7n]],
      ["accounts", "repay", [0, alice, bob, U]], ["credit", "setCollateralBit", [bob, 0, false]],
    ];
    for (const [mod, fn, args] of attempts) {
      const tx = await as(ctx, mod, fn, args);
      const rc = await tx.wait();
      expect(rc.logs.some((l) => { try { return ctx.ledger.interface.parseLog(l)?.name === "LossSocialised"; } catch { return false; } })).to.equal(false);
      expect((await mkt(ctx, 0)).LF, fn).to.equal(LF0);
      await increaseTime(86_400);
    }
    await ctx.ledger.flush(carol, 0).catch(() => {});
    await ctx.ledger.sweepToReserve(0);
    expect((await mkt(ctx, 0)).LF).to.equal(LF0);
    // socialise is KeelCredit's alone; from anyone else it is refused and LF stays
    for (const mod of ["accounts", "policy", "pools", "desk"]) await expect(as(ctx, mod, "socialise", [0, bob])).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    await expect(ctx.ledger.connect(ctx.stranger).socialise(0, bob)).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    expect((await mkt(ctx, 0)).LF).to.equal(LF0);
    // and when it does fall, the same tx emits LossSocialised with the new value
    const tx = await as(ctx, "credit", "socialise", [0, bob]);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "LossSocialised");
    const LF1 = (await mkt(ctx, 0)).LF;
    expect(LF1 < LF0).to.equal(true);
    expect(ev.args.newLossFactor).to.equal(LF1);
  });

  it("ledger.auto_repay_on_flush", async () => {
    await deposit(ctx, alice, 0, 10_000n * U);
    await as(ctx, "credit", "borrow", [0, bob, 500n * U]);
    await as(ctx, "accounts", "withdrawTo", [0, bob, bob, 500n * U]);
    await increaseTime(30 * 86_400);
    // auto-repay off: a deposit is just a deposit
    await expect(deposit(ctx, bob, 0, 100n * U)).to.emit(ctx.ledger, "Deposited").withArgs(bob, 0, 100n * U, 0n);
    const d0 = await debtShares(ctx, 0, bob);
    expect(d0 > 0n).to.equal(true);
    // on: the credit repays first; a partial repay never leaves fUSD debt below 50 fUSD
    await ctx.mods.policy.setAutoRepay(bob, true);
    let rc = await (await deposit(ctx, bob, 0, 300n * U)).wait();
    let ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Deposited");
    expect(ev.args.amount).to.equal(300n * U);
    expect(ev.args.repaid).to.equal(300n * U); // bob also held 100 from before, so the full 300 can repay
    let [, owed] = await ctx.ledger.debtOf(0, bob);
    expect(owed > 50n * U).to.equal(true);
    rc = await (await deposit(ctx, bob, 0, 190n * U)).wait();
    ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Deposited");
    [, owed] = await ctx.ledger.debtOf(0, bob);
    expect(owed >= 50n * U, `debt left ${owed}`).to.equal(true);
    expect(owed <= 50n * U + 1n).to.equal(true);
    expect(ev.args.repaid < 190n * U).to.equal(true);
    // a deposit that covers the whole debt repays it in full (the rounded-up debt) and clears the debt bit
    rc = await (await deposit(ctx, bob, 0, 1_000n * U)).wait();
    ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Deposited");
    expect(ev.args.repaid >= 50n * U).to.equal(true);
    expect(await debtShares(ctx, 0, bob)).to.equal(0n);
    expect(await ctx.ledger.debtMask(bob)).to.equal(0);
    expect(rc.logs.some((l) => { try { return ctx.ledger.interface.parseLog(l)?.name === "Repaid"; } catch { return false; } })).to.equal(true);
    // a non-fUSD market (no price in the ledger): only a deposit that covers the whole debt auto-repays
    const E8 = 10n ** 8n;
    await deposit(ctx, alice, 1, 100n * E8);
    await as(ctx, "credit", "borrow", [1, carol, 10n * E8]);
    await as(ctx, "accounts", "withdrawTo", [1, carol, carol, 10n * E8]);
    await ctx.mods.policy.setAutoRepay(carol, true);
    await expect(deposit(ctx, carol, 1, 5n * E8)).to.emit(ctx.ledger, "Deposited").withArgs(carol, 1, 5n * E8, 0n);
    await expect(deposit(ctx, carol, 1, 6n * E8)).to.emit(ctx.ledger, "Deposited").withArgs(carol, 1, 6n * E8, 0n);
    rc = await (await deposit(ctx, carol, 1, 11n * E8)).wait(); // this deposit alone covers the debt
    expect(await debtShares(ctx, 1, carol)).to.equal(0n);
    expect(await value(ctx, 1, carol) >= 11n * E8).to.equal(true); // the earlier 11 stayed as supply
    // and an auto-repay never makes a deposit fail (flush is an exit path, I10)
    await F.checkInvariants(ctx, 0, [alice, bob, carol]);
    await F.checkInvariants(ctx, 1, [alice, bob, carol]);
    void ethers; void SEED;
  });
});
