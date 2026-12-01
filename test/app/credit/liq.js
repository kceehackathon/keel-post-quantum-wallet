"use strict";
// Shared helpers for the P30 liquidation and scenario tests.
const { ethers } = require("hardhat");
const F = require("./fixture");
const RC = require("./refcredit");

const BPS = 10000n;

/** A borrower with `n` fETH as collateral and fUSD debt such that H_LT = h at the liquidation reference. */
async function borrowerAt(ctx, tag, n, h, { coll = 1, debtAsset = 0 } = {}) {
  const b = F.newHolder(tag);
  await F.deposit(ctx, b, coll, F.amt(ctx, coll, n));
  await F.setColl(ctx, b, coll);
  const S = await RC.snapshot(ctx, [b]);
  const k = RC.shim(S);
  const V = coll === 0 ? F.amt(ctx, 0, n) : k.exitV(k.poolOf(coll), F.amt(ctx, coll, n), "liq");
  const lt = BigInt(S.markets[coll].p.ltBps);
  const D = (V * lt * BPS) / (BPS * BigInt(Math.round(h * 10000)));
  if (debtAsset === 0) await F.borrow(ctx, b, 0, D);
  return { b, D, V };
}

/** Push pool p's spot to `factor` x the current spot and hold it (keeper pokes every `step`) until pO is within
 *  `band` bps of spot, as the model's holdUntilFollowed. */
async function holdAt(ctx, whale, p, targetWad, { band = 40n, step = 360, max = 40 * 3600 } = {}) {
  await F.pushTo(ctx, whale, p, targetWad);
  let t = 0;
  for (;;) {
    const o = await ctx.pools.oracle(p);
    const d = o.spotWad > o.pOWad ? o.spotWad - o.pOWad : o.pOWad - o.spotWad;
    if (d * BPS <= band * o.pOWad || t >= max) return t;
    await F.advance(step);
    await (await ctx.acct.holdStep(whale, p, targetWad)).wait();
    t += step;
  }
}
async function crash(ctx, whale, p, factor, o = {}) {
  const s = await F.spotWad(ctx, p);
  const target = (s * BigInt(Math.round(factor * 1e6))) / 1_000_000n;
  const t = await holdAt(ctx, whale, p, target, o);
  return { target, t };
}
/** Keep the whale on target for `seconds` (keeper pokes every `step`). */
async function hold(ctx, whale, p, target, seconds, step = 360) {
  for (let t = 0; t < seconds; t += step) { await F.advance(Math.min(step, seconds - t)); await (await ctx.acct.holdStep(whale, p, target)).wait(); }
}

/** The Liquidated event of a receipt. */
function liqEvent(ctx, rc) {
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== ctx.credit.target.toLowerCase()) continue;
    const e = ctx.credit.interface.parseLog(l);
    if (e && e.name === "Liquidated") return { repaid: e.args.repaid, seized: e.args.seized, hAfter: e.args.hLtBpsAfter, mode: Number(e.args.mode) };
  }
  return null;
}

/** Liquidate with the model's size computed on the exact block the transaction runs in. Returns { ev, m }. */
async function liquidateChecked(ctx, liquidator, h, debtAsset, coll, mode, { maxRepay = F.MAXU, isPool = false } = {}) {
  const t = (await F.nowTs()) + 1;
  const S = await RC.snapshot(ctx, [h], { at: t });
  const m = RC.liqSizeOf(S, h, debtAsset, { id: coll, isPool }, maxRepay === F.MAXU ? null : maxRepay, "B");
  const tx = await F.liquidate(ctx, liquidator, h, debtAsset, coll, mode, { isPool, maxRepay });
  const rc = await tx.wait();
  const b = await ethers.provider.getBlock(rc.blockNumber);
  if (Number(b.timestamp) !== t) throw new Error("block time drifted");
  return { ev: liqEvent(ctx, rc), m, S, rc };
}

async function noteAndWait(ctx, whale, p, target, h) {
  await (await ctx.credit.noteUnhealthy(h)).wait();
  await hold(ctx, whale, p, target, 1800, 360);
}

/** A keeper holder with fUSD and X (liquidator mode no longer exists: its balances are never used by a liquidation). */
async function liquidator(ctx, tag = "liq", usdN = 1_000_000, xN = 1000) {
  const l = F.newHolder(tag);
  await F.deposit(ctx, l, 0, F.usd(ctx, usdN));
  for (let a = 1; a <= 3; a++) await F.deposit(ctx, l, a, F.amt(ctx, a, xN));
  return l;
}

module.exports = { borrowerAt, holdAt, crash, hold, liqEvent, liquidateChecked, noteAndWait, liquidator };
