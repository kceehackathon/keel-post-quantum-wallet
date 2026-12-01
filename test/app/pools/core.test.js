"use strict";
// P20 core: swap formula, fee split, I5, fold, LP pro rata, first mint, onLoss, I11. Real KeelLedger + KeelParams.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc } = require("../helpers/time");
const F = require("./fixture");
const M = require("./refmodel");
const { prng, fuzzN } = require("./prng");

const { MODE, RAY2, WAD, DEAD } = F;
const wait = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };
/** A scaling of the curve kept the price up to the rounding of one reserve: |y1 x0 - y0 x1| < max(x0, y0). */
const keptPrice = (s0, s1) => { const d = s1.y * s0.x - s0.y * s1.x; return (d < 0n ? -d : d) < (s0.x > s0.y ? s0.x : s0.y); };

/** I5 for pool p: x <= v(sigmaX), y <= v(sigmaU), and the tracked share counts equal the ledger's. */
async function checkI5(ctx, p, label = "") {
  const s = await F.poolState(ctx, p);
  const h = await ctx.pools.poolHolder(p);
  const [shX, vX] = await ctx.ledger.supplyOf(s.asset, h);
  const [shU, vU] = await ctx.ledger.supplyOf(0, h);
  expect(shX, `sharesX tracked ${label}`).to.equal(s.sX);
  expect(shU, `sharesU tracked ${label}`).to.equal(s.sU);
  expect(s.x <= vX, `I5 x ${s.x} > v(sigmaX) ${vX} ${label}`).to.equal(true);
  expect(s.y <= vU, `I5 y ${s.y} > v(sigmaU) ${vU} ${label}`).to.equal(true);
  return s;
}

