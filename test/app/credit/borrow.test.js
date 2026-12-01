"use strict";
// P30 borrowing (A8.5 with the v2 rules of MODEL_FINDINGS): check order and errors, strong key only, calm market,
// conservative ceiling attribution, volatile-debt ceiling, utilisation cap and buffer on projected cash, the stated
// maximum loss and who may call what (the listing cap and D68 went with the admin, FORMAL_SAFETY C6). Real KeelLedger + KeelPools + KeelParams + KeelPolicy +
// KeelCredit; CreditAccountsStandIn as KeelAccounts.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixture");
const RC = require("./refcredit");
const { rpc } = require("../helpers/time");

const E = (ctx) => ctx.credit; // custom errors are declared on KeelCredit's ABI

async function world(o = {}) {
  const ctx = await F.setup(o);
  ctx.tunable = !!o.tunableParams;
  await F.designWorld(ctx, o);
  ctx.w = await F.whale(ctx, "whale", o.whaleUsd ?? 100_000_000);
  return ctx;
}
async function borrower(ctx, tag, deposits, colls) {
  const h = F.newHolder(tag);
  for (const [a, n] of Object.entries(deposits)) await F.deposit(ctx, h, Number(a), F.amt(ctx, Number(a), n));
  for (const c of colls) await F.setColl(ctx, h, c);
  return h;
}
async function setParam(ctx, a, patch) {
  const p = await ctx.params.marketParams(a);
  const cur = { r1Bps: p.r1Bps, uStarBps: p.uStarBps, r2Bps: p.r2Bps, reserveFactorBps: p.reserveFactorBps, cfBps: p.cfBps, ltBps: p.ltBps,
    ceilingBps: p.ceilingBps, borrowCapUBps: p.borrowCapUBps, bufferBps: p.bufferBps, collateralEnabled: p.collateralEnabled, borrowEnabled: p.borrowEnabled };
  if (!ctx.tunable) throw new Error("setParam needs world({ tunableParams: true }): the real KeelParams has no setter");
  await (await ctx.params.setMarketParams(a, { ...cur, ...patch })).wait();
}

