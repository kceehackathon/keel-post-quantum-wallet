"use strict";
// P10 KeelLedger against the REAL merged ClaimDesk (P14) and KeelParams (P11).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc, increaseTime } = require("../helpers/time");
const F = require("./fixture");

const { SEED, as, enc, deposit, shares, value, mkt } = F;
const U = 10n ** 6n;

describe("ledger/integration", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  /** A ledger whose claimDesk is the real ClaimDesk (KeelAccounts is the module mock, which the desk trusts). */
  async function withDesk() {
    const ctx = await F.setup({ wire: false, list: false });
    const desk = await F.deploy("ClaimDesk", [ctx.ledger.target, ctx.mods.accounts.target]);
    await ctx.ledger.wire(ctx.mods.accounts.target, ctx.mods.policy.target, ctx.mods.pools.target, ctx.mods.credit.target, desk.target, ctx.factory.target, ctx.params.target);
    await F.listToken(ctx, await F.deploy("KeelTestToken", ["F", "F", 6]), "fUSD", F.FUSD_RATES);
    ctx.desk = desk;
    return ctx;
  }
  /** KeelAccounts' claimable path (A6.6 send step 6): shares to the desk, then createClaimable. */
  async function makeClaim(ctx, from, to, amount, a = 0) {
    const sh = await ctx.ledger.toShares(a, amount, true);
    await as(ctx, "accounts", "moveShares", [a, from, ctx.desk.target, sh]);
    await ctx.mods.accounts.exec(ctx.desk.target, ctx.desk.interface.encodeFunctionData("createClaimable", [from, to, a, sh, amount]));
    return { id: await ctx.desk.claimCount(), sh };
  }

  it("ledger.claimdesk_real_integration", async () => {
    const ctx = await withDesk();
    const { ledger, desk } = ctx;
    const [, , r1, r2] = await ethers.getSigners();
    const alice = F.newHolder();
    await deposit(ctx, alice, 0, 1_000n * U);

    // (3) views the desk uses: assetInfo (UnknownAsset if unlisted), toAmount
    const [tok, sym, dec] = await ledger.assetInfo(0);
    expect([tok, sym, dec]).to.deep.equal([ctx.tokens[0].target, "fUSD", 6n]);
    await expect(ledger.assetInfo(1)).to.be.revertedWithCustomError(ledger, "UnknownAsset");
    await expect(ledger.toAmount(5, 1)).to.be.revertedWithCustomError(ledger, "UnknownAsset");

    // claimable to an outside address: the claim keeps earning, the recipient gets floor(value) in tokens
    const { id, sh } = await makeClaim(ctx, alice, r1.address, 100n * U);
    expect(await shares(ctx, 0, ctx.desk.target)).to.equal(sh);
    await as(ctx, "credit", "borrow", [0, F.newHolder(), 400n * U]); // interest so the value moves
    await increaseTime(20 * 86_400); // within the 30-day claim lifetime
    const before = await mkt(ctx, 0);
    const claimedValue = await ledger.toAmount(0, sh);
    expect(claimedValue > 100n * U).to.equal(true); // "interest follows value"
    await desk.connect(r1).claim(id);
    const got = await ctx.tokens[0].balanceOf(r1.address);
    const m = await mkt(ctx, 0);
    // (2) withdrawSharesTo: floor of the shares' value at the claim, exactly those shares burned
    expect(got).to.equal((sh * m.I * m.LF) / F.RAY2);
    expect(await shares(ctx, 0, desk.target)).to.equal(0n);
    expect(before.S - m.S).to.equal(sh);
    expect((await desk.claimOf(id)).amount).to.equal(got);

    // claimable to an open Keel account: shares move, no token leaves
    await ctx.mods.accounts.setOpen(r2.address, true);
    const c2 = await makeClaim(ctx, alice, r2.address, 50n * U);
    const cash0 = (await mkt(ctx, 0)).cash;
    await desk.connect(r2).claim(c2.id);
    expect(await shares(ctx, 0, r2.address)).to.equal(c2.sh);
    expect((await mkt(ctx, 0)).cash).to.equal(cash0);
    // sender cancel: the desk moves its shares back (desk as from)
    const c3 = await makeClaim(ctx, alice, r1.address, 20n * U);
    const sa = await shares(ctx, 0, alice);
    await ctx.mods.accounts.exec(desk.target, desk.interface.encodeFunctionData("cancelBySender", [alice, c3.id]));
    expect((await shares(ctx, 0, alice)) - sa).to.equal(c3.sh);

    // (1) moveShares by the desk as a wired module with itself as `from`; InsufficientBalance when short
    const c4 = await makeClaim(ctx, alice, r1.address, 10n * U);
    await ethers.provider.send("hardhat_impersonateAccount", [desk.target]);
    await ethers.provider.send("hardhat_setBalance", [desk.target, "0xde0b6b3a7640000"]);
    const asDesk = ledger.connect(await ethers.getSigner(desk.target));
    await expect(asDesk.moveShares(0, desk.target, alice, c4.sh + 1n)).to.be.revertedWithCustomError(ledger, "InsufficientBalance");
    const s5 = await rpc("evm_snapshot");
    await asDesk.moveShares(0, desk.target, alice, c4.sh);
    expect(await shares(ctx, 0, desk.target)).to.equal(0n);
    await rpc("evm_revert", [s5]);
    // the desk is a withdrawSharesTo / withdrawTo caller but not a KeelPools / KeelCredit one
    await expect(asDesk.toReserve(0, desk.target, 1n)).to.be.revertedWithCustomError(ledger, "Unauthorized");
    await expect(asDesk.borrow(0, desk.target, 1n)).to.be.revertedWithCustomError(ledger, "Unauthorized");
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [desk.target]);

    // (2) InsufficientCash when cash is short: the claim reverts as a whole and stays open
    const bor = F.newHolder();
    const cashNow = (await mkt(ctx, 0)).cash;
    await as(ctx, "credit", "borrow", [0, bor, cashNow]);
    await as(ctx, "accounts", "withdrawTo", [0, bor, bor, cashNow - 1n]);
    await expect(desk.connect(r1).claim(c4.id)).to.be.revertedWithCustomError(ledger, "InsufficientCash");
    expect((await desk.claimOf(c4.id)).state).to.equal(1n);
    expect(await shares(ctx, 0, desk.target)).to.equal(c4.sh);
  });

  it("ledger.claimdesk_refuses_during_token_call", async () => {
    // (4) inTokenCall() is true only while a ledger token transfer is in flight; the real desk refuses then
    const ctx = await withDesk();
    const { ledger, desk } = ctx;
    const hook = await F.deploy("HookToken");
    const H = await F.listToken(ctx, hook, "HOOK");
    const [, , r1] = await ethers.getSigners();
    const alice = F.newHolder();
    await deposit(ctx, alice, H, 100n * 10n ** 18n);
    const { id } = await makeClaim(ctx, alice, r1.address, 10n * 10n ** 18n, H);
    expect(await ledger.inTokenCall()).to.equal(false);
    const REENTRANCY = ledger.interface.getError("Reentrancy").selector;
    for (const data of [desk.interface.encodeFunctionData("claim", [id]), desk.interface.encodeFunctionData("expire", [id]),
      desk.interface.encodeFunctionData("reveal", [id, ethers.ZeroHash, r1.address])]) {
      await hook.setHook(desk.target, data, false);
      await as(ctx, "accounts", "withdrawTo", [H, alice, alice, 10n ** 18n]);
      expect(await hook.lastHookOk()).to.equal(false);
      expect((await hook.lastHookReturn()).slice(0, 10)).to.equal(REENTRANCY);
    }
    // the claim's own delivery is a token call too: the hook fires inside withdrawSharesTo and cannot re-enter
    await hook.setHook(ctx.mods.accounts.target, ctx.mods.accounts.interface.encodeFunctionData("exec", [ledger.target, enc(ctx, "sweepToReserve", [H])]), false);
    await desk.connect(r1).claim(id);
    expect((await hook.lastHookReturn()).slice(0, 10)).to.equal(REENTRANCY);
    expect(await hook.balanceOf(r1.address)).to.equal(10n * 10n ** 18n);
    expect(await ledger.inTokenCall()).to.equal(false);
  });

  it("ledger.keelparams_real_listing_and_rates", async () => {
    const [deployer, admin, stranger] = await ethers.getSigners();
    const ledger = await F.deploy("KeelLedger");
    const params = await F.deploy("KeelParams", [6]);
    const pools = await F.deploy("LedgerModuleMock"); // answers listPool / poolCount
    const accounts = await F.deploy("LedgerModuleMock");
    const credit = await F.deploy("LedgerModuleMock");
    const wqor = await F.deploy("WQOR");
    const factory = await F.deploy("DepositBoxFactory", [ledger.target, wqor.target]);
    await ledger.wire(accounts.target, accounts.target, pools.target, credit.target, accounts.target, factory.target, params.target);
    const ctx = { deployer, ledger, params: {}, tokens: [], ids: [] };
    // the deployer lists the four launch markets (fUSD, fETH-like, fBTC-like, WQOR-like)
    for (const [d, s] of [[6, "fUSD"], [18, "fETH"], [8, "fBTC"], [18, "WQOR"]]) await F.listToken(ctx, await F.deploy("KeelTestToken", [s, s, d]), s);
    expect(await ledger.marketCount()).to.equal(4);
    // the ledger reads the real launch parameters
    const p0 = await ledger.marketParams(0);
    expect([p0.r1Bps, p0.uStarBps, p0.r2Bps, p0.reserveFactorBps]).to.deep.equal([600n, 8000n, 10000n, 1000n]);
    // and the design's 2.43% comes out with them (A5.2 worked check)
    const c = { ledger, tokens: ctx.tokens, factory, mods: { accounts, credit } };
    const alice = F.newHolder(), bob = F.newHolder();
    await accounts.setOpen(alice, true);
    await ctx.tokens[0].mint(await factory.boxOf(alice), 250_000n * U - SEED);
    await ledger.flush(alice, 0);
    await credit.exec(ledger.target, ledger.interface.encodeFunctionData("borrow", [0, bob, 150_000n * U]));
    await accounts.exec(ledger.target, ledger.interface.encodeFunctionData("withdrawTo", [0, bob, bob, 150_000n * U]));
    const [rs, rb, u] = await ledger.rates(0);
    expect(u).to.equal(6000n);
    expect(rb).to.equal(450n);
    expect(rs).to.be.oneOf([242n, 243n]); // 1-2 s of interest already accrued moves U by < 1e-9
    void c;

    // listing ends with the four launch ids: there is no admin listing path any more (FORMAL_SAFETY C6, C10)
    const t5 = await F.deploy("KeelTestToken", ["X", "X", 18]);
    await t5.mint(ledger.target, SEED);
    expect(params.interface.getFunction("listAsset"), "KeelParams.listAsset").to.equal(null);
    for (const who of [deployer, admin, stranger]) {
      await expect(ledger.connect(who).listMarket(t5.target, "fXYZ")).to.be.revertedWithCustomError(ledger, "Unauthorized");
    }
    // seal: deployer only, once; afterwards listing reverts Sealed for everyone, the deployer included
    await expect(ledger.connect(stranger).seal()).to.be.revertedWithCustomError(ledger, "Unauthorized");
    await expect(ledger.connect(deployer).seal()).to.emit(ledger, "DeploymentSealed").withArgs(4);
    expect(await ledger.isSealed()).to.equal(true);
    await expect(ledger.connect(deployer).seal()).to.be.revertedWithCustomError(ledger, "Sealed");
    for (const who of [deployer, admin, stranger]) {
      await expect(ledger.connect(who).listMarket(t5.target, "fXYZ")).to.be.revertedWithCustomError(ledger, "Sealed");
      await expect(ledger.connect(who).wire(who.address, who.address, who.address, who.address, who.address, who.address, who.address)).to.be.revertedWithCustomError(ledger, "AlreadyWired");
    }
    expect(await ledger.marketCount()).to.equal(4);
    void shares; void value;
  });
});