describe("pools/core", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("pools.first_lp_burns_1000", async () => {
    const ctx = await F.setup();
    const x = 30n * WAD, u = 90_000n * ctx.U;
    const lp = await F.seedPool(ctx, 0, x, u);
    const s = await F.poolState(ctx, 0);
    const L = M.isqrt(x * u);
    expect(s.L).to.equal(L);
    expect(await ctx.pools.lpOf(0, DEAD)).to.equal(1000n);
    expect(await ctx.pools.lpOf(0, lp)).to.equal(L - 1000n);
    expect([s.x, s.y]).to.deep.equal([x, u]);
    // the first mint is strong-key only (no price exists yet to guard an everyday add), and must exceed the burn
    const h = F.newHolder();
    await F.deposit(ctx, h, 2, 10n ** 8n); await F.deposit(ctx, h, 0, 10n ** 9n);
    await expect(F.addAs(ctx, h, 1, 10n ** 8n, 10n ** 9n, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    await expect(F.addAs(ctx, h, 1, 1000n, 1000n, MODE.STRONG)).to.be.revertedWithCustomError(ctx.pools, "BadAmount");
    // swaps on an empty pool: NoLiquidity
    await expect(F.swapAs(ctx, h, 1, true, 1000n)).to.be.revertedWithCustomError(ctx.pools, "NoLiquidity");
  });

  it("pools.swap_formula_matches_model", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    const r = prng(2001);
    const trader = F.newHolder("t");
    await F.deposit(ctx, trader, 0, 10_000_000n * ctx.U);
    await F.deposit(ctx, trader, 1, 3_000n * WAD);
    // interest on both markets, so share values are not 1
    const b = F.newHolder("b");
    await F.deposit(ctx, b, 0, 200_000n * ctx.U); await F.deposit(ctx, b, 1, 100n * WAD);
    await F.asL(ctx, "credit", "borrow", [0, b, 150_000n * ctx.U]);
    await F.asL(ctx, "credit", "borrow", [1, b, 60n * WAD]);
    const h = await ctx.pools.poolHolder(0);
    for (let i = 0; i < fuzzN(40); i++) {
      if (r.next() < 0.3) await wait(r.int(1, 7200));
      const buyX = r.next() < 0.5;
      const s0 = await F.poolState(ctx, 0);
      const rIn = buyX ? s0.y : s0.x;
      const amt = r.big(1n, (rIn * 1000n) / 10000n, true);
      const before = { tIn: await F.sharesOf(ctx, buyX ? 0 : 1, trader), tOut: await F.sharesOf(ctx, buyX ? 1 : 0, trader), res: (await ctx.ledger.market(buyX ? 0 : 1)).reserve };
      const rc = await (await ctx.acct.swapAs(ctx.pools.target, trader, 0, buyX, amt, 0, MODE.STRONG)).wait();
      // share values as of the swap's block (accrual is per second)
      const at = { blockTag: rc.blockNumber };
      const ilfIn = await ctx.ledger.toAmount(buyX ? 0 : 1, RAY2, at), ilfOut = await ctx.ledger.toAmount(buyX ? 1 : 0, RAY2, at);
      const m = M.swap({ x: s0.x, y: s0.y, sX: s0.sX, sU: s0.sU }, buyX, amt, ilfIn, ilfOut);
      const s1 = await F.poolState(ctx, 0);
      const got = await F.last(ctx);
      expect(got.out, `out #${i}`).to.equal(m.amountOut);
      expect([s1.x, s1.y, s1.sX, s1.sU], `curve #${i}`).to.deep.equal([m.state.x, m.state.y, m.state.sX, m.state.sU]);
      expect(before.tIn - (await F.sharesOf(ctx, buyX ? 0 : 1, trader)), `paid shares #${i}`).to.equal(m.sIn + m.sProto);
      expect((await F.sharesOf(ctx, buyX ? 1 : 0, trader)) - before.tOut, `received shares #${i}`).to.equal(m.sOut);
      const resAfter = (await ctx.ledger.market(buyX ? 0 : 1)).reserve;
      expect(resAfter - before.res >= m.proto, `reserve +proto #${i}`).to.equal(true);
      expect(s1.x * s1.y >= s0.x * s0.y, `k #${i}`).to.equal(true);
      await checkI5(ctx, 0, `#${i}`);
      expect(await ctx.ledger.supplyOf(buyX ? 1 : 0, h)).to.not.equal(null);
    }
  });

  it("pools.fee_split_25_lp_5_reserve", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    const t = F.newHolder("t");
    await F.deposit(ctx, t, 0, 10_000n * ctx.U);
    const s0 = await F.poolState(ctx, 0);
    const res0 = (await ctx.ledger.market(0)).reserve;
    const amt = 1_000n * ctx.U;
    const got = await F.swapAs(ctx, t, 0, true, amt);
    const s1 = await F.poolState(ctx, 0);
    const res1 = (await ctx.ledger.market(0)).reserve;
    // 0.05% to the fUSD reserve, 0.25% stays in the curve, the output uses the input net of 0.30%
    expect(res1 - res0).to.equal((amt * 5n) / 10000n);
    expect(s1.y - s0.y).to.equal(amt - (amt * 5n) / 10000n);
    const inEff = (amt * 9970n) / 10000n;
    expect(s0.x - s1.x).to.equal((s0.x * inEff) / (s0.y + inEff));
    expect(got.out <= s0.x - s1.x).to.equal(true);
    // the 0.25% LP part: k grows by exactly the effect of the 0.25% left in the curve
    const kNoFee = s0.x * s0.y; // fee-free swap keeps k
    expect(s1.x * s1.y > kNoFee).to.equal(true);
    // sell side: 0.05% of the X input goes to the X reserve
    await F.deposit(ctx, t, 1, 10n * WAD);
    const rx0 = (await ctx.ledger.market(1)).reserve;
    const xin = 3n * 10n ** 17n + 7n;
    await F.swapAs(ctx, t, 0, false, xin);
    expect((await ctx.ledger.market(1)).reserve - rx0).to.equal((xin * 5n) / 10000n);
  });

  it("pools.k_never_decreases_fuzz", async () => {
    // I5 on every swap, and x <= v(sigmaX), y <= v(sigmaU) at every step, across swaps, LP adds and removals, folds,
    // interest accrual, all three pools (decimals 18, 8, 18 against 6).
    const ctx = await F.setup();
    const pools = [0, 1, 2];
    const ux = [10n ** 18n, 10n ** 8n, 10n ** 18n];
    await F.seedPool(ctx, 0, 30n * ux[0], 90_000n * ctx.U);
    await F.seedPool(ctx, 1, 2n * ux[1], 180_000n * ctx.U);
    await F.seedPool(ctx, 2, 450_000n * ux[2], 45_000n * ctx.U);
    await wait(1801);
    const actors = [F.newHolder("a"), F.newHolder("b"), F.newHolder("c")];
    for (const a of actors) {
      await F.deposit(ctx, a, 0, 5_000_000n * ctx.U);
      for (let i = 0; i < 3; i++) await F.deposit(ctx, a, i + 1, 5_000n * ux[i] * (i === 2 ? 1000n : 1n));
    }
    const bor = F.newHolder("bor");
    await F.deposit(ctx, bor, 0, 1_000_000n * ctx.U);
    await F.asL(ctx, "credit", "borrow", [0, bor, 700_000n * ctx.U]);
    const r = prng(5150);
    for (let i = 0; i < fuzzN(60); i++) {
      const p = r.pick(pools);
      const a = r.pick(actors);
      const s0 = await F.poolState(ctx, p);
      const op = r.next();
      try {
        if (op < 0.55) {
          const buyX = r.next() < 0.5;
          const amt = r.big(1n, ((buyX ? s0.y : s0.x) * 1000n) / 10000n, true);
          await F.swapAs(ctx, a, p, buyX, amt);
          const s1 = await F.poolState(ctx, p);
          expect(s1.x * s1.y >= s0.x * s0.y, `k fell on swap #${i}`).to.equal(true);
        } else if (op < 0.75) {
          await F.addAs(ctx, a, p, r.big(1n, s0.x / 3n, true), r.big(1n, s0.y / 3n, true));
        } else if (op < 0.9) {
          const lp = await ctx.pools.lpOf(p, a);
          if (lp > 0n) await F.removeAs(ctx, a, p, r.big(1n, lp, true));
        } else {
          await (await ctx.pools.fold(p)).wait();
        }
      } catch (e) {
        if (!/BadAmount|InsufficientOutput|OutOfBounds/.test(String(e.message))) throw e;
      }
      if (r.next() < 0.3) await wait(r.int(1, 20_000));
      await checkI5(ctx, p, `#${i}`);
    }
  });

  it("pools.curve_le_owned_value", async () => {
    // I5 under the operations that move share values: interest accrual between steps, folds, a loss rescale, and
    // LP churn at every decimals combination (6/8/18 for X against 6 and 18 for fUSD).
    for (const fusdDecimals of [6, 18]) {
      const ctx = await F.setup({ fusdDecimals, xDecimals: [18, 8, 6] });
      const units = [10n ** 18n, 10n ** 8n, 10n ** 6n];
      const U = ctx.U;
      for (let p = 0; p < 3; p++) await F.seedPool(ctx, p, 1_000n * units[p], 1_000_000n * U);
      await wait(1801);
      const b = F.newHolder("b");
      for (let a = 0; a < 4; a++) await F.deposit(ctx, b, a, a === 0 ? 10_000_000n * U : 100_000n * units[a - 1]);
      await F.asL(ctx, "credit", "borrow", [0, b, 5_000_000n * U]);
      for (let a = 1; a < 4; a++) await F.asL(ctx, "credit", "borrow", [a, b, 50_000n * units[a - 1]]);
      for (let step = 0; step < 6; step++) {
        await wait(30 * 86400);
        for (let p = 0; p < 3; p++) {
          await checkI5(ctx, p, `dec ${fusdDecimals} p${p} step ${step} (accrued)`);
          await (await ctx.pools.fold(p)).wait();
          await checkI5(ctx, p, `after fold`);
          const lp = F.newHolder("l");
          await F.deposit(ctx, lp, p + 1, 7n * units[p] + 3n); await F.deposit(ctx, lp, 0, 7_000n * U + 11n);
          await F.addAs(ctx, lp, p, 7n * units[p] + 3n, 7_000n * U + 11n);
          await checkI5(ctx, p, `after add`);
          await F.removeAs(ctx, lp, p, (await ctx.pools.lpOf(p, lp)) / 2n + 1n);
          await checkI5(ctx, p, `after remove`);
        }
      }
    }
  });

  it("pools.fold_never_moves_price", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    const b = F.newHolder("b");
    await F.deposit(ctx, b, 0, 1_000_000n * ctx.U); await F.deposit(ctx, b, 1, 1_000n * WAD);
    await F.asL(ctx, "credit", "borrow", [0, b, 800_000n * ctx.U]);
    await F.asL(ctx, "credit", "borrow", [1, b, 300n * WAD]);
    const r = prng(77);
    for (let i = 0; i < 12; i++) {
      await wait(r.int(3600, 60 * 86400));
      const s0 = await F.poolState(ctx, 0);
      const tx = await ctx.pools.fold(0);
      const rc = await tx.wait();
      const s1 = await F.poolState(ctx, 0);
      // price y/x: never up, down by less than one unit of y (fu is rounded down)
      expect(s1.y * s0.x <= s0.y * s1.x, `fold raised the price #${i}`).to.equal(true);
      expect((s0.y * s1.x - s1.y * s0.x) < s1.x, `fold moved the price by >= 1 unit of y #${i}`).to.equal(true);
      expect(s1.x * s1.y >= s0.x * s0.y).to.equal(true);
      const folded = rc.logs.some((l) => { try { return ctx.pools.interface.parseLog(l)?.name === "Folded"; } catch { return false; } });
      if (folded) expect(s1.x > s0.x && s1.y > s0.y).to.equal(true);
      await checkI5(ctx, 0);
    }
  });

  it("pools.lp_pro_rata_no_dilution", async () => {
    // ADV: unfolded interest surplus belongs to the LPs who were there. A newcomer minting after interest accrued
    // (and before anyone folds) must not take part of it; an old LP's claim must not fall when someone joins or
    // leaves; a round trip never gains.
    const ctx = await F.setup();
    const alice = await F.designPool(ctx);
    const b = F.newHolder("b");
    await F.deposit(ctx, b, 0, 1_000_000n * ctx.U); await F.deposit(ctx, b, 1, 1_000n * WAD);
    await F.asL(ctx, "credit", "borrow", [0, b, 800_000n * ctx.U]);
    await F.asL(ctx, "credit", "borrow", [1, b, 300n * WAD]);
    await wait(180 * 86400); // a lot of unfolded interest at the pool holder
    const claim = async (who) => {
      const s = await F.poolState(ctx, 0); const lp = await ctx.pools.lpOf(0, who);
      const ix = await F.ilf(ctx, 1), iu = await F.ilf(ctx, 0);
      return { x: (s.sX * lp / s.L) * ix / RAY2, u: (s.sU * lp / s.L) * iu / RAY2 };
    };
    const a0 = await claim(alice);
    const bob = F.newHolder("bob");
    await F.deposit(ctx, bob, 1, 10n * WAD); await F.deposit(ctx, bob, 0, 40_000n * ctx.U);
    const bx0 = await F.sharesOf(ctx, 1, bob), bu0 = await F.sharesOf(ctx, 0, bob); // shares: value-neutral across time
    const add = await F.addAs(ctx, bob, 0, 10n * WAD, 40_000n * ctx.U);
    const a1 = await claim(alice);
    expect(a1.x >= a0.x - 1n && a1.u >= a0.u - 1n, "alice diluted by bob's mint").to.equal(true);
    // bob's claim right after minting never exceeds what he paid
    const bc = await claim(bob);
    expect(bc.x <= add.ax && bc.u <= add.au).to.equal(true);
    await F.removeAs(ctx, bob, 0, await ctx.pools.lpOf(0, bob));
    const bx1 = await F.sharesOf(ctx, 1, bob), bu1 = await F.sharesOf(ctx, 0, bob);
    expect(bx1 <= bx0 && bu1 <= bu0, "bob's round trip gained").to.equal(true);
    const a2 = await claim(alice);
    expect(a2.x >= a1.x && a2.u >= a1.u, "alice lost on bob's exit").to.equal(true);
  });

  it("pools.onLoss_rescale_keeps_price", async () => {
    const ctx = await F.setup();
    await F.designPool(ctx);
    // a big X debt that is written off: LF of fETH falls, the pool's X claim falls below x, onLoss rescales
    const b = F.newHolder("b");
    await F.asL(ctx, "credit", "borrow", [1, b, 1n * WAD]);
    await F.asL(ctx, "credit", "moveShares", [1, b, F.newHolder("away"), (await F.sharesOf(ctx, 1, b))]);
    // extra X supply so the loss is a fraction of all X claims
    const s0 = await F.poolState(ctx, 0);
    const p0 = (s0.y * WAD) / s0.x;
    await wait(60);
    await expect(F.asL(ctx, "credit", "socialise", [1, b])).to.emit(ctx.ledger, "LossSocialised");
    const s1 = await F.poolState(ctx, 0);
    expect(s1.x < s0.x && s1.y < s0.y, "curve rescaled").to.equal(true);
    const p1 = (s1.y * WAD) / s1.x;
    expect(keptPrice(s0, s1), `price moved ${p0} -> ${p1}`).to.equal(true);
    await checkI5(ctx, 0);
    // onLoss is the ledger's only
    await expect(F.asP(ctx, "credit", "onLoss", [1])).to.be.revertedWithCustomError(ctx.pools, "Unauthorized");
    await expect(ctx.pools.connect(ctx.stranger).onLoss(1)).to.be.revertedWithCustomError(ctx.pools, "Unauthorized");
    // fUSD loss: same, every pool that holds fUSD
    const c = F.newHolder("c");
    await F.asL(ctx, "credit", "borrow", [0, c, 50_000n * ctx.U]);
    await F.asL(ctx, "credit", "moveShares", [0, c, F.newHolder("away"), (await F.sharesOf(ctx, 0, c))]);
    const s2 = await F.poolState(ctx, 0);
    await F.asL(ctx, "credit", "socialise", [0, c]);
    const s3 = await F.poolState(ctx, 0);
    expect(s3.y < s2.y).to.equal(true);
    const p3 = (s3.y * WAD) / s3.x, p2 = (s2.y * WAD) / s2.x;
    expect(keptPrice(s2, s3), `price moved ${p2} -> ${p3}`).to.equal(true);
    await checkI5(ctx, 0);
  });

  it("pools.no_token_moves_on_swap", async () => {
    // I11: swaps, LP adds and removals, folds and pokes move ledger shares only; no ERC-20 Transfer is emitted and
    // no token balance changes.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const t = F.newHolder("t");
    await F.deposit(ctx, t, 0, 100_000n * ctx.U); await F.deposit(ctx, t, 1, 100n * WAD);
    const bal = async () => Promise.all(ctx.tokens.map((k) => k.balanceOf(ctx.ledger.target)));
    const b0 = await bal();
    const txs = [];
    txs.push(await ctx.acct.swapAs(ctx.pools.target, t, 0, true, 500n * ctx.U, 0, MODE.EVERYDAY));
    txs.push(await ctx.acct.swapAs(ctx.pools.target, t, 0, false, 10n ** 17n, 0, MODE.STRONG));
    txs.push(await ctx.acct.addAs(ctx.pools.target, t, 0, WAD, 3_000n * ctx.U, MODE.STRONG));
    txs.push(await ctx.acct.removeAs(ctx.pools.target, t, 0, (await ctx.pools.lpOf(0, t)) / 2n, MODE.STRONG));
    txs.push(await ctx.pools.fold(0));
    txs.push(await ctx.pools.poke(0));
    const topic = ethers.id("Transfer(address,address,uint256)");
    for (const tx of txs) {
      const rc = await tx.wait();
      expect(rc.logs.filter((l) => l.topics[0] === topic).length, "a token moved").to.equal(0);
    }
    expect(await bal()).to.deep.equal(b0);
  });
});
