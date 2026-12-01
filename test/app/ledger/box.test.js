"use strict";
// P10 DepositBox / DepositBoxFactory / WQOR.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { rpc } = require("../helpers/time");
const F = require("./fixture");

const { SEED, as, shares, value } = F;

describe("ledger/DepositBox", function () {
  let ctx, snap, alice, bob;
  before(async () => {
    ctx = await F.setup();
    [alice, bob] = [F.newHolder(), F.newHolder()];
  });
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("box.address_is_create2_of_owner", async () => {
    const art = await hre.artifacts.readArtifact("DepositBox");
    const codeHash = ethers.keccak256(art.bytecode);
    expect(await ctx.factory.BOX_CODE_HASH()).to.equal(codeHash);
    for (const owner of [alice, bob, ctx.stranger.address]) {
      const want = ethers.getCreate2Address(ctx.factory.target, ethers.zeroPadValue(owner, 32), codeHash);
      expect(await ctx.factory.boxOf(owner)).to.equal(want);
      expect(await ethers.provider.getCode(want)).to.equal("0x"); // counterfactual until deployed
      expect(await ctx.factory.isBox(want)).to.equal(false);
    }
    // tokens sent before deployment are kept and swept after it (deploy by anyone)
    const box = await ctx.factory.boxOf(alice);
    await ctx.tokens[0].mint(box, 42n);
    await expect(ctx.factory.connect(ctx.stranger).deploy(alice)).to.emit(ctx.factory, "BoxDeployed").withArgs(alice, box);
    expect(await ctx.factory.isBox(box)).to.equal(true);
    const b = await ethers.getContractAt("DepositBox", box);
    expect(await b.owner()).to.equal(alice);
    expect(await b.ledger()).to.equal(ctx.ledger.target);
    expect(await b.wqor()).to.equal(ctx.wqor.target);
    // idempotent: deploying again returns the same box and emits nothing
    await expect(ctx.factory.deploy(alice)).to.not.emit(ctx.factory, "BoxDeployed");
    expect(await ctx.factory.deploy.staticCall(alice)).to.equal(box);
    // flush deploys the box itself when needed
    await ctx.mods.accounts.setOpen(alice, true);
    await ctx.ledger.flush(alice, 0);
    expect(await value(ctx, 0, alice)).to.equal(42n);
    const boxB = await ctx.factory.boxOf(bob);
    await ctx.mods.accounts.setOpen(bob, true);
    await ctx.tokens[1].mint(boxB, 7n);
    await ctx.ledger.flush(bob, 1);
    expect(await ctx.factory.isBox(boxB)).to.equal(true);
    expect(await (await ethers.getContractAt("DepositBox", boxB)).owner()).to.equal(bob);
    // no box for the zero address; the deploying-owner slot is transient (empty after the tx)
    await expect(ctx.factory.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(ctx.factory, "BadDestination");
    expect(await ctx.factory.deployingOwner()).to.equal(ethers.ZeroAddress);
    // a DepositBox constructed outside the factory reads its owner from its deployer: it is not a box
    expect(await ctx.factory.isBox(ctx.ledger.target)).to.equal(false);
  });

  it("box.sweep_only_by_ledger", async () => {
    const boxAddr = await ctx.factory.boxOf(alice);
    await ctx.factory.deploy(alice);
    const box = await ethers.getContractAt("DepositBox", boxAddr);
    await ctx.tokens[0].mint(boxAddr, 1_000n);
    // (ADV) nobody but KeelLedger can make a box send: strangers, the deployer, every module, the factory's caller
    const signers = await ethers.getSigners();
    for (const s of [ctx.stranger, ctx.deployer, signers[4]]) {
      await expect(box.connect(s).sweep(ctx.tokens[0].target)).to.be.revertedWithCustomError(box, "Unauthorized");
    }
    for (const m of ["accounts", "policy", "pools", "credit", "desk"]) {
      await expect(ctx.mods[m].exec(boxAddr, box.interface.encodeFunctionData("sweep", [ctx.tokens[0].target]))).to.be.revertedWithCustomError(box, "Unauthorized");
    }
    // the box owner itself cannot pull its tokens out (impersonated): it deposits through the ledger only
    await ethers.provider.send("hardhat_impersonateAccount", [alice]);
    await ethers.provider.send("hardhat_setBalance", [alice, "0xde0b6b3a7640000"]);
    await expect(box.connect(await ethers.getSigner(alice)).sweep(ctx.tokens[0].target)).to.be.revertedWithCustomError(box, "Unauthorized");
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [alice]);
    expect(await ctx.tokens[0].balanceOf(boxAddr)).to.equal(1_000n);
    // the box has no approve / transferFrom / arbitrary call: its whole ABI is owner, ledger, wqor, sweep, wrapNative
    const fns = box.interface.fragments.filter((f) => f.type === "function").map((f) => f.name).sort();
    expect(fns).to.deep.equal(["ledger", "owner", "sweep", "wqor", "wrapNative"]);
    // the ledger's flush is the only path, and it credits the owner
    await ctx.mods.accounts.setOpen(alice, true);
    await ctx.ledger.connect(ctx.stranger).flush(alice, 0);
    expect(await ctx.tokens[0].balanceOf(boxAddr)).to.equal(0n);
    expect(await value(ctx, 0, alice)).to.equal(1_000n);
  });

  it("box.native_wrap_then_flush", async () => {
    // list WQOR (the deployer wraps the seed itself)
    await ctx.wqor.connect(ctx.deployer).deposit({ value: SEED });
    const W = await F.listToken(ctx, ctx.wqor, "WQOR", F.VOL_RATES, SEED);
    const boxAddr = await ctx.factory.boxOf(alice);
    // native QOR sent to the (not yet deployed) address, then the box is deployed and wraps it
    await ctx.stranger.sendTransaction({ to: boxAddr, value: 3n * 10n ** 18n });
    await ctx.factory.deploy(alice);
    const box = await ethers.getContractAt("DepositBox", boxAddr);
    await expect(box.connect(ctx.stranger).wrapNative()).to.emit(ctx.wqor, "Deposit").withArgs(boxAddr, 3n * 10n ** 18n);
    expect(await ethers.provider.getBalance(boxAddr)).to.equal(0n);
    expect(await ctx.wqor.balanceOf(boxAddr)).to.equal(3n * 10n ** 18n);
    // more native after deployment (receive) and a second wrap; an empty wrap is a no-op
    await ctx.stranger.sendTransaction({ to: boxAddr, value: 10n ** 18n });
    expect(await box.wrapNative.staticCall()).to.equal(10n ** 18n);
    await box.wrapNative();
    expect(await box.wrapNative.staticCall()).to.equal(0n);
    await ctx.mods.accounts.setOpen(alice, true);
    await expect(ctx.ledger.flush(alice, W)).to.emit(ctx.ledger, "Deposited").withArgs(alice, W, 4n * 10n ** 18n, 0n);
    expect(await value(ctx, W, alice)).to.equal(4n * 10n ** 18n);
    // and back out: withdraw WQOR to an outside address, which unwraps to native QOR
    const out = ctx.others[0];
    await as(ctx, "accounts", "withdrawTo", [W, alice, out.address, 10n ** 18n]);
    expect(await ctx.wqor.balanceOf(out.address)).to.equal(10n ** 18n);
    const n0 = await ethers.provider.getBalance(out.address);
    const rc = await (await ctx.wqor.connect(out).withdraw(10n ** 18n)).wait();
    expect((await ethers.provider.getBalance(out.address)) - n0 + rc.gasUsed * rc.gasPrice).to.equal(10n ** 18n);
    expect(await ctx.wqor.totalSupply()).to.equal(SEED + 3n * 10n ** 18n);
    await expect(ctx.wqor.connect(out).withdraw(1n)).to.be.revertedWithCustomError(ctx.wqor, "InsufficientBalance");
    expect(await shares(ctx, W, alice)).to.equal(3n * 10n ** 18n);
  });
});
