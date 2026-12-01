"use strict";
// P12 against the REAL KeelParams (P11) for default limits, the P00 kit's deploySystem, and the gas report
// (ARCHITECTURE 10: E send 150k per transaction, of which the policy is one part).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const { H, D, Dest, Auth, Kind, addr, deployPolicy, plainLimits } = require("./fixture");

describe("policy: integration and gas", function () {
  it("policy.integration_real_keelparams_defaults", async () => {
    for (const decimals of [6, 18]) {
      const ctx = await deployPolicy({ realParams: true, decimals });
      const P = ctx.policy, U = ctx.U;
      expect(await ctx.params.fusdUnit()).to.equal(U);
      expect(await P.unit()).to.equal(U);
      const def = plainLimits(await ctx.params.defaultLimits());
      expect(def).to.deep.equal(ctx.limits(100, 500, 500, 0, 25_000)); // P13 A3b: borrow limit 0 by default
      const V = addr("v");
      expect(plainLimits(await P.limitsOf(V))).to.deep.equal(def);
      // the launch defaults drive the buckets: eNew 100, qStranger 1,000 then hold, eLoss 10, eBorrow 0 (the field is the borrow limit)
      await ctx.acc("recordOutflow", V, addr("s"), 100n * U, Dest.NEW, Auth.E, false);
      await expect(ctx.accTx("recordOutflow", V, addr("s"), 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
      await ctx.acc("recordSwap", V, 500n * U, 10n * U, Auth.E);
      await expect(ctx.accTx("recordSwap", V, 0n, 1n, Auth.E)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(4);
      // (the wallet-key debt stock is unused since F7 and is now capped by the borrow limit, 0 by default)
      await expect(ctx.accTx("adjustEDebt", V, 1n, 0n)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(5);
      await (await ctx.at(ctx.ledger, "mint", 0, V, 10n ** 40n)).wait();
      expect((await ctx.send(V, addr("n"), 0, 1_000n * U, 1_000n * U, Dest.NEW, Auth.EQ)).heldId).to.equal(0n);
      expect((await ctx.send(V, addr("n"), 0, 1n, 1n, Dest.NEW, Auth.EQ)).heldId).to.not.equal(0n);
      // the policy's hard maxima equal the bounds KeelParams enforces on defaults (A9 / row 20), except the borrow
      // limit: an owner may raise it to 1,000,000 (held 48 h) while no default may be above 0 (P13 A3b)
      const r = await ctx.acc("setLimits", V, ctx.limits(500, 2_500, 5_000, 1_000_000, 250_000), true);
      expect(ctx.held(r).kind).to.equal(Kind.RAISE_LIMITS);
      await expect(ctx.accTx("setLimits", V, { ...ctx.limits(500, 2_500, 5_000, 1_000_000, 250_000), eNewPerDayUsd: 500n * U + 1n }, true)).to.be.revertedWithCustomError(P, "BadLimits");
      await expect(ctx.accTx("setLimits", V, { ...ctx.limits(500, 2_500, 5_000, 1_000_000, 250_000), eBorrowMaxUsd: 1_000_000n * U + 1n }, true)).to.be.revertedWithCustomError(P, "BadLimits");
      // the defaults are snapshotted at first touch
      expect(plainLimits(await P.limitsOf(V))).to.deep.equal(def);
    }
  });

  it("policy.integration_kit_tolerates_policy", async () => {
    // The P00 kit cannot deploy KeelParams yet (constructor input fusdDecimals), so it must report KeelPolicy as
    // skipped with a reason rather than deploy it against a missing KeelParams (whose fusdUnit() call would revert).
    const sys = await kit.deploySystem();
    if (sys.contracts.KeelPolicy) {
      const P = sys.contracts.KeelPolicy;
      expect(await P.params()).to.equal(sys.contracts.KeelParams.target);
      expect(await P.accounts()).to.equal(sys.accountsAddress); // wired by the kit (placeholder until KeelAccounts exists)
      await expect(P.useECancel(addr("x"))).to.be.revertedWithCustomError(P, "Unauthorized");
    } else {
      expect(sys.skipped.KeelPolicy).to.be.a("string");
      console.log(`      kit: KeelPolicy skipped (${sys.skipped.KeelPolicy}); KeelParams: ${sys.skipped.KeelParams ?? "deployed"}`);
    }
  });

  it("policy.gas_report", async () => {
    const ctx = await deployPolicy({ realParams: true });
    const P = ctx.policy, U = ctx.U;
    const measure = async (fn, ...args) => {
      await ctx._next();
      const r = await (await ctx.driver.measure(ctx.enc(fn, args), { gasLimit: 6_000_000 })).wait();
      return Number(ctx.events(r, "PolicyGas", ctx.driver)[0].args.gasUsed);
    };
    const rows = [];
    const V = addr("v"), to = addr("to");
    rows.push(["E send NEW, first ever (defaults snapshot + 2 empty rings)", await measure("recordOutflow", V, to, 1n * U, Dest.NEW, Auth.E, false)]);
    rows.push(["E send NEW, same hour", await measure("recordOutflow", V, to, 1n * U, Dest.NEW, Auth.E, false)]);
    const V2 = addr("v2"); // limits pinned at open (KeelAccounts.open calls setLimits(account, limitsOf(account), false))
    await ctx.acc("setLimits", V2, await P.limitsOf(V2), false);
    rows.push(["E send NEW, first ever, limits pinned at open (2 empty rings)", await measure("recordOutflow", V2, to, 1n * U, Dest.NEW, Auth.E, false)]);
    ctx.t += H;
    rows.push(["E send NEW, next hour", await measure("recordOutflow", V, to, 1n * U, Dest.NEW, Auth.E, false)]);
    // steady state: every lane of both rings has been written once (26 hours, 2 days)
    const samples = [];
    for (let i = 0; i < 60; i++) {
      ctx.t += 3 * H + 7;
      samples.push(await measure("recordOutflow", V, to, 1n, Dest.NEW, Auth.E, false));
    }
    samples.sort((a, b) => a - b);
    const median = samples[samples.length >> 1];
    rows.push(["E send NEW, steady state (median of 60 over 7.5 days)", median]);
    const p = addr("p");
    await ctx.activePayee(V, p);
    for (let i = 0; i < 30; i++) { ctx.t += 3 * H; await ctx.acc("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, Auth.E, false); }
    ctx.t += 3 * H;
    rows.push(["E send SAVED_PAYEE, steady state", await measure("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, Auth.E, false)]);
    for (let i = 0; i < 30; i++) { ctx.t += 3 * H; await ctx.acc("recordSwap", V, 1n, 1n, Auth.E); }
    ctx.t += 3 * H;
    rows.push(["E swap (notional + loss), steady state", await measure("recordSwap", V, 1n, 1n, Auth.E)]);
    for (let i = 0; i < 30; i++) { ctx.t += 3 * H; await ctx.acc("recordOutflow", V, to, 1n, Dest.NEW, Auth.EQ, true); }
    ctx.t += 3 * H;
    rows.push(["EQ send NEW instant, steady state", await measure("recordOutflow", V, to, 1n, Dest.NEW, Auth.EQ, true)]);
    // held: the whole driver send (recordOutflow + escrow move in the ledger mock + queue + setEscrow), as a tx
    await (await ctx.at(ctx.ledger, "mint", 0, V, 10n ** 40n)).wait();
    await ctx.send(V, to, 0, 1_000n * U, 1_000n * U, Dest.NEW, Auth.EQ);
    const held = await ctx.send(V, to, 0, 5n * U, 5n * U, Dest.NEW, Auth.EQ);
    rows.push(["EQ held send, whole driver tx (incl. 21k base, ledger mock)", Number(held.receipt.gasUsed)]);
    rows.push(["queuePayee (EQ savePayee part)", await measure("queuePayee", V, addr("q"), ethers.id("l"))]);
    for (const [k, v] of rows) console.log(`      ${k.padEnd(64)} ${String(v).padStart(7)} gas`);
    // A10: E send 150k per tx; the policy's steady-state part must leave the ledger and accounts room
    expect(median).to.be.lt(60_000);
    expect(rows[0][1]).to.be.lt(200_000);
  });
});
