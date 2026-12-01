"use strict";
// The reference model's credit attack scenarios (model/scenarios/credit_attacks.js) replayed on the REAL contracts:
// the same worlds, the same whale (strong-key swaps of <= 9.99% of depth, holding prices with keeper pokes), the same
// keeper loop (mode B, 6-minute steps) and the same accounting at the restored price. Each function returns the
// figures the model's function returns, so the two can be printed side by side.
const { ethers } = require("hardhat");
const F = require("./fixture");
const RC = require("./refcredit");
const L = require("./liq");

const WAD = 10n ** 18n;
const BPS = 10000n;
const toNum = (v, d = 18) => Number(v) / 10 ** d;
const P0 = 3000n * WAD; // fETH price (both 18 decimals)
const X0 = 30, Y0 = 90000;
const ex0 = (q) => (Y0 * q) / (X0 + q);
const ERR = {};

function errName(ctx, sel) {
  if (!ERR[sel]) {
    for (const c of [ctx.credit, ctx.pools, ctx.ledger]) {
      for (const f of c.interface.fragments) if (f.type === "error" && f.selector === sel) ERR[sel] = f.name;
    }
  }
  return ERR[sel] || sel;
}

/** The model's designWorld on the contracts, plus a keeper, a whale and a market maker. */
async function designWorld(o = {}) {
  const ctx = await F.setup(o);
  await F.designWorld(ctx, o);
  ctx.w = await F.whale(ctx, "whale", o.whaleUsd ?? 1_000_000_000, o.whaleX ?? 1_000_000);
  ctx.keeper = F.newHolder("keeper");
  return ctx;
}

/** Ledger LossSocialised events of a receipt: { total, socialised }. */
function socialisedOf(ctx, rc) {
  let total = 0n, soc = 0n;
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== ctx.ledger.target.toLowerCase()) continue;
    let e; try { e = ctx.ledger.interface.parseLog(l); } catch { continue; }
    if (e && e.name === "LossSocialised") { total += e.args[2] + e.args[3]; soc += e.args[3]; }
  }
  return { total, soc };
}

/**
 * model keeperLoop: whale holds spot at `target` (0 = let it move); keeper notes and liquidates `victim` (mode B)
 * once per step and socialises when the collateral is gone. Stops when the debt is gone, after `quietSteps` healthy
 * refusals, or after maxSeconds.
 */
async function keeperLoop(ctx, victim, p, target, { maxSeconds = 40 * 3600, step = 360, quietSteps = 20, coll = 1, onStep } = {}) {
  let t = 0, quiet = 0, liqs = 0;
  const refusals = {};
  const socialised = { total: 0n, soc: 0n, any: false };
  let sold = 0n;
  for (;;) {
    const before = await F.supShares(ctx, coll, victim);
    const rc = await (await ctx.acct.keeperStep({ whale: ctx.w, p, target: target ?? 0n, victim, debt: 0, collId: coll, collIsPool: false, keeper: ctx.keeper, socialise: true })).wait();
    if (await ctx.acct.lastLiqOk()) { liqs++; quiet = 0; sold += before - (await F.supShares(ctx, coll, victim)); if (onStep) await onStep(liqs); }
    else {
      const sel = await ctx.acct.lastLiqError();
      if (sel !== "0x00000000") { const n = errName(ctx, sel); refusals[n] = (refusals[n] || 0) + 1; if (n === "NotLiquidatable" && (await F.health(ctx, victim)).hLt >= 10000n) quiet++; }
    }
    const s = socialisedOf(ctx, rc);
    if (s.total > 0n) { socialised.total += s.total; socialised.soc += s.soc; socialised.any = true; }
    const dsh = (await ctx.ledger.debtOf(0, victim))[0];
    if (dsh === 0n || quiet >= quietSteps || t >= maxSeconds) break;
    await F.advance(step);
    t += step;
  }
  return { t, liqs, socialised, refusals, sold };
}

