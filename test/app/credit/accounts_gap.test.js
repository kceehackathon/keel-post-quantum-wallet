"use strict";
// P30 finding in a MERGED contract (KeelAccounts, A1): a held outflow escapes the health rule (D20, I7).
// KeelAccounts.send / withdraw return from the held branch (`return _hold(...)`) before `_health(account, by)`, so an
// account with debt can move its whole collateral into escrow with one strong-key send above the instant allowance
// and, 24 hours later, out of Keel, leaving its debt unbacked (bad debt for savers, beyond any ceiling). The
// reference model has the same gap (model/keel.js send: the held branch returns before _healthRuleAsset).
// The REAL merged KeelAccounts, KeelPolicy and KeelLedger, with CreditHealthProbe standing in for KeelCredit.
// Fixed in P13 A3: KeelAccounts applies the rule in the held branch (after _hold, so the escrowed shares count as
// gone) and again when the held item executes. The first test is now the regression of the demonstration, the second
// (formerly pending) the required behaviour.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const A = require("../accounts/fixture");
const { Keel } = require("../../../model/keel");

const { Dest, U, ZERO32 } = A;

async function deploySystemWithCredit() {
  const [deployer, tripwire, stranger, keeper, ...rest] = await ethers.getSigners();
  const mocks = await kit.installPrecompiles();
  const kat = await kit.registerKat(mocks);
  const fUSD = await kit.deployToken("Decimals6Token", deployer);
  const params = await A.deploy("KeelParams", [6], deployer);
  const ledger = await A.deploy("KeelLedger", [], deployer);
  const render = await A.deploy("KeelRender", [ledger.target], deployer);
  const policy = await A.deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const wqor = await A.deploy("WQOR", [], deployer);
  const factory = await A.deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const probe = await A.deploy("CreditHealthProbe", [], deployer);
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await A.deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, ethers.ZeroAddress, probe.target, desk.target, ethers.ZeroAddress, params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accounts = await A.deploy("KeelAccounts", args, deployer);
  await (await ledger.wire(accounts.target, policy.target, ethers.ZeroAddress, probe.target, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, probe.target)).wait();
  await (await fUSD.mint(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(fUSD.target, "fUSD")).wait();
  const sys = { deployer, tripwire, stranger, keeper, others: rest, mocks, kat, ledger, render, policy, params, wqor, factory, desk, accounts, tokens: [fUSD], fUSD, probe };
  sys.kitSystem = { contracts: { KeelAccounts: accounts } };
  return sys;
}

async function borrowerWithDebt(sys) {
  const alice = await A.newAccount(sys, { label: "gap-alice", sessionBlocks: 5000 });
  const carol = await A.keyedWallet(sys, "gap-carol");
  await A.fund(sys, alice.address, 10_000n * U);
  // fUSD collateral and 8,000 fUSD of debt, borrowed in place: supply 18,000, H_CF = 0.8 x 18,000 / 8,000 = 1.8
  await (await sys.probe.exec(sys.ledger.target, sys.ledger.interface.encodeFunctionData("setCollateralBit", [alice.address, 0, true]))).wait();
  await (await sys.probe.exec(sys.ledger.target, sys.ledger.interface.encodeFunctionData("borrow", [0, alice.address, 8_000n * U]))).wait();
  await (await sys.probe.setStrict(true)).wait();
  return { alice, carol };
}

describe("P30 finding: KeelAccounts held outflows skip the health rule", function () {
  this.timeout(600000);

  // Regression since the P13 A3 fix (the escape demonstrated here before is now refused). Name kept for traceability.
  it("credit.bug.accounts_held_send_escapes_health_rule (regression: the escape is refused)", async () => {
    const sys = await deploySystemWithCredit();
    const { alice, carol } = await borrowerWithDebt(sys);
    // an instant outflow of collateral consults KeelCredit (and is refused by the strict probe)
    await A.rv(sys, A.eq(sys, alice, "send", [carol.address, 0, 500n * U, Dest.NEW, ZERO32]), "Unhealthy");
    // the held strong-key send of 17,000 of the 18,000 collateral is refused too: nothing is escrowed, nothing queued
    const sup0 = (await sys.ledger.supplyOf(0, alice.address)).amount;
    await A.rv(sys, A.eq(sys, alice, "send", [carol.address, 0, 17_000n * U, Dest.NEW, ZERO32]), "Unhealthy");
    expect((await sys.ledger.supplyOf(0, alice.address)).amount).to.be.at.least(sup0); // (+ interest)
    expect((await sys.ledger.supplyOf(0, sys.policy.target)).amount).to.equal(0n);
    // with a permissive probe the rule is consulted once at queue time (after the escrow) and once at execution
    await (await sys.probe.setStrict(false)).wait();
    const calls0 = await sys.probe.calls();
    const rc = await (await A.eq(sys, alice, "send", [carol.address, 0, 17_000n * U, Dest.NEW, ZERO32])).wait();
    const h = A.held(sys, rc);
    expect(h).to.not.equal(null);
    expect(await sys.probe.calls()).to.equal(calls0 + 1n);
    await kit.increaseTime(24 * 3600 + 1);
    // a strict probe at execution time refuses the execution; the item stays pending (and cancellable)
    await (await sys.probe.setStrict(true)).wait();
    await A.rv(sys, sys.accounts.connect(sys.keeper).execute(h.heldId, h.content), "Unhealthy");
    expect(Number((await sys.policy.heldItem(h.heldId)).state)).to.equal(1); // PENDING
    await (await sys.probe.setStrict(false)).wait();
    await (await sys.accounts.connect(sys.keeper).execute(h.heldId, h.content)).wait();
    expect(await sys.probe.calls()).to.equal(calls0 + 2n);
    // the reference model had the gap (a held strong-key send never ran the health rule); P13 A3b fixed it under
    // rules v2, so the same escape is now refused in the model too (v1 keeps the gap as evidence)
    const run = (rules) => {
      const k = new Keel({ rules });
      k.addMarket("fUSD");
      k.do({ type: "open", account: "alice" }); k.do({ type: "open", account: "carol" });
      k.presetBorrowLimit("alice", 1_000_000n * 10n ** 18n); // v2: the owner switched borrowing on earlier
      k.do({ type: "mint", to: "alice", asset: 0, amount: 10_000n * 10n ** 18n });
      k.do({ type: "deposit", account: "alice", asset: 0, amount: 10_000n * 10n ** 18n });
      k.do({ type: "setCollateral", account: "alice", by: "EQ", asset: 0, on: true });
      k.do({ type: "borrow", account: "alice", by: "EQ", asset: 0, amount: 8_000n * 10n ** 18n });
      return k.apply({ type: "send", account: "alice", by: "EQ", to: "carol", asset: 0, amount: 17_000n * 10n ** 18n });
    };
    const v1 = run("v1");
    expect(v1.ok).to.equal(true);
    expect(v1.result).to.have.property("held");
    const v2 = run("v2");
    expect(v2.ok).to.equal(false);
    expect(v2.error).to.equal("Unhealthy");
  });

  it("credit.bug.accounts_held_send_must_check_health", async () => {
    const sys = await deploySystemWithCredit();
    const { alice, carol } = await borrowerWithDebt(sys);
    await A.rv(sys, A.eq(sys, alice, "send", [carol.address, 0, 17_000n * U, Dest.NEW, ZERO32]), "Unhealthy");
    await A.rv(sys, A.eq(sys, alice, "withdraw", [carol.address, 0, 17_000n * U, Dest.NEW]), "Unhealthy");
  });
});
