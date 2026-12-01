"use strict";
// P20 swap guards (A8.4), no pause or brake switch, authority of every mutator, reentrancy, the extra limits figures.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc } = require("../helpers/time");
const F = require("./fixture");

const { MODE, WAD, E36 } = F;
const latestTs = async () => Number(BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp));
const wait = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };

async function victimWith(ctx, u = 100_000n, x = 100n) {
  const v = F.newHolder("v");
  await F.deposit(ctx, v, 0, u * ctx.U);
  await F.deposit(ctx, v, 1, x * WAD);
  return v;
}

/** Hold the spot at `target` (re-pushing after each poke) for `seconds`, poking every `step` seconds. */
async function hold(ctx, att, p, target, seconds, step = 600) {
  const end = (await latestTs()) + seconds;
  while ((await latestTs()) < end) {
    await wait(step);
    await (await ctx.pools.poke(p)).wait();
    await F.pushTo(ctx, att, p, target);
  }
}

describe("pools/guards", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("pools.e_band_0_5pct", async () => {
    // ADV: an everyday swap needs the pre-trade spot within 0.5% of pO. A push of 0.6% is refused at once (pO has
    // not moved); 0.4% passes the band.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx);
    const att = F.newHolder("att");
    const o = await ctx.pools.oracle(0);
    const st = await ctx.pools.oracleExt(0);
    await F.pushTo(ctx, att, 0, (o.pOWad * 10060n) / 10000n);
    await expect(ctx.acct.eSwap(ctx.pools.target, v, 0, false, 10n ** 16n, 0)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    expect((await ctx.pools.oracleExt(0)).lnPO - st.lnPO < 10n ** 15n).to.equal(true);
    await F.pushTo(ctx, att, 0, (o.pOWad * 9940n) / 10000n);
    await expect(ctx.acct.eSwap(ctx.pools.target, v, 0, true, 10n * ctx.U, 0)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    await F.pushTo(ctx, att, 0, (o.pOWad * 10040n) / 10000n);
    // a sell at a price 0.4% above pO is within the band (and the fill is better than the anchor)
    await ctx.acct.eSwap(ctx.pools.target, v, 0, false, 10n ** 16n, 0);
    // the agent mode has the same band
    await F.pushTo(ctx, att, 0, (o.pOWad * 10070n) / 10000n);
    await expect(F.swapAs(ctx, v, 0, false, 10n ** 16n, MODE.AGENT)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
  });

  it("pools.e_fill_99pct_of_anchor", async () => {
    // ADV, the patient whale (design K1): a x2 push held 3.6 h moves pO to about x2, so the spot is inside the band
    // again, but the 24 h anchor (low24) still remembers the fair price: the everyday buy is refused. A strong-key
    // swap is not refused by the anchor (it is counted instead), and an everyday sell into the pump is fine.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx);
    const att = F.newHolder("att");
    const p0 = await F.spotWad(ctx, 0);
    await F.pushTo(ctx, att, 0, p0 * 2n);
    await hold(ctx, att, 0, p0 * 2n, 3.6 * 3600);
    const o = await ctx.pools.oracle(0);
    expect(Number(o.pOWad) / Number(p0)).to.be.within(1.9, 2.0);
    // walk the spot to pO so the band passes
    await F.pushTo(ctx, att, 0, o.pOWad);
    await expect(ctx.acct.eSwap(ctx.pools.target, v, 0, true, 100n * ctx.U, 0)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    // the same buy, strong key: executes, and its loss against the anchor is reported (D12: charged to qStranger)
    const r = await F.swapAs(ctx, v, 0, true, 100n * ctx.U, MODE.STRONG);
    expect(Number(r.loss) / 1e6).to.be.within(45, 55); // ~half of 100 fUSD is lost at x2
    // a sell into the pump is better than the anchor: accepted
    await ctx.acct.eSwap(ctx.pools.target, v, 0, false, 10n ** 16n, 0);
    // in a flat market the fill rule caps everyday swaps near 1% of depth (D67): 0.8% passes, 1.5% is refused
    const ctx2 = await F.setup();
    await F.designPool(ctx2);
    const v2 = await victimWith(ctx2);
    await ctx2.acct.setLimits(10_000n * ctx2.U, 1_000n * ctx2.U);
    await ctx2.acct.eSwap(ctx2.pools.target, v2, 0, true, 720n * ctx2.U, 0);
    await expect(ctx2.acct.eSwap(ctx2.pools.target, v2, 0, true, 1_350n * ctx2.U, 0)).to.be.revertedWithCustomError(ctx2.pools, "PriceProtection");
  });

  it("pools.e_depth_2pct", async () => {
    // ADV: an everyday swap larger than 2% of the input-side reserve is refused TooDeep before the fill rule.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx, 10_000_000n, 1_000n);
    const s = await F.poolState(ctx, 0);
    await expect(F.swapAs(ctx, v, 0, true, (s.y * 200n) / 10000n + 1n, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "TooDeep");
    await expect(F.swapAs(ctx, v, 0, false, (s.x * 200n) / 10000n + 1n, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "TooDeep");
    // exactly 2% is not TooDeep (it fails the fill rule instead: impact ~2% > 1%)
    await expect(F.swapAs(ctx, v, 0, true, (s.y * 200n) / 10000n, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
  });

  it("pools.eq_depth_10pct", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx, 10_000_000n, 1_000n);
    const s = await F.poolState(ctx, 0);
    await expect(F.swapAs(ctx, v, 0, true, (s.y * 1000n) / 10000n + 1n)).to.be.revertedWithCustomError(ctx.pools, "TooDeep");
    await expect(F.swapAs(ctx, v, 0, false, (s.x * 1000n) / 10000n + 1n)).to.be.revertedWithCustomError(ctx.pools, "TooDeep");
    await F.swapAs(ctx, v, 0, true, (s.y * 1000n) / 10000n); // exactly 10%: allowed
    // the signed minimum is enforced
    await expect(F.swapAs(ctx, v, 0, true, 1_000n * ctx.U, MODE.STRONG, 10n ** 30n)).to.be.revertedWithCustomError(ctx.pools, "InsufficientOutput");
  });

  it("pools.everyday_paths_have_no_switch", async () => {
    // The admin pause and the price brake were deleted: KeelParams is views only, KeelPools reads no pause or brake
    // flag, so every mode keeps working with nothing a third party can turn off (only the automatic guards remain).
    const ctx = await F.setup();
    const lp = await F.designPool(ctx);
    const v = await victimWith(ctx);
    for (const fn of ["setPause", "setBrake", "isPaused", "isBraked"]) expect(ctx.params.interface.getFunction(fn), fn).to.equal(null);
    expect(ctx.pools.interface.getError("Paused"), "KeelPools has no Paused error").to.equal(null);
    await ctx.acct.eSwap(ctx.pools.target, v, 0, true, 100n * ctx.U, 0);
    await F.addAs(ctx, v, 0, WAD, 3_000n * ctx.U, MODE.EVERYDAY);
    await F.swapAs(ctx, v, 0, true, 100n * ctx.U, MODE.STRONG);
    await F.addAs(ctx, v, 0, WAD, 3_000n * ctx.U, MODE.STRONG);
    await F.removeAs(ctx, lp, 0, 10n ** 9n, MODE.EVERYDAY);
    await F.swapAs(ctx, v, 0, true, 100n * ctx.U, MODE.AGENT);
    await F.bigSwap(ctx, v, 0, false, 10n ** 16n);
  });

  it("pools.only_modules_mutate", async () => {
    // ADV: every mutator from a stranger, and from each wrong module.
    const ctx = await F.setup();
    const lp = await F.designPool(ctx);
    const S = ctx.pools.connect(ctx.stranger);
    const U = "Unauthorized";
    const a = lp;
    const accountsOnly = [
      ["swap", [a, 0, true, 1000n, 0, MODE.STRONG]],
      ["addLiquidity", [a, 0, 1000n, 1000n, 0, MODE.STRONG]],
      ["addLiquidityEx", [a, 0, 1000n, 1000n, 0, MODE.STRONG]],
      ["removeLiquidity", [a, 0, 1000n, 0, 0, MODE.STRONG]],
      ["moveLP", [a, F.newHolder()]],
    ];
    const creditOnly = [
      ["liquidationSale", [a, 0, true, 1000n, 0]],
      ["liquidationUnwind", [a, 0, 1000n]],
      ["transferLP", [0, a, F.newHolder(), 1000n]],
    ];
    for (const [fn, args] of accountsOnly) {
      await expect(S[fn](...args), `${fn} stranger`).to.be.revertedWithCustomError(ctx.pools, U);
      await expect(F.asP(ctx, "credit", fn, args), `${fn} from credit`).to.be.revertedWithCustomError(ctx.pools, U);
      await expect(F.asP(ctx, "misc", fn, args), `${fn} from policy/desk`).to.be.revertedWithCustomError(ctx.pools, U);
    }
    for (const [fn, args] of creditOnly) {
      await expect(S[fn](...args), `${fn} stranger`).to.be.revertedWithCustomError(ctx.pools, U);
      await expect(F.asP(ctx, "acct", fn, args), `${fn} from accounts`).to.be.revertedWithCustomError(ctx.pools, U);
      await expect(F.asP(ctx, "misc", fn, args), `${fn} from policy/desk`).to.be.revertedWithCustomError(ctx.pools, U);
    }
    // KeelAccounts may not use the liquidation mode, nor liquidity in the agent / liquidation modes
    await expect(F.asP(ctx, "acct", "swap", [a, 0, true, 1000n, 0, MODE.LIQUIDATION])).to.be.revertedWithCustomError(ctx.pools, U);
    await expect(F.asP(ctx, "acct", "addLiquidity", [a, 0, 1000n, 1000n, 0, MODE.AGENT])).to.be.revertedWithCustomError(ctx.pools, U);
    await expect(F.asP(ctx, "acct", "removeLiquidity", [a, 0, 1000n, 0, 0, MODE.LIQUIDATION])).to.be.revertedWithCustomError(ctx.pools, U);
    // onLoss: KeelLedger only
    await expect(S.onLoss(1)).to.be.revertedWithCustomError(ctx.pools, U);
    await expect(F.asP(ctx, "acct", "onLoss", [1])).to.be.revertedWithCustomError(ctx.pools, U);
    // listing: deployer for the three launch pools only (until KeelLedger.seal); nobody else; never twice for one asset
    await expect(S.listPool(1)).to.be.revertedWithCustomError(ctx.pools, U);
    await expect(ctx.pools.listPool(1)).to.be.revertedWithCustomError(ctx.pools, U); // deployer: launch pools done
    // wire: once, by the deployer
    await expect(ctx.pools.wire(ctx.acct.target, ctx.credit.target)).to.be.revertedWithCustomError(ctx.pools, "AlreadyWired");
    await expect(S.wire(ctx.stranger.address, ctx.stranger.address)).to.be.revertedWithCustomError(ctx.pools, "AlreadyWired");
    // poke and fold are open to anyone
    await (await S.poke(0)).wait();
    await (await S.fold(0)).wait();
  });

  it("pools.wire_and_listing_rules", async () => {
    const ctx = await F.setup({ wirePools: false });
    // before wiring nothing calls in as a module
    await expect(F.asP(ctx, "acct", "swap", [F.newHolder(), 0, true, 1000n, 0, MODE.STRONG])).to.be.revertedWithCustomError(ctx.pools, "Unauthorized");
    await expect(ctx.pools.connect(ctx.stranger).wire(ctx.acct.target, ctx.credit.target)).to.be.revertedWithCustomError(ctx.pools, "AlreadyWired");
    await expect(ctx.pools.wire(ethers.ZeroAddress, ctx.credit.target)).to.be.revertedWithCustomError(ctx.pools, "BadDestination");
    await ctx.pools.wire(ctx.acct.target, ethers.ZeroAddress); // M2: no KeelCredit yet
    await expect(ctx.pools.wire(ctx.acct.target, ctx.credit.target)).to.be.revertedWithCustomError(ctx.pools, "AlreadyWired");
    // with credit = 0 the KeelCredit-only functions refuse everyone, including the zero-address caller pattern
    await expect(F.asP(ctx, "credit", "liquidationSale", [F.newHolder(), 0, true, 1n, 0])).to.be.revertedWithCustomError(ctx.pools, "Unauthorized");
  });

  it("pools.reentrancy_refused_during_token_call", async () => {
    // ADV: a hook token calls back into KeelPools while KeelLedger's token transfer is in flight. Every mutator
    // (permissionless and module) refuses with Reentrancy.
    const hookIdx = 1;
    let hook;
    const ctx = await F.setup({
      xDecimals: [18, 8, 18],
      tokenFactory: (i) => (i === hookIdx ? (hook = F.deploy("HookToken")) : null),
    });
    hook = await hook;
    await F.designPool(ctx);
    const v = F.newHolder("v");
    await F.deposit(ctx, v, 1, 10n * WAD);
    await F.deposit(ctx, v, 0, 10_000n * ctx.U);
    const calls = [
      [ctx.pools.target, ctx.pools.interface.encodeFunctionData("poke", [0])],
      [ctx.pools.target, ctx.pools.interface.encodeFunctionData("fold", [0])],
      [ctx.acct.target, ctx.acct.interface.encodeFunctionData("exec", [ctx.pools.target, F.encP(ctx, "swap", [v, 0, true, 1_000n, 0, MODE.STRONG])])],
      [ctx.acct.target, ctx.acct.interface.encodeFunctionData("exec", [ctx.pools.target, F.encP(ctx, "addLiquidity", [v, 0, 10n ** 15n, 10n ** 6n, 0, MODE.STRONG])])],
    ];
    for (const [target, data] of calls) {
      await hook.setHook(target, data, true);
      // the ledger pays fETH out (withdrawTo): the hook fires inside the transfer
      await expect(F.asL(ctx, "acct", "withdrawTo", [1, v, ctx.stranger.address, 10n ** 15n])).to.be.revertedWithCustomError(ctx.pools, "Reentrancy");
    }
    await hook.setHook(ethers.ZeroAddress, "0x", false);
    await F.asL(ctx, "acct", "withdrawTo", [1, v, ctx.stranger.address, 10n ** 15n]);
  });

  it("pools.limits_figures_fee_inclusive_and_both_legs", async () => {
    // The revised 2026-11-28 rules (MODEL_FINDINGS section 5, beyond A8.4): anchorLossUsd includes the fee and uses min(low24, low7d) /
    // max(high24, high7d); notional is the larger leg at pHi; adds report the impermanent loss at either anchor.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx);
    const o = await ctx.pools.oracle(0);
    const amt = 300n * ctx.U;
    const iso = await rpc("evm_snapshot");
    const r = await F.swapAs(ctx, v, 0, true, amt, MODE.STRONG);
    // flat market: the loss is the fee plus impact, at least 0.30% of the input; a buy's notional is its fUSD leg
    expect(r.loss >= (amt * 30n) / 10000n).to.equal(true);
    expect(r.notional).to.equal(amt);
    await rpc("evm_revert", [iso]); // the sell on the same untouched pool
    const iso2 = await rpc("evm_snapshot");
    const xin = 10n ** 17n;
    const s = await F.swapAs(ctx, v, 0, false, xin, MODE.STRONG);
    const xv = (xin * o.high24Wad + WAD - 1n) / WAD;
    expect(s.notional >= xv).to.equal(true);
    expect(s.loss >= (xv * 30n) / 10000n - 1n).to.equal(true);
    // an add at the fair price (untouched pool again): impermanent loss at the anchors is tiny; after a push it is not
    await rpc("evm_revert", [iso2]);
    const a1 = await F.addAs(ctx, v, 0, WAD, 3_000n * ctx.U, MODE.STRONG);
    expect(a1.loss < 10n ** 4n).to.equal(true);
    // notional = X leg at pHi (>= pO; pHi includes high24 widened by at most one 1e-4 tick) + the fUSD leg
    const fair = (a1.ax * o.pOWad) / WAD + a1.au;
    expect(a1.notional >= fair && a1.notional <= fair + fair / 5000n).to.equal(true);
    // a push of x1.3 held until pO follows (an add needs spot within 0.5% of pO, D14), then a strong-key add
    const att = F.newHolder("att");
    const target = ((await F.spotWad(ctx, 0)) * 13n) / 10n;
    await F.pushTo(ctx, att, 0, target);
    await hold(ctx, att, 0, target, 2 * 3600);
    await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
    const ratio = Number(await F.spotWad(ctx, 0)) / Number(o.pOWad);
    const a2 = await F.addAs(ctx, v, 0, WAD, 5_000n * ctx.U, MODE.STRONG);
    // deposit (a X, b U) at spot s = r p0, price back to the 24 h low p0: loss = a p0 + b - 2 sqrt(a b p0)
    // = a p0 (sqrt(r) - 1)^2 (b = a s)
    const p0usd = Number(o.pOWad) / 1e18 * 1e12; // fUSD per fETH
    const expectLoss = (Number(a2.ax) / 1e18) * p0usd * Math.pow(Math.sqrt(ratio) - 1, 2) * 1e6;
    expect(Number(a2.loss)).to.be.closeTo(expectLoss, expectLoss * 0.03);
  });

  it("pools.peak_pump_only_tightens_wallet_key_limits", async () => {
    // ADV side effect of valuing X given away at pHi = max(spot, pO, high24, high7d, peak): an attacker who pumps pO
    // to set a huge peak, then lets the price return, can only make wallet-key sells (and X sends) of that asset
    // count as LARGER against the limits. It cannot make anything cheaper, cannot raise borrowing power (the frozen
    // OracleView that KeelCredit reads holds no peak), and cannot block exits or strong-key paths.
    const ctx = await F.setup();
    const lp = await F.designPool(ctx);
    const v = await victimWith(ctx);
    await ctx.acct.setRules(1);
    const att = F.newHolder("att");
    const xin = 3n * 10n ** 16n; // 0.03 fETH ~ 90 fUSD
    const before = await F.swapAs(ctx, v, 0, false, xin, MODE.STRONG);
    const buyBefore = await F.swapAs(ctx, v, 0, true, 90n * ctx.U, MODE.STRONG);
    const p0 = (await ctx.pools.oracle(0)).pOWad;
    // pump x10, hold until pO follows (12.1 h), release, hold the fair price 38 h: pO walks back down in ~12 h, then
    // 25 more hours let the 24 h anchors forget the pump
    await F.pushTo(ctx, att, 0, p0 * 10n);
    await hold(ctx, att, 0, p0 * 10n, 13 * 3600, 1800);
    await F.pushTo(ctx, att, 0, p0);
    await hold(ctx, att, 0, p0, 38 * 3600, 1800);
    await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
    const o = await ctx.pools.oracle(0);
    const e = await ctx.pools.oracleExt(0);
    expect(Number(e.peakWad) / Number(p0)).to.be.above(9);
    // what KeelCredit reads is back at the fair price: no borrowing power from the pump
    expect(Number(o.pOWad) / Number(p0)).to.be.within(0.99, 1.01);
    expect(Number(o.high24Wad) / Number(p0)).to.be.within(0.99, 1.02);
    expect(Number(o.low24Wad) / Number(p0)).to.be.within(0.98, 1.01);
    // the same sell now counts about 10x (at the peak), the buy exactly as before (fUSD leg); the realised trade
    // is the same: nothing got cheaper
    const after = await F.swapAs(ctx, v, 0, false, xin, MODE.STRONG);
    const buyAfter = await F.swapAs(ctx, v, 0, true, 90n * ctx.U, MODE.STRONG);
    expect(Number(after.notional) / Number(before.notional)).to.be.above(9);
    expect(buyAfter.notional).to.equal(buyBefore.notional);
    expect(after.loss >= before.loss - before.loss / 50n).to.equal(true);
    expect(Number(after.out) / Number(before.out)).to.be.within(0.98, 1.02);
    // the wallet key's sell path is denied by the limit (a convenience loss): 0.03 fETH counts ~900 > 500
    await expect(ctx.acct.eSwap(ctx.pools.target, v, 0, false, xin, 0)).to.be.revertedWithCustomError(ctx.acct, "LimitExceeded").withArgs(3);
    // ... but everyday buys, strong-key sells, and every exit still work
    await ctx.acct.eSwap(ctx.pools.target, v, 0, true, 90n * ctx.U, 0);
    await F.swapAs(ctx, v, 0, false, xin, MODE.STRONG);
    await F.removeAs(ctx, lp, 0, 10n ** 9n, MODE.EVERYDAY);
    await F.removeAs(ctx, lp, 0, 10n ** 9n, MODE.STRONG);
    await F.asL(ctx, "acct", "withdrawTo", [1, v, ctx.stranger.address, xin]);
  });

  it("pools.strong_anchor_uses_listing_extremes", async () => {
    // ADV: a manipulation already held longer than any window (8.5 days: the 24 h and 7-day anchors have both
    // followed) before the keys are stolen. A strong-key sell into the crash, a strong-key buy into the pump and a
    // strong-key add at either price must count their loss against the listing extremes (peak / floor of pO, widened
    // by the 24 h ones), i.e. the distance from the pre-attack price, not the ~fee a 7-day anchor would show.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const v = await victimWith(ctx, 1_000_000n, 1_000n);
    const att = F.newHolder("att");
    const p0 = await F.spotWad(ctx, 0);
    let base = await rpc("evm_snapshot");
    const p0usd = Number(p0) * 1e-6; // fUSD per fETH (6 / 18 decimals)
    for (const m of [0.5, 2]) {
      await rpc("evm_revert", [base]);
      base = await rpc("evm_snapshot"); // a revert consumes the snapshot
      const target = (p0 * BigInt(Math.round(m * 1000))) / 1000n;
      await F.pushTo(ctx, att, 0, target);
      await hold(ctx, att, 0, target, 8 * 3600, 1800); // pO follows (x0.5: 3.6 h, x2: 3.6 h)
      await hold(ctx, att, 0, target, 8.5 * 86400, 6 * 3600); // every window forgets the fair price
      await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
      const o = await ctx.pools.oracle(0);
      const e = await ctx.pools.oracleExt(0);
      const ratio = Number(o.spotWad) / Number(p0);
      expect(ratio).to.be.closeTo(m, 0.01 * m);
      // the windows have followed the manipulation; only the listing extremes remember the fair price
      expect(Number(e.high7dWad) / Number(o.pOWad)).to.be.below(1.01);
      expect(Number(e.low7dWad) / Number(o.pOWad)).to.be.above(0.99);
      if (m < 1) {
        expect(Number(e.peakWad) / Number(p0)).to.be.above(0.99);
        // strong-key sell of 1 fETH at half price: the counted loss is ~ the distance from the peak (~p0 / 2)
        const xin = WAD;
        const s = await F.swapAs(ctx, v, 0, false, xin, MODE.STRONG);
        const lossUsd = Number(s.loss) / 1e6;
        const vs7d = Number(xin) / 1e18 * Number(e.high7dWad) * 1e-6 - Number(s.out) / 1e6; // what a 7-day anchor counts
        expect(lossUsd).to.be.closeTo(p0usd - Number(s.out) / 1e6, p0usd * 0.01);
        expect(lossUsd).to.be.above(p0usd * 0.45);
        expect(vs7d).to.be.below(p0usd * 0.03);
        await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
      } else {
        expect(Number(e.floorWad) / Number(p0)).to.be.below(1.01);
        // strong-key buy of 3,000 fUSD at twice the price: about half is counted (distance from the floor)
        const amt = 3_000n * ctx.U;
        const b = await F.swapAs(ctx, v, 0, true, amt, MODE.STRONG);
        const xOut = Number(b.out) / 1e18;
        const expected = 3000 - xOut * p0usd; // value at the floor (= p0) of what was not received
        expect(Number(b.loss) / 1e6).to.be.closeTo(expected, expected * 0.02);
        expect(Number(b.loss) / 1e6).to.be.above(1400);
        await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
      }
      // a strong-key add at the manipulated price: its impermanent loss is counted to the listing extreme,
      // a (sqrt(s) - sqrt(p0))^2 for a = X in at spot s
      const a = await F.addAs(ctx, v, 0, WAD, BigInt(Math.ceil(ratio * p0usd * 1.01 * 1e6)), MODE.STRONG);
      const s36 = ratio * p0usd;
      const expectIl = (Number(a.ax) / 1e18) * Math.pow(Math.sqrt(s36) - Math.sqrt(p0usd), 2);
      expect(Number(a.loss) / 1e6).to.be.closeTo(expectIl, expectIl * 0.03);
      expect(Number(a.loss) / 1e6).to.be.above(m < 1 ? 200 : 450);
    }
  });
});
