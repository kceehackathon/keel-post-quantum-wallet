"use strict";
// P10 gas report (A10). The ledger calls go through a LedgerModuleMock forwarder (adds ~3-5k over a direct module
// call); budgets in A10 are for whole user transactions, of which the ledger is one part.
const { expect } = require("chai");
const { rpc, increaseTime } = require("../helpers/time");
const F = require("./fixture");

const { as, deposit } = F;
const U = 10n ** 6n;

describe("ledger/gas", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("ledger.gas_report", async () => {
    const ctx = await F.setup({ decimals: [6] });
    const [alice, bob, carol] = [F.newHolder(), F.newHolder(), F.newHolder()];
    const gas = async (p) => (await (await p).wait()).gasUsed;
    const rows = [];
    // an active market: some debt outstanding, so every touch accrues
    await deposit(ctx, carol, 0, 100_000n * U);
    await as(ctx, "credit", "borrow", [0, carol, 10_000n * U]);
    await increaseTime(600);

    rows.push(["flush (first deposit: box deployed in the same tx)", await gas(deposit(ctx, alice, 0, 1_000n * U))]);
    await increaseTime(600);
    rows.push(["flush (box exists, holder exists)", await gas(deposit(ctx, alice, 0, 500n * U))]);
    await ctx.factory.deploy(bob);
    await increaseTime(600);
    rows.push(["flush (box pre-deployed, new holder)", await gas(deposit(ctx, bob, 0, 500n * U))]);
    await increaseTime(600);
    rows.push(["transferValue (to an existing holder)", await gas(as(ctx, "accounts", "transferValue", [0, alice, bob, 100n * U]))]);
    await increaseTime(600);
    rows.push(["transferValue (to a new holder)", await gas(as(ctx, "accounts", "transferValue", [0, alice, F.newHolder(), 100n * U]))]);
    {
      // two sends in one block: the second finds the market already accrued
      await increaseTime(600);
      await rpc("evm_setAutomine", [false]);
      const t1 = await as(ctx, "accounts", "transferValue", [0, alice, bob, 1n * U]);
      const t2 = await as(ctx, "accounts", "transferValue", [0, alice, bob, 1n * U]);
      await rpc("evm_mine", []);
      await rpc("evm_setAutomine", [true]);
      const [r1, r2] = [await t1.wait(), await t2.wait()];
      expect(r1.blockNumber).to.equal(r2.blockNumber);
      rows.push(["transferValue (second in the block: no accrual)", r2.gasUsed]);
    }
    // the forwarder's own cost (base tx + exec + a trivial ledger view), to read the ledger's share off the rows
    rows.push(["(baseline: forwarder exec of a ledger view)", await gas(ctx.mods.accounts.exec(ctx.ledger.target, F.enc(ctx, "marketCount", [])))]);
    await increaseTime(600);
    rows.push(["moveShares (escrow / claim desk move)", await gas(as(ctx, "desk", "moveShares", [0, alice, bob, 10n * U]))]);
    await increaseTime(600);
    rows.push(["withdrawTo (token out to an address that holds the token)", await gas(as(ctx, "accounts", "withdrawTo", [0, alice, carol, 100n * U]))]);
    await increaseTime(600);
    rows.push(["withdrawTo (token out to a fresh address)", await gas(as(ctx, "accounts", "withdrawTo", [0, alice, F.newHolder(), 100n * U]))]);
    await increaseTime(600);
    rows.push(["withdrawSharesTo", await gas(as(ctx, "desk", "withdrawSharesTo", [0, alice, F.newHolder(), 10n * U]))]);
    await increaseTime(600);
    rows.push(["borrow (KeelCredit)", await gas(as(ctx, "credit", "borrow", [0, bob, 100n * U]))]);
    await increaseTime(600);
    rows.push(["repay (full)", await gas(as(ctx, "accounts", "repay", [0, bob, bob, F.MAX]))]);
    await ctx.tokens[0].mint(ctx.ledger.target, 5n);
    rows.push(["sweepToReserve", await gas(ctx.ledger.sweepToReserve(0))]);
    for (const [n, g] of rows) console.log(`      ${n.padEnd(60)} ${String(g).padStart(7)}`);

    const g = Object.fromEntries(rows);
    // A10: send internal (E) 150k and withdraw to payee (E) 160k are whole-tx budgets (+25% tolerance); the
    // ledger's share must sit well inside them. Deposits have no A10 row; keep them below a send.
    expect(g["transferValue (to a new holder)"]).to.be.at.most(150_000n * 125n / 100n);
    expect(g["withdrawTo (token out to a fresh address)"]).to.be.at.most(160_000n * 125n / 100n);
    expect(g["flush (first deposit: box deployed in the same tx)"]).to.be.at.most(400_000n);
    expect(g["flush (box exists, holder exists)"]).to.be.at.most(150_000n);
  });
});