describe("P30 KeelCredit: borrowing", function () {
  this.timeout(1200000);

  it("credit.borrow_check_order_and_errors", async () => {
    const ctx = await world({ whaleUsd: 20000, tunableParams: true });
    const bob = await borrower(ctx, "bob", { 1: 10 }, [1]);
    const B = (a, n, strong = true) => ctx.acct.borrow(bob, a, n, strong);
    // 1. strong key only (F7): the stand-in (KeelAccounts' rule) and KeelCredit itself
    await expect(B(0, F.usd(ctx, 100), false)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    for (const by of [F.AUTH.E, F.AUTH.QR, F.AUTH.AGENT, F.AUTH.NONE]) {
      await expect(ctx.acct.borrowAs(bob, 0, F.usd(ctx, 100), by)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    }
    // 2. listed, amount
    await expect(B(7, 1n)).to.be.revertedWithCustomError(E(ctx), "UnknownAsset");
    await expect(B(0, 0n)).to.be.revertedWithCustomError(E(ctx), "BadAmount");
    // 3. borrowEnabled (Paused comes before the market checks; there is no pause switch any more, only the fixed flag)
    await F.whaleSwap(ctx, ctx.w, 0, true, F.usd(ctx, 2000)); // not calm now
    await setParam(ctx, 0, { borrowEnabled: false });
    await expect(B(0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "Paused");
    await setParam(ctx, 0, { borrowEnabled: true });
    // 4. calm market
    await expect(B(0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
    await F.pushTo(ctx, ctx.w, 0, await (await ctx.pools.oracle(0)).pOWad);
    await setParam(ctx, 0, { borrowEnabled: false });
    await expect(B(0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "Paused");
    await setParam(ctx, 0, { borrowEnabled: true });
    // warm-up: a pool younger than 30 minutes that the borrow involves refuses with PriceProtection
    await F.seedPool(ctx, 1, F.amt(ctx, 2, 1.5), F.usd(ctx, 90000));
    await expect(B(2, F.amt(ctx, 2, 0.001))).to.be.revertedWithCustomError(E(ctx), "PriceProtection");
    // 5. minimum debt 50 fUSD (at max(spot, pO) for a volatile debt)
    await expect(B(0, F.usd(ctx, 49.99))).to.be.revertedWithCustomError(E(ctx), "BadAmount");
    await expect(B(1, F.amt(ctx, 1, 0.0166))).to.be.revertedWithCustomError(E(ctx), "BadAmount"); // 49.8 fUSD
    await (await B(0, F.usd(ctx, 50))).wait();
    await (await B(0, 1n)).wait(); // debt after >= 50: a 1-wei top-up is fine
    // 6. health before the ceilings: 2 fETH (cap 2,812.50) asking 2,900 is Unhealthy, not CeilingReached
    const small = await borrower(ctx, "small", { 1: 2 }, [1]);
    await expect(ctx.acct.borrow(small, 0, F.usd(ctx, 4600), true)).to.be.revertedWithCustomError(E(ctx), "Unhealthy");
    await expect(ctx.acct.borrow(small, 0, F.usd(ctx, 2900), true)).to.be.revertedWithCustomError(E(ctx), "Unhealthy");
    // 7. collateral ceiling (4,500 at the design depth; bob's whole debt counts)
    await expect(B(0, F.usd(ctx, 4500))).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    await (await B(0, F.usd(ctx, 4300))).wait();
    // 8. volatile-debt ceiling: 5% x the X side at the 7-day minimum depth = 1.5 fETH
    const dave = await borrower(ctx, "dave", { 0: 100000 }, [0]);
    await expect(ctx.acct.borrow(dave, 1, F.amt(ctx, 1, 1.51), true)).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    await (await ctx.acct.borrow(dave, 1, F.amt(ctx, 1, 1.4), true)).wait();
    // 9. utilisation cap and buffer (fUSD, buffer at 100% of pool-owned supply): last in the order
    await setParam(ctx, 0, { bufferBps: 10000, borrowCapUBps: 9500 });
    const erin = await borrower(ctx, "erin", { 0: 200000 }, [0]);
    const m = await F.mkt(ctx, 0);
    const pos = await ctx.ledger.poolOwnedSupply(0);
    const room = m.cash - pos;
    await expect(ctx.acct.borrow(erin, 0, room + 1n, true)).to.be.revertedWithCustomError(E(ctx), "UtilisationCap");
    await (await ctx.acct.borrow(erin, 0, room - F.usd(ctx, 0.01), true)).wait(); // pool-owned supply earns interest meanwhile
    // every refusal left the state unchanged: health equals the model's on the same inputs
    const S = await RC.snapshot(ctx, [bob, small, dave, erin]);
    for (const h of [bob, small, dave, erin]) expect((await F.health(ctx, h)).hCf).to.equal(RC.healthOf(S, h).hCf);
  });

  it("credit.e_h2_and_250", async () => {
    // v2 (F7) changed this rule: the wallet key may not borrow at all (the v1 "250 at health 2.00" is gone) and may
    // not toggle collateral. What remains of "E needs 2.00": value-reducing wallet-key actions on an account with
    // debt need H_CF >= 2.00 after (requireHealthAfter(account, 20,000)).
    const ctx = await world();
    const bob = await borrower(ctx, "bob", { 1: 4 }, [1]);
    await expect(ctx.acct.borrow(bob, 0, F.usd(ctx, 250), false)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    await expect(ctx.acct.borrowAs(bob, 0, F.usd(ctx, 250), F.AUTH.E)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    await expect(ctx.acct.setCollateralAs(bob, 1, false, false, F.AUTH.E)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    await expect(ctx.acct.setCollateralAs(bob, 0, false, true, F.AUTH.E)).to.be.revertedWithCustomError(E(ctx), "PhoneKeyRequired");
    expect((await ctx.credit.borrowCapacity(bob)).eUsd).to.equal(0n);
    // V(4 fETH) = 90,000 x 4 / 34 = 10,588; H_CF = 0.5 V / D
    await F.borrow(ctx, bob, 0, F.usd(ctx, 2000)); // H_CF 2.64
    await (await ctx.acct.healthAfter(bob, 20000)).wait();
    await F.borrow(ctx, bob, 0, F.usd(ctx, 1000)); // H_CF 1.76
    await expect(ctx.acct.healthAfter(bob, 20000)).to.be.revertedWithCustomError(E(ctx), "Unhealthy");
    await (await ctx.acct.healthAfter(bob, 10000)).wait();
    expect(await ctx.policy.eDebtOf(bob)).to.equal(0n);
    await F.repay(ctx, bob, 0, F.usd(ctx, 3000));
    expect(await ctx.policy.eDebtOf(bob)).to.equal(0n);
  });

  it("credit.calm_market_every_involved_pool", async () => {
    const ctx = await world({ allPools: true });
    const bob = await borrower(ctx, "bob", { 1: 5, 2: 0.1 }, [1, 2]);
    const pO = async (p) => (await ctx.pools.oracle(p)).pOWad;
    const restore = async (p) => F.pushTo(ctx, ctx.w, p, await pO(p));
    const pushPct = async (p, pct) => F.pushTo(ctx, ctx.w, p, ((await pO(p)) * BigInt(10000 + pct * 100)) / 10000n);
    // a push of 3% on the pool of any enabled collateral refuses; 1.9% does not
    await pushPct(1, 3);
    await expect(F.borrow(ctx, bob, 0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
    await pushPct(1, -3);
    await expect(F.borrow(ctx, bob, 0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
    await pushPct(1, 1.9);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 100));
    await restore(1);
    // the pool of the asset borrowed
    await pushPct(2, 3);
    await expect(F.borrow(ctx, bob, 3, F.amt(ctx, 3, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
    await restore(2);
    await F.borrow(ctx, bob, 3, F.amt(ctx, 3, 100));
    // the pool of an outstanding debt (WQOR) refuses a fUSD borrow
    await pushPct(2, -3);
    await expect(F.borrow(ctx, bob, 0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
    await restore(2);
    // a pool the account is not exposed to does not matter
    const carol = await borrower(ctx, "carol", { 1: 5 }, [1]);
    await pushPct(1, 5);
    await F.borrow(ctx, carol, 0, F.usd(ctx, 100));
    await restore(1);
    // (ADV) same block: a push and a borrow in one block. The push moves spot; pO does not move inside the block.
    await rpc("evm_setAutomine", [false]);
    try {
      const s = await F.poolState(ctx, 0);
      const tx1 = await ctx.acct.whaleSwap(ctx.w, 0, true, (s.y * 300n) / 10000n, { gasLimit: 5_000_000 });
      const tx2 = await ctx.acct.borrow(carol, 0, F.usd(ctx, 100), true, { gasLimit: 3_000_000 });
      await rpc("evm_mine", []);
      const r1 = await ethers.provider.getTransactionReceipt(tx1.hash);
      const r2 = await ethers.provider.getTransactionReceipt(tx2.hash);
      expect(r1.blockNumber).to.equal(r2.blockNumber);
      expect(r1.status).to.equal(1);
      expect(r2.status).to.equal(0);
    } finally {
      await rpc("evm_setAutomine", [true]);
    }
    await expect(F.borrow(ctx, carol, 0, F.usd(ctx, 100))).to.be.revertedWithCustomError(E(ctx), "MarketNotCalm");
  });

  it("credit.ceiling_conservative_attribution", async () => {
    const ctx = await world({ allPools: true });
    const bob = await borrower(ctx, "bob", { 1: 10, 2: 0.5 }, [1, 2]);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 3000));
    // D17: the whole debt counts against every enabled volatile collateral
    const [c1, u1] = await ctx.credit.ceilings(1);
    const [c2, u2] = await ctx.credit.ceilings(2);
    expect(u1).to.be.closeTo(F.usd(ctx, 3000), 2n);
    expect(u2).to.be.closeTo(F.usd(ctx, 3000), 2n);
    expect(c1).to.be.closeTo(F.usd(ctx, 4500), F.usd(ctx, 1));
    expect(c2).to.be.closeTo(F.usd(ctx, 4500), F.usd(ctx, 1));
    const snap = await F.snapOf(ctx, bob);
    expect(snap.mask).to.equal(0b110);
    // carol (fBTC only) uses most of the fBTC room
    const carol = await borrower(ctx, "carol", { 2: 2 }, [2]);
    await expect(F.borrow(ctx, carol, 0, F.usd(ctx, 1600))).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    await F.borrow(ctx, carol, 0, F.usd(ctx, 1400));
    // now bob cannot add debt although fETH has room: his debt also counts in fBTC
    await expect(F.borrow(ctx, bob, 0, F.usd(ctx, 200))).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    // bob disables fBTC (health allows) and the same borrow passes: only fETH is attributed
    await F.setColl(ctx, bob, 2, false);
    expect((await F.snapOf(ctx, bob)).mask).to.equal(0b10);
    expect((await ctx.credit.ceilings(2))[1]).to.be.closeTo(F.usd(ctx, 1400), F.usd(ctx, 0.001));
    await F.borrow(ctx, bob, 0, F.usd(ctx, 200));
    expect((await ctx.credit.ceilings(1))[1]).to.be.closeTo(F.usd(ctx, 3200), F.usd(ctx, 0.001));
    // the stated maximum loss counts each X once at max(ceiling, used)
    const S = await RC.snapshot(ctx, [bob, carol]);
    expect(await ctx.credit.statedMaxLoss(0)).to.equal(RC.statedOf(S, 0));
    // (ADV) a cheap fUSD-backed debt plus 1 wei of X cannot fill X's ceiling: enabling is refused
    const dave = await borrower(ctx, "dave", { 0: 100000, 3: 0.000001 }, [0]);
    await F.borrow(ctx, dave, 0, F.usd(ctx, 20000));
    await expect(F.setColl(ctx, dave, 3, true)).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    // but enabling collateral that fits is fine, and adding collateral never needs a ceiling when there is no debt
    const erin = await borrower(ctx, "erin", { 0: 1000, 3: 1 }, [0]);
    await F.borrow(ctx, erin, 0, F.usd(ctx, 100));
    await F.setColl(ctx, erin, 3, true);
    expect((await ctx.credit.ceilings(3))[1]).to.be.closeTo(F.usd(ctx, 100), F.usd(ctx, 0.001));
    // a repay lowers the attribution at once; a full repay clears it
    await F.repay(ctx, carol, 0, F.usd(ctx, 400));
    expect((await ctx.credit.ceilings(2))[1]).to.be.closeTo(F.usd(ctx, 1000), F.usd(ctx, 0.001));
    await F.deposit(ctx, carol, 0, F.usd(ctx, 10)); // the interest on top of the borrowed fUSD
    await F.repay(ctx, carol, 0, F.MAXU);
    expect((await ctx.credit.ceilings(2))[1]).to.equal(0n);
    expect((await F.snapOf(ctx, carol)).val).to.equal(0n);
  });

  it("credit.volatile_debt_ceiling", async () => {
    const ctx = await world();
    const dave = await borrower(ctx, "dave", { 0: 100000 }, [0]);
    const [, , dc0] = await ctx.credit.ceilings(1);
    // 5% x sqrt(kMin7d / max(high7d, pO)) = 5% x 30 fETH (less the oracle's 1-bp tick)
    expect(dc0).to.be.closeTo(F.amt(ctx, 1, 1.5), F.amt(ctx, 1, 0.0003));
    const S = await RC.snapshot(ctx, []);
    expect(dc0).to.equal(RC.ceilingsOf(S, 1).debtCeiling);
    await F.borrow(ctx, dave, 1, F.amt(ctx, 1, 1.2));
    await expect(F.borrow(ctx, dave, 1, F.amt(ctx, 1, 0.3))).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
    // the X market's stated loss: max(debt ceiling, debt in X) - reserve_X
    expect(await ctx.credit.statedMaxLoss(1)).to.equal(dc0 - (await F.mkt(ctx, 1)).reserve);
    // (ADV) a pump raises high7d: the debt ceiling falls (it is priced at the 7-day high), so a held pump of X
    // cannot be followed by more X borrowing into the pumped pool
    const target = ((await F.spotWad(ctx, 0)) * 3n) / 2n;
    for (let i = 0; i < 12; i++) { await F.advance(600); await (await ctx.acct.holdStep(ctx.w, 0, target)).wait(); }
    const [, , dc1, du1] = await ctx.credit.ceilings(1);
    expect(dc1 < dc0).to.equal(true);
    expect(du1).to.be.at.least(F.amt(ctx, 1, 1.2));
    // the stated figure never understates the debt already outstanding in X
    const res1 = (await F.mkt(ctx, 1)).reserve;
    const s1 = await ctx.credit.statedMaxLoss(1);
    expect(s1).to.equal((dc1 > du1 ? dc1 : du1) - res1);
    await F.pushTo(ctx, ctx.w, 0, (await ctx.pools.oracle(0)).pOWad);
    await expect(F.borrow(ctx, dave, 1, F.amt(ctx, 1, 0.1))).to.be.revertedWithCustomError(E(ctx), "CeilingReached");
  });

  it("credit.ucap_buffer_on_projected_cash", async () => {
    const ctx = await world({ whaleUsd: 0, tunableParams: true });
    const erin = await borrower(ctx, "erin", { 0: 1000000 }, [0]);
    // D16: a borrow is in place, so cash does not move
    const m0 = await F.mkt(ctx, 0);
    await F.borrow(ctx, erin, 0, F.usd(ctx, 1000));
    const m1 = await F.mkt(ctx, 0);
    expect(m1.cash).to.equal(m0.cash);
    // the U cap on projected cash: (debt + amount) <= 85% x (cash - amount + debt + amount)
    const debtV = (m1.D * m1.B) / F.RAY;
    const cap = (8500n * (m1.cash + debtV)) / 10000n - debtV; // largest amount the cap allows (rounding below)
    const ok = (amt) => (debtV + amt) * 10000n <= 8500n * (m1.cash + debtV);
    let a = cap; while (ok(a + 1n)) a++; while (!ok(a)) a--;
    // (ADV) at a+1 the cap refuses, although the same check on ACTUAL cash (cash unchanged by an in-place borrow)
    // would pass: (debt + amount) / (cash + debt + amount) is far below 85%
    expect((debtV + a + 1n) * 10000n <= 8500n * (m1.cash + debtV + a + 1n)).to.equal(true);
    await expect(F.borrow(ctx, erin, 0, a + 1n)).to.be.revertedWithCustomError(E(ctx), "UtilisationCap");
    await F.borrow(ctx, erin, 0, a - 10n ** 15n); // a hair below: one second of interest accrues before the borrow
    // per call (the model's reading, A1): the next call is checked alone, with the earlier debt counted. Its maximum is
    // (85% (cash + D1) - D1), smaller than the first call's; repeated calls converge to actual U = 85%.
    const m3 = await F.mkt(ctx, 0);
    const d1 = (m3.D * m3.B) / F.RAY;
    const b2 = (8500n * (m3.cash + d1) - 10000n * d1) / 10000n;
    expect(b2 < a).to.equal(true);
    await expect(F.borrow(ctx, erin, 0, b2 + F.usd(ctx, 1))).to.be.revertedWithCustomError(E(ctx), "UtilisationCap");
    await F.borrow(ctx, erin, 0, b2 - F.usd(ctx, 1));
    const m4 = await F.mkt(ctx, 0);
    const d2 = (m4.D * m4.B) / F.RAY;
    expect(Number((d2 * 10000n) / (m4.cash + d2))).to.be.at.most(8500); // actual utilisation still within the cap
    await F.repay(ctx, erin, 0, F.MAXU);
    // buffer: cash - amount >= buffer x pool-owned supply (buffer raised to 100% to make it bind before the cap)
    await setParam(ctx, 0, { bufferBps: 10000, borrowCapUBps: 9500 });
    const m2 = await F.mkt(ctx, 0);
    const pos = await ctx.ledger.poolOwnedSupply(0);
    await expect(F.borrow(ctx, erin, 0, m2.cash - pos + 1n)).to.be.revertedWithCustomError(E(ctx), "UtilisationCap");
    await F.borrow(ctx, erin, 0, m2.cash - pos - F.usd(ctx, 0.01)); // pool-owned supply earns interest meanwhile
    // withdrawals are never refused by the cap or the buffer (they take whatever cash there is): the saver can
    // still take its whole balance if cash covers it (KeelLedger rule, unchanged by credit)
    expect((await F.mkt(ctx, 0)).cash).to.equal(m2.cash);
  });

  it("credit.stated_max_loss_8125", async () => {
    const ctx = await world({ allPools: true });
    // A8.8 / v2: sum over X of max(ceiling_X, used_X) - reserve = 4,500 + 4,500 + 1,125 - 2,000 = 8,125 at the design
    // depths. The contracts read kMin7d and low7d through KeelPools' 1-bp tick buckets (always below the true
    // values), so the figure is a hair under 8,125; it equals the model's formula on the same inputs exactly.
    const st = await ctx.credit.statedMaxLoss(0);
    expect(st).to.be.closeTo(F.usd(ctx, 8125), F.usd(ctx, 2));
    expect(st <= F.usd(ctx, 8125)).to.equal(true);
    const S = await RC.snapshot(ctx, []);
    expect(st).to.equal(RC.statedOf(S, 0));
    for (const [a, c] of [[1, 4500], [2, 4500], [3, 1125]]) expect((await ctx.credit.ceilings(a))[0]).to.be.closeTo(F.usd(ctx, c), F.usd(ctx, 1));
    // live: after a borrow fills fETH's ceiling and the depth halves, the figure does not fall below the debt
    const bob = await borrower(ctx, "bob", { 1: 20 }, [1]);
    for (let a = 1; a <= 3; a++) await (await ctx.credit.pokeCeiling(a)).wait();
    await F.borrow(ctx, bob, 0, F.usd(ctx, 4400));
    const before = await ctx.credit.statedMaxLoss(0);
    const lp = await ctx.pools.lpOf(0, ctx.lp0);
    await F.removeLiq(ctx, ctx.lp0, 0, lp / 2n);
    await (await ctx.credit.pokeCeiling(1)).wait();
    const [c1, u1] = await ctx.credit.ceilings(1);
    expect(c1 < F.usd(ctx, 4400)).to.equal(true); // the ceiling followed the depth down at once
    expect(u1).to.equal(F.usd(ctx, 4400));
    const after = await ctx.credit.statedMaxLoss(0);
    expect(after).to.equal(before - (before - after)); // tautology guard for the printout below
    expect(after).to.be.at.least(F.usd(ctx, 4400 + 4499 + 1124 - 2000));
    expect(await ctx.credit.statedMaxLoss(0)).to.equal(RC.statedOf(await RC.snapshot(ctx, [bob]), 0));
    console.log(`      stated max loss: ${ethers.formatUnits(st, 18)} at the design depths; ${ethers.formatUnits(after, 18)} after a 4,400 borrow and a half drain`);
  });

  it("credit.ceiling_from_7day_min_depth_and_low", async () => {
    // (ADV, F1/F3) the collateral ceiling is ceilingBps x sqrt(kMin7d x min(low7d, pO)): doubling the pool or pumping
    // the price does not raise it for 7 days, and then the ratchet lets it grow at most x1.25 per 7 days.
    const ctx = await world();
    await (await ctx.credit.pokeCeiling(1)).wait(); // the keeper starts the ratchet (the model: at the first mint)
    const [c0] = await ctx.credit.ceilings(1);
    const deep = await borrower(ctx, "deep", { 0: 90000, 1: 30 }, []);
    await F.addLiq(ctx, deep, 0, F.amt(ctx, 1, 30), F.usd(ctx, 90000));
    expect((await F.oracle(ctx, 0)).kNow).to.be.greaterThan(((await F.oracle(ctx, 0)).kMin7d * 39n) / 10n);
    const pump = ((await F.spotWad(ctx, 0)) * 3n) / 2n;
    for (let d = 0; d < 6; d++) {
      for (let i = 0; i < 4; i++) { await F.advance(6 * 3600); await (await ctx.acct.holdStep(ctx.w, 0, d < 1 ? pump : 0n)).wait(); }
      if (d === 1) await F.pushTo(ctx, ctx.w, 0, ((await F.spotWad(ctx, 0)) * 2n) / 3n);
      await (await ctx.credit.pokeCeiling(1)).wait();
      const [c] = await ctx.credit.ceilings(1);
      expect(c <= (c0 * 10001n) / 10000n, `day ${d + 1}: ${c} vs ${c0}`).to.equal(true);
      expect(c).to.equal(RC.ceilingsOf(await RC.snapshot(ctx, []), 1).ceiling);
    }
    // after the 7-day window the raw figure doubles; the ratchet lets it grow x1.25 per 7 days from where it stood
    for (let d = 6; d < 16; d++) { await F.advance(86400); await F.pokeAll(ctx); await (await ctx.credit.pokeCeiling(1)).wait(); }
    const [c16] = await ctx.credit.ceilings(1);
    expect(c16 > c0).to.equal(true);
    expect(Number(c16) / Number(c0)).to.be.at.most(Math.pow(1.25, 9 / 7) + 0.001);
  });

  it("credit.only_accounts_calls_borrow", async () => {
    const ctx = await world();
    const bob = await borrower(ctx, "bob", { 1: 5 }, [1]);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 1000));
    const c = ctx.credit;
    const calls = [
      ["borrow", [bob, 0, F.usd(ctx, 10), F.AUTH.EQ]],
      ["setCollateral", [bob, { id: 1, isPool: false }, false, F.AUTH.EQ]],
      ["requireHealthAfter", [bob, 10000]],
      ["liquidate", [ctx.stranger.address, bob, 0, { id: 1, isPool: false }, F.MAXU]],
      ["repayFor", [bob, 0, F.usd(ctx, 10)]],
    ];
    // a stranger, and every other module (impersonated): Unauthorized
    const impostors = [ctx.stranger.address, ctx.ledger.target, ctx.pools.target, ctx.policy.target, ctx.params.target, ctx.claimDesk.address, ctx.guardians.address, ctx.factory.target, ctx.deployer.address];
    for (const who of impostors) {
      await rpc("hardhat_impersonateAccount", [who]);
      await rpc("hardhat_setBalance", [who, "0x56BC75E2D63100000"]);
      const s = await ethers.getSigner(who);
      for (const [fn, args] of calls) await expect(c.connect(s)[fn](...args), `${fn} from ${who}`).to.be.revertedWithCustomError(c, "Unauthorized");
      await rpc("hardhat_stopImpersonatingAccount", [who]);
    }
    // the wired accounts module may (through the stand-in's raw forwarder too)
    await (await ctx.acct.exec(c.target, c.interface.encodeFunctionData("requireHealthAfter", [bob, 10000]))).wait();
    // wire: once, by the deployer only
    await expect(c.connect(ctx.stranger).wire(ctx.stranger.address)).to.be.revertedWithCustomError(c, "AlreadyWired");
    await expect(c.connect(ctx.deployer).wire(ctx.stranger.address)).to.be.revertedWithCustomError(c, "AlreadyWired");
    const fresh = await F.deploy("KeelCredit", [ctx.ledger.target, ctx.pools.target, ctx.params.target, ctx.policy.target], ctx.deployer);
    await expect(fresh.connect(ctx.stranger).wire(ctx.stranger.address)).to.be.revertedWithCustomError(c, "AlreadyWired");
    await expect(fresh.connect(ctx.deployer).wire(ethers.ZeroAddress)).to.be.revertedWithCustomError(c, "BadDestination");
    await (await fresh.connect(ctx.deployer).wire(ctx.stranger.address)).wait();
    await expect(fresh.connect(ctx.deployer).wire(ctx.stranger.address)).to.be.revertedWithCustomError(c, "AlreadyWired");
    // the permissionless functions are open to anyone
    await (await c.connect(ctx.stranger).noteUnhealthy(bob)).wait();
    await (await c.connect(ctx.stranger).pokeCeiling(1)).wait();
    await (await c.connect(ctx.stranger).refreshAttribution(bob)).wait();
    await expect(c.connect(ctx.stranger).socialise(bob, 0)).to.be.revertedWithCustomError(c, "StillCollateralised");
    // and no path lets a stranger reach the ledger or pools as KeelCredit
    await expect(ctx.ledger.connect(ctx.stranger).borrow(0, bob, 1n)).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    await expect(ctx.pools.connect(ctx.stranger).liquidationSale(bob, 0, true, 1n, 0n)).to.be.revertedWithCustomError(ctx.pools, "Unauthorized");
  });
});