/** fUSD needed to buy exactly z X (exact output, fee on input), as the model's buyExactX */
async function buyExactX(ctx, p, z) {
  const s = await F.poolState(ctx, p);
  const effIn = (s.y * z) / (s.x - z) + 1n;
  return (effIn * BPS) / (BPS - 30n) + 1n;
}

// ---- sustained crash against the savers ------------------------------------------------------------------------

/** model crashCase: the attacker borrows the whole collateral ceiling, (optionally removes his deepening liquidity),
 *  a whale crashes by zf x the pool's fETH and holds; keepers liquidate; the whale buys the Z back. */
async function crashCase(ctx, zf, { drain = false, repush = true, deep = null } = {}) {
  const p = 0, ETH = 1;
  await (await ctx.credit.pokeCeiling(ETH)).wait();
  const [ceil] = await ctx.credit.ceilings(ETH);
  const S = await RC.snapshot(ctx, []);
  const k = RC.shim(S);
  const { xr, yr } = k.refReserves(p, "bcoll");
  const Vt = ceil * 2n;
  const q = (Vt * xr) / (yr - Vt) + 1n;
  const atk = F.newHolder("atk");
  await F.deposit(ctx, atk, ETH, q);
  await F.setColl(ctx, atk, ETH);
  const cap = (await ctx.credit.borrowCapacity(atk)).eqUsd;
  const D = (cap < ceil ? cap : ceil) - WAD / 100n;
  await F.borrow(ctx, atk, 0, D);
  const statedAtBorrow = await ctx.credit.statedMaxLoss(0);
  if (drain && deep) await F.removeLiq(ctx, deep, p, await ctx.pools.lpOf(p, deep));
  const statedAfterDrain = await ctx.credit.statedMaxLoss(0);
  const s0 = await F.poolState(ctx, p);
  const Z = (BigInt(Math.round(zf * 1e6)) * s0.x) / 1_000_000n;
  if (Z > 0n) await F.whaleSwap(ctx, ctx.w, p, false, Z);
  const target = await F.spotWad(ctx, p);
  const drop = 1 - Number(target) / Number(P0);
  const hold = await L.holdAt(ctx, ctx.w, p, target, { band: 40n, step: 360, max: 30 * 3600 });
  const loop = await keeperLoop(ctx, atk, p, repush ? target : null);
  if (Z > 0n) await F.whaleSwap(ctx, ctx.w, p, true, await buyExactX(ctx, p, Z));
  return { zf, repush, Z: toNum(Z), q: toNum(q), debt: toNum(D), drop, holdH: hold / 3600, liqs: loop.liqs,
    statedAtBorrow: toNum(statedAtBorrow), statedAfterDrain: toNum(statedAfterDrain), shortfall: toNum(loop.socialised.total),
    saversLoss: toNum(loop.socialised.soc), reserveUsed: toNum(loop.socialised.total - loop.socialised.soc), refusals: loop.refusals,
    ceilingAtBorrow: toNum(ceil) };
}

/** model crashDeepenDrain: a second LP doubles the pool for `deepenSeconds` (hourly pokes, as the model's runFor),
 *  then crashCase with the drain. Returns the ceiling and stated figure at borrow. */
async function deepenThenCrash(ctx, zf, { deepenSeconds = 26 * 3600, repush = true, factor = 1 } = {}) {
  const deep = F.newHolder("deep");
  await F.deposit(ctx, deep, 1, F.amt(ctx, 1, X0 * factor));
  await F.deposit(ctx, deep, 0, F.usd(ctx, Y0 * factor));
  await F.addLiq(ctx, deep, 0, F.amt(ctx, 1, X0 * factor), F.usd(ctx, Y0 * factor));
  const step = deepenSeconds > 3 * 86400 ? 3600 : 600;
  for (let t = 0; t < deepenSeconds; t += step) {
    await F.advance(Math.min(step, deepenSeconds - t));
    await F.pokeAll(ctx);
    if (t % 86400 < step) await (await ctx.credit.pokeCeiling(1)).wait(); // the keeper's daily ratchet update
  }
  return crashCase(ctx, zf, { drain: true, repush, deep });
}

// ---- held crash against an honest borrower -----------------------------------------------------------------------

/** model honestBase + honestCase: bob at H_LT = 2.0 with 5 fETH; the whale crashes by zf and holds until pO follows;
 *  keepers liquidate in mode B; the whale restores P0. The loss is at the restored mid price. */
async function honestCase(ctx, zf, { repush = true, h = 2.0, C = 5 } = {}) {
  const p = 0, ETH = 1;
  const { b: bob, D } = await L.borrowerAt(ctx, "bob", C, h);
  const nv = async () => toNum(await F.sup(ctx, ETH, bob)) * 3000 + toNum(await F.sup(ctx, 0, bob)) - toNum(await F.debt(ctx, 0, bob));
  const nv0 = await nv();
  const s0 = await F.poolState(ctx, p);
  const Z = (BigInt(Math.round(zf * 1e6)) * s0.x) / 1_000_000n;
  await F.whaleSwap(ctx, ctx.w, p, false, Z);
  const target = await F.spotWad(ctx, p);
  const t0 = await F.nowTs();
  const hold = await L.holdAt(ctx, ctx.w, p, target, { band: 40n, step: 360, max: 30 * 3600 });
  let first = null, hFirst = null, liqs = 0, quiet = 0, sold = 0n;
  for (let t = 0; ; t += 360) {
    const before = await F.supShares(ctx, ETH, bob);
    const rc = await (await ctx.acct.keeperStep({ whale: ctx.w, p, target: repush || first === null ? target : 0n, victim: bob, debt: 0, collId: ETH, collIsPool: false, keeper: ctx.keeper, socialise: false })).wait();
    if (await ctx.acct.lastLiqOk()) {
      liqs++; quiet = 0; sold += before - (await F.supShares(ctx, ETH, bob));
      if (first === null) { first = (await F.nowTs()) - t0; hFirst = Number(L.liqEvent(ctx, rc).hAfter) / 1e4; }
    } else if ((await F.health(ctx, bob)).hLt >= 10000n) quiet++;
    if (quiet >= 10 || t > 40 * 3600 || (await ctx.ledger.debtOf(0, bob))[0] === 0n) break;
    await F.advance(360);
  }
  await F.pushTo(ctx, ctx.w, p, P0);
  const loss = nv0 - (await nv());
  return { zf, repush, crashFETH: toNum(Z), drop: 1 - Number(target) / Number(P0), holdH: hold / 3600, firstLiquidationAfterH: first === null ? null : first / 3600,
    liqs, collateralSold: toNum(await ctx.ledger.toAmount(ETH, sold)), borrowerLoss: loss, hAfterFirstLiquidation: hFirst, debt: toNum(D) };
}

// ---- pump and borrow -------------------------------------------------------------------------------------------

/** model pumpCase on the contracts: k in factors, pre-holding H fETH; borrow in the pump's block (instant) or after
 *  holding until pO follows (held). The pumper's fETH and the attacker's are all collateral; every account borrows
 *  the most it can. Then a market maker restores P0 and keepers liquidate. */
async function pumpCase(ctx, kf, Hfeth, held) {
  const p = 0, ETH = 1;
  const atk = F.newHolder("atk");
  if (Hfeth > 0) await F.deposit(ctx, atk, ETH, F.amt(ctx, ETH, Hfeth));
  // the pumper buys with fresh fUSD (its bought fETH is its collateral)
  const pumper = F.newHolder("pump");
  const usd0 = F.usd(ctx, 10_000_000);
  await F.deposit(ctx, pumper, 0, usd0);
  const target = (P0 * BigInt(Math.round(kf * 1e6))) / 1_000_000n;
  const refusals = {};
  let borrowed = 0n, pumperBorrowed = 0n;
  const borrowers = [atk, pumper];
  const tryBorrow = async (a) => {
    const before = borrowed;
    await tryBorrow1(a);
    if (a === pumper) pumperBorrowed += borrowed - before;
  };
  const tryBorrow1 = async (a) => {
    if ((await F.supShares(ctx, ETH, a)) === 0n) return;
    try { await F.setColl(ctx, a, ETH); } catch (e) { const n = /reverted with custom error '(\w+)/.exec(String(e)); refusals[n ? n[1] : "?"] = (refusals[n ? n[1] : "?"] || 0) + 1; return; }
    await (await ctx.credit.pokeCeiling(ETH)).wait();
    const [c, u] = await ctx.credit.ceilings(ETH);
    let cap = (await ctx.credit.borrowCapacity(a)).eqUsd;
    const room = c > u ? c - u : 0n;
    if (room < cap) cap = room;
    if (cap < F.usd(ctx, 50)) { refusals.tooSmall = (refusals.tooSmall || 0) + 1; return; }
    let amtB = cap;
    for (let i = 0; i < 30 && amtB >= F.usd(ctx, 50); i++) {
      try { await F.borrow(ctx, a, 0, amtB); borrowed += amtB; return; } catch (e) {
        const n = (/reverted with custom error '(\w+)/.exec(String(e)) || [null, "?"])[1];
        refusals[n] = (refusals[n] || 0) + 1;
        if (n === "MarketNotCalm" || n === "PriceProtection") return;
        amtB = (amtB * 9n) / 10n;
      }
    }
  };
  if (!held) {
    // the pump and the borrows in ONE block: automine off
    await ethers.provider.send("evm_setAutomine", [false]);
    try {
      const s = await F.poolState(ctx, p);
      const k = s.x * s.y;
      const u1 = BigInt(Math.floor(Math.sqrt(Number((k * target) / WAD))));
      const amtIn = u1 > s.y ? ((u1 - s.y) * BPS) / 9970n : 0n;
      const tx1 = await ctx.acct.whaleSwap(pumper, p, true, amtIn, { gasLimit: 20_000_000 });
      // enable the attacker's collateral beforehand cannot be in the same block for the pumper (it holds no fETH yet):
      // both accounts' borrows are queued in the same block as the pump
      const txs = [];
      for (const a of borrowers) {
        txs.push(await ctx.acct.setCollateral(a, ETH, false, true, true, { gasLimit: 3_000_000 }));
        txs.push(await ctx.acct.borrow(a, 0, F.usd(ctx, 1000), true, { gasLimit: 5_000_000 }));
      }
      await ethers.provider.send("evm_mine", []);
      const r1 = await ethers.provider.getTransactionReceipt(tx1.hash);
      if (r1.status !== 1) throw new Error("pump failed");
      for (let i = 1; i < txs.length; i += 2) {
        const r = await ethers.provider.getTransactionReceipt(txs[i].hash);
        if (r.status === 1) { borrowed += F.usd(ctx, 1000); if (i === 3) pumperBorrowed += F.usd(ctx, 1000); }
        else {
          let name = "?";
          try { await ctx.acct.borrow.staticCall(borrowers[(i - 1) / 2], 0, F.usd(ctx, 1000), true); } catch (e) { name = (/custom error '(\w+)/.exec(String(e)) || [null, "?"])[1]; }
          refusals[name] = (refusals[name] || 0) + 1;
        }
      }
    } finally { await ethers.provider.send("evm_setAutomine", [true]); }
  } else {
    await F.pushTo(ctx, pumper, p, target);
    await L.holdAt(ctx, pumper, p, target, { band: 40n, step: 600, max: 30 * 3600 });
    for (const a of borrowers) await tryBorrow(a);
  }
  // fUSD the pump cost: what left the pumper's balance, not counting the fUSD it borrowed in place
  const pumpCost = toNum(usd0 - ((await F.sup(ctx, 0, pumper)) - pumperBorrowed));
  // restore P0 with a market maker and liquidate every borrower
  const mm = ctx.w;
  await F.pushTo(ctx, mm, p, P0);
  await L.holdAt(ctx, mm, p, P0, { band: 40n, step: 600, max: 30 * 3600 });
  let shortfall = 0n;
  for (const a of borrowers) {
    if ((await ctx.ledger.debtOf(0, a))[0] === 0n) continue;
    const lr = await keeperLoop(ctx, a, p, P0, { maxSeconds: 12 * 3600, quietSteps: 6 });
    shortfall += lr.socialised.total;
  }
  // attacker P&L (walk away with the borrowed fUSD; the pump money and the pre-held fETH are lost) or keep and sell
  const pnlWalk = toNum(borrowed) - pumpCost - ex0(Hfeth);
  let coll = 0;
  for (const a of borrowers) coll += toNum(await F.sup(ctx, ETH, a));
  const pnlKeep = ex0(coll) - pumpCost - ex0(Hfeth);
  return { k: kf, H: Hfeth, held, borrowed: toNum(borrowed), pumpCost, attackerPnL: Math.max(pnlWalk, pnlKeep), badDebt: toNum(shortfall), refusals };
}

// ---- the savers' loss search ------------------------------------------------------------------------------------

/** Borrow `room` fUSD (or the most health allows) against fresh fETH sized so that CF x V = room (as crashCase). */
async function borrowRoom(ctx, tag, room, { margin = 1.0 } = {}) {
  const S = await RC.snapshot(ctx, []);
  const k = RC.shim(S);
  const { xr, yr } = k.refReserves(0, "bcoll");
  const Vt = (room * 2n * BigInt(Math.round(margin * 1000))) / 1000n;
  if (Vt >= yr) return null;
  const q = (Vt * xr) / (yr - Vt) + 1n;
  const a = F.newHolder(tag);
  await F.deposit(ctx, a, 1, q);
  await F.setColl(ctx, a, 1);
  const cap = (await ctx.credit.borrowCapacity(a)).eqUsd;
  let D = (cap < room ? cap : room) - WAD / 100n;
  if (D < F.usd(ctx, 50)) return null;
  for (let i = 0; i < 6; i++) {
    try { await F.borrow(ctx, a, 0, D); return { a, D, q }; } catch (e) { if (!/CeilingReached|Unhealthy/.test(String(e))) throw e; D = (D * 98n) / 100n; }
  }
  return null;
}

/** One keeper step for every victim (the whale pushes on the first), until no victim has debt or all are quiet. */
async function keeperLoopAll(ctx, victims, p, target, { maxSeconds = 40 * 3600, step = 360, quietSteps = 20 } = {}) {
  const soc = { total: 0n, soc: 0n };
  let t = 0, quiet = 0, liqs = 0;
  for (;;) {
    let live = 0, healthy = 0, first = true;
    for (const v of victims) {
      if ((await ctx.ledger.debtOf(0, v))[0] === 0n) continue;
      live++;
      const rc = await (await ctx.acct.keeperStep({ whale: ctx.w, p, target: first && target ? target : 0n, victim: v, debt: 0, collId: 1, collIsPool: false, keeper: ctx.keeper, socialise: true })).wait();
      first = false;
      if (await ctx.acct.lastLiqOk()) liqs++;
      else if ((await F.health(ctx, v)).hLt >= 10000n) healthy++;
      const s = socialisedOf(ctx, rc);
      soc.total += s.total; soc.soc += s.soc;
    }
    if (first && target) await (await ctx.acct.holdStep(ctx.w, p, target)).wait();
    quiet = live > 0 && healthy === live ? quiet + 1 : 0;
    if (live === 0 || quiet >= quietSteps || t >= maxSeconds) break;
    await F.advance(step);
    t += step;
  }
  return { soc, liqs, t };
}

/**
 * A savers' loss scenario. s: { deepenF, deepenDays, weeks, attackers, honest, drain, zf, repush }.
 * Returns the savers' loss (socialised beyond the reserve), the stated maximum loss read right after each borrow, and
 * the ceilings seen.
 */
async function attack(ctx, s) {
  const p = 0;
  const stated = [], ceilings = [];
  const victims = [];
  let deep = null;
  const c0 = (await ctx.credit.ceilings(1))[0];
  if (s.deepenF > 0) {
    deep = F.newHolder("deep");
    await F.deposit(ctx, deep, 1, F.amt(ctx, 1, X0 * s.deepenF));
    await F.deposit(ctx, deep, 0, F.usd(ctx, Y0 * s.deepenF));
    await F.addLiq(ctx, deep, p, F.amt(ctx, 1, X0 * s.deepenF), F.usd(ctx, Y0 * s.deepenF));
  }
  const runDays = async (days) => {
    const secs = Math.round(days * 86400), step = 3 * 3600;
    for (let t = 0; t < secs; t += step) { await F.advance(Math.min(step, secs - t)); await F.pokeAll(ctx); await (await ctx.credit.pokeCeiling(1)).wait(); }
  };
  const borrowAll = async (tag) => {
    await (await ctx.credit.pokeCeiling(1)).wait();
    const [c, u] = await ctx.credit.ceilings(1);
    ceilings.push({ t: await F.nowTs(), c });
    let room = c > u ? c - u : 0n;
    // honest borrowers first (health 1.4-2.5), then the attackers take the rest
    for (let i = 0; i < (s.honest || 0); i++) {
      const r = await borrowRoom(ctx, `${tag}h${i}`, room / BigInt(2 * (s.honest + 1)), { margin: 1.5 + i * 0.5 });
      if (r) { victims.push(r.a); stated.push(await ctx.credit.statedMaxLoss(0)); }
    }
    for (let i = 0; i < (s.attackers || 1); i++) {
      const [c2, u2] = await ctx.credit.ceilings(1);
      room = c2 > u2 ? c2 - u2 : 0n;
      const r = await borrowRoom(ctx, `${tag}a${i}`, room / BigInt((s.attackers || 1) - i));
      if (r) {
        victims.push(r.a);
        stated.push(await ctx.credit.statedMaxLoss(0));
        // the attacker walks away with the borrowed fUSD
        await (await ctx.acct.exec(ctx.ledger.target, ctx.ledger.interface.encodeFunctionData("transferValue", [0, r.a, ctx.w, r.D]))).wait();
      }
    }
  };
  if (s.deepenDays) await runDays(s.deepenDays);
  await borrowAll("w0");
  for (let w = 1; w <= (s.weeks || 0); w++) { await runDays(7); await borrowAll(`w${w}`); }
  if (s.drain && deep) await F.removeLiq(ctx, deep, p, await ctx.pools.lpOf(p, deep));
  const statedAfterDrain = await ctx.credit.statedMaxLoss(0);
  const s0 = await F.poolState(ctx, p);
  const Z = (BigInt(Math.round(s.zf * 1e6)) * s0.x) / 1_000_000n;
  await F.whaleSwap(ctx, ctx.w, p, false, Z);
  const target = await F.spotWad(ctx, p);
  await L.holdAt(ctx, ctx.w, p, target, { band: 40n, step: 360, max: 40 * 3600 });
  const loop = await keeperLoopAll(ctx, victims, p, s.repush ? target : 0n);
  const maxStated = stated.reduce((m, x) => (x > m ? x : m), 0n);
  return { loss: loop.soc.soc, shortfall: loop.soc.total, stated, maxStated, lastStated: stated[stated.length - 1] ?? 0n, statedAfterDrain,
    drop: 1 - Number(target) / Number(P0), c0, ceilings, victims: victims.length, liqs: loop.liqs };
}

module.exports = { designWorld, keeperLoop, keeperLoopAll, crashCase, deepenThenCrash, honestCase, pumpCase, attack, borrowRoom, socialisedOf, buyExactX, toNum, ex0, P0 };
