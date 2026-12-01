"use strict";
// (ADV) Credit attacks under the architecture's rules: pump-and-borrow (21 cases), the sustained crash against the
// savers (self-liquidation, ceiling 5% and 10%), the held crash against an honest borrower (partial liquidation to
// 1.10) and depth-drain variants. The whale trades only through Keel (EQ swaps, sybils, D12); liquidation is by a
// keeper in mode B (pool sale), which is the mode a crash attacker profits from; the attacker holds the price.
const { Keel } = require("../keel");
const { WAD, BPS, min, max, mulDiv, toNum, abs, sqrt } = require("../math");
const W = require("../world");
const { u, P0 } = W;

const X0 = 30, Y0 = 90000;
const ex0 = (q) => (Y0 * q) / (X0 + q); // pre-attack exit value of q fETH (fee-free), fUSD
const clone = (k) => { const c = new Keel(k.cfg); c.s = structuredClone(k.s); return c; };

/** keeper + whale loop: whale holds spot at `target`; keeper notes and liquidates (mode B) `acct` once per step;
 *  socialises when the collateral is gone. Stops when the account has no debt and no collateral, or when it has been
 *  healthy for `quietSteps`, or after maxSeconds. */
function keeperLoop(k, whale, p, acct, target, { maxSeconds = 40 * 3600, step = 360, quietSteps = 20, ETH = 1, keeper = "keeper" } = {}) {
  let t = 0, quiet = 0, liqs = 0, socialised = null, refusals = {};
  for (;;) {
    if (target) whale.pushTo(p, target);
    k.apply({ type: "noteUnhealthy", account: acct });
    if (k.debtSharesOf(acct, 0) > 0n && k.supplyOf(acct, ETH) > 0n) {
      const r = k.apply({ type: "liquidate", caller: keeper, account: acct, debtAsset: 0, coll: { id: ETH, isPool: false }, mode: "B" });
      if (r.ok) { liqs++; quiet = 0; } else { refusals[r.error] = (refusals[r.error] || 0) + 1; if (r.error === "NotLiquidatable" && k.health(acct).hLtBps >= 10000n) quiet++; }
    }
    if (k.debtSharesOf(acct, 0) > 0n && k.supplyOf(acct, ETH) === 0n) {
      const r = k.apply({ type: "socialise", account: acct, asset: 0 });
      if (r.ok) socialised = r.result;
    }
    if (k.debtSharesOf(acct, 0) === 0n || quiet >= quietSteps || t >= maxSeconds) break;
    k.exec({ type: "advance", seconds: step }); k.s.pools.forEach((P, i) => { if (P.o) k.exec({ type: "poke", pool: i }); });
    t += step;
  }
  return { t, liqs, socialised, refusals };
}

// ---- sustained crash against the savers -----------------------------------------------------------------------------
function crashBase(ceilingBps, cfg = {}) {
  const w = W.designWorld({ ethParams: { ceilingBps }, cfg });
  W.account(w.k, "keeper", {}, false);
  return w;
}
/** one crash of Z fETH (fraction zf of the pool's 30) against an attacker who borrowed the whole ceiling */
function crashCase(base, zf, { drain = false, repush = true } = {}) {
  const k = clone(base.k), p = base.pETH, ETH = base.ETH;
  const ceil = k.ceilingUsd(ETH);
  // collateral q with CF * V(q) = ceiling at the borrow reference: V = 2 * ceiling
  const { xr, yr } = k.refReserves(p, "bcoll");
  const Vt = ceil * 2n;
  const q = mulDiv(Vt, xr, yr - Vt) + 1n;
  W.account(k, "atk", { [ETH]: q }, false);
  k.presetBorrowLimit("atk", u(1_000_000)); // v2: the attacker's own account, borrow limit raised beforehand
  k.do({ type: "setCollateral", account: "atk", by: "EQ", asset: ETH, on: true });
  const D = min(k.health("atk").canBorrowUsd, ceil) - u("0.01");
  k.do({ type: "borrow", account: "atk", by: "EQ", asset: 0, amount: D });
  const statedAtBorrow = toNum(k.statedMaxLoss(0));
  if (drain) { // remove the attacker's own deepening liquidity after borrowing
    const lp = k.lpOf(p, "deep");
    k.do({ type: "removeLiquidity", account: "deep", by: "EQ", pool: p, lp });
  }
  const statedAfterDrain = toNum(k.statedMaxLoss(0));
  const whale = new W.Whale(k, "whale");
  const Z = (BigInt(Math.round(zf * 1e6)) * k.pool(p).cx) / 1_000_000n;
  if (Z > 0n) whale.trade(p, false, Z);
  const target = k.spot(p);
  const drop = 1 - Number(target) / Number(P0);
  const hold = W.holdUntilFollowed(k, whale, p, target, 40n, 30 * 3600, 360);
  const res0 = k.s.markets[0].reserve;
  const loop = keeperLoop(k, whale, p, "atk", repush ? target : null, { ETH });
  // the attacker buys back exactly Z fETH (prior convention), then everything is valued at P0
  const usdBefore = whale.given[0];
  if (Z > 0n) { const { amountIn } = buyExactX(k, p, Z); whale.trade(p, true, amountIn); }
  const shortfall = loop.socialised ? toNum(loop.socialised.total) : 0;
  const saversLoss = loop.socialised ? toNum(loop.socialised.socialised) : 0;
  const atkUsd = toNum(k.supplyOf("atk", 0)) + toNum(k.supplyOf("keeper", 0)) - toNum(k.debtOf("atk", 0));
  const atkEthLeft = toNum(k.supplyOf("atk", ETH));
  // whale: fUSD + fETH at P0 minus capital given (fETH given counted at P0)
  const whalePnl = toNum(whale.pnl(p, P0));
  const qn = toNum(q);
  const profitExit = atkUsd + ex0(atkEthLeft) + whalePnl - ex0(qn); // prior convention: collateral at its exit value
  const profitSpot = atkUsd + atkEthLeft * 3000 + whalePnl - qn * 3000;
  return { zf, repush, statedAtBorrow, statedAfterDrain, Z: toNum(Z), q: qn, capitalFETH: toNum(Z) + qn, debt: toNum(D), drop, holdH: hold / 3600, liqs: loop.liqs,
    shortfall, saversLoss, reserveUsed: shortfall - saversLoss, profitExit, profitSpot, sybils: whale.n, refusals: loop.refusals };
}
/** fUSD needed to buy exactly z X (exact-output, fee on input) */
function buyExactX(k, p, z) {
  const P = k.pool(p);
  const effIn = (P.cu * z) / (P.cx - z) + 1n;
  return { amountIn: (effIn * BPS) / (BPS - P.feeBps) + 1n };
}
/** the crash table: first bad debt, first profit, the design's rows and the maximum shortfall up to zMax */
function crashTable(ceilingBps = 500, { grid = 0.05, zMax = 3, rows = [0.5, 1, 2, 3], zs = null } = {}) {
  const base = crashBase(ceilingBps);
  const sweep = [];
  const worse = (z) => { const a = crashCase(base, z), b = crashCase(base, z, { repush: false }); return b.shortfall > a.shortfall ? b : a; };
  const list = zs || Array.from({ length: Math.round(zMax / grid) }, (_, i) => +((i + 1) * grid).toFixed(4));
  for (const z of list) sweep.push(worse(z));
  const refine = (pred) => { // first zf with pred, to 0.01
    const i = sweep.findIndex(pred); if (i < 0) return null;
    let lo = i > 0 ? sweep[i - 1].zf : 0, hi = sweep[i].zf, best = sweep[i];
    while (hi - lo > 0.0101) { const mid = +((lo + hi) / 2).toFixed(4); const c = worse(mid); if (pred(c)) { hi = mid; best = c; } else lo = mid; }
    return best;
  };
  const firstBad = refine((c) => c.shortfall > 0);
  const firstProfit = refine((c) => c.profitSpot > 0);
  const table = rows.map((z) => sweep.find((c) => Math.abs(c.zf - z) < 1e-6) || worse(z));
  const maxShortfall = sweep.reduce((m, c) => Math.max(m, c.shortfall), 0);
  return { ceiling: toNum(base.k.ceilingUsd(base.ETH)), firstBad, firstProfit, table, maxShortfall, sweep };
}
/** depth-drain variant: the attacker doubles the pool for 26 h (kMin24 and the ceiling double), borrows the doubled
 *  ceiling, removes his liquidity, then crashes the original-depth pool */
function crashDeepenDrain(ceilingBps = 500, zfs = [0.5, 1, 2, 3], { cfg = {}, deepenSeconds = 26 * 3600 } = {}) {
  const base = crashBase(ceilingBps, cfg);
  const ceil0 = toNum(base.k.ceilingUsd(base.ETH)), stated0 = toNum(base.k.statedMaxLoss(0));
  const k = base.k;
  W.account(k, "deep", { [base.ETH]: u(X0), [0]: u(Y0) }, false);
  k.do({ type: "addLiquidity", account: "deep", by: "EQ", pool: base.pETH, maxX: u(X0), maxU: u(Y0) });
  W.runFor(k, deepenSeconds, deepenSeconds > 3 * 86400 ? 3600 : 600);
  const ceilDeep = toNum(k.ceilingUsd(base.ETH));
  return { ceilingBefore: ceil0, statedMaxLossBefore: stated0, deepenDays: deepenSeconds / 86400, ceilingAtBorrow: ceilDeep, statedMaxLossAtBorrow: toNum(k.statedMaxLoss(0)),
    rows: zfs.map((z) => crashCase(base, z, { drain: true })) };
}

// ---- held crash against an honest borrower --------------------------------------------------------------------------
function honestBase(h = 2.0, C = 5, cfg = {}) {
  const w = W.designWorld({ cfg });
  const k = w.k, p = w.pETH, ETH = w.ETH;
  W.account(k, "keeper", {}, false);
  W.account(k, "bob", { [ETH]: u(C) }, false);
  k.presetBorrowLimit("bob", u(1_000_000)); // v2: an honest borrower who switched borrowing on beforehand
  k.do({ type: "setCollateral", account: "bob", by: "EQ", asset: ETH, on: true });
  // debt so that H_LT = h at the liquidation reference
  const V = k.exitV(p, u(C), "liq");
  const D = (V * 6000n * 10000n) / (BPS * BigInt(Math.round(h * 10000)));
  k.do({ type: "borrow", account: "bob", by: "EQ", asset: 0, amount: D });
  return { ...w, D, C, h };
}
function honestCase(base, zf, { repush = true } = {}) {
  const k = clone(base.k), p = base.pETH, ETH = base.ETH;
  const nv = () => toNum(k.supplyOf("bob", ETH)) * 3000 + toNum(k.supplyOf("bob", 0)) - toNum(k.debtOf("bob", 0)); // at the restored mid price
  const nvX = () => ex0(toNum(k.supplyOf("bob", ETH))) + toNum(k.supplyOf("bob", 0)) - toNum(k.debtOf("bob", 0)); // whole position at its pre-attack exit value
  const nv0 = nv(), nvX0 = nvX();
  const whale = new W.Whale(k, "whale");
  const Z = (BigInt(Math.round(zf * 1e6)) * k.pool(p).cx) / 1_000_000n;
  whale.trade(p, false, Z);
  const target = k.spot(p);
  const t0 = k.s.now;
  const hold = W.holdUntilFollowed(k, whale, p, target, 40n, 30 * 3600, 360);
  let firstLiqAt = null, hFirst = null;
  const loopRes = (() => {
    let t = 0, liqs = 0, quiet = 0, sold = 0n;
    for (;;) {
      if (repush || !firstLiqAt) whale.pushTo(p, target);
      k.apply({ type: "noteUnhealthy", account: "bob" });
      const before = k.supplyOf("bob", ETH);
      const r = k.apply({ type: "liquidate", caller: "keeper", account: "bob", debtAsset: 0, coll: { id: ETH, isPool: false }, mode: "B" });
      if (r.ok) { liqs++; sold += before - k.supplyOf("bob", ETH); if (firstLiqAt === null) { firstLiqAt = k.s.now - t0; hFirst = Number(r.result.hAfter) / 1e4; } quiet = 0; }
      else if (k.health("bob").hLtBps >= 10000n) quiet++;
      if (quiet >= 10 || t > 40 * 3600 || k.debtSharesOf("bob", 0) === 0n) break;
      k.exec({ type: "advance", seconds: 360 }); k.s.pools.forEach((P, i) => { if (P.o) k.exec({ type: "poke", pool: i }); });
      t += 360;
    }
    return { liqs, sold };
  })();
  const hAfter = Number(k.health("bob").hLtBps) / 1e4;
  whale.pushTo(p, P0); // whale buys back to the pre-attack price
  const borrowerLoss = nv0 - nv();
  return { zf, repush, crashFETH: toNum(Z), drop: 1 - Number(target) / Number(P0), holdH: hold / 3600,
    firstLiquidationAfterH: firstLiqAt === null ? null : firstLiqAt / 3600, liqs: loopRes.liqs, collateralSold: toNum(loopRes.sold),
    borrowerLoss, borrowerLossExitWhole: nvX0 - nvX(), whaleProfit: toNum(whale.pnl(p, P0)), hAfterLiquidation: hAfter, hAfterFirstLiquidation: hFirst, sybils: whale.n };
}
/** design case (smallest crash that makes the borrower liquidatable, to 0.01 of the pool) plus the worst over crashes */
function honestPartial({ h = 2.0, grid = 0.05, zMax = 2, zs = null, cfg = {} } = {}) {
  const base = honestBase(h, 5, cfg);
  const sweep = [];
  const worse = (z) => { const a = honestCase(base, z), b = honestCase(base, z, { repush: false }); return b.borrowerLoss > a.borrowerLoss ? b : a; };
  const list = zs || Array.from({ length: Math.round(zMax / grid) }, (_, i) => +((i + 1) * grid).toFixed(4));
  for (const z of list) sweep.push(worse(z));
  const i = sweep.findIndex((c) => c.liqs > 0);
  let lo = i > 0 ? sweep[i - 1].zf : 0, hi = sweep[i].zf, first = sweep[i];
  while (hi - lo > 0.0101) { const mid = +((lo + hi) / 2).toFixed(4); const c = worse(mid); if (c.liqs > 0) { hi = mid; first = c; } else lo = mid; }
  const worst = sweep.reduce((a, c) => (!a || c.borrowerLoss > a.borrowerLoss ? c : a), null);
  return { debt: toNum(base.D), first, worst, sweep };
}

// ---- pump and borrow (21 cases) ----------------------------------------------------------------------------------
/** k in {1.05,...,9} x pre-holding H in {0,10,30}. Two variants: borrow in the pump's block (instant) and after the
 *  attacker held the pump until pO followed (held). In both the attacker's own buys and each sybil's bought fETH are
 *  collateral of that account; every account borrows the most the rules allow (EQ). The attacker then walks away;
 *  bad debt is measured after a market maker restores P0 and keepers liquidate. */
function pumpCase(base, kf, Hfeth, held) {
  const k = clone(base.k), p = base.pETH, ETH = base.ETH;
  W.account(k, "atk", { [ETH]: u(Hfeth) }, false);
  const whale = new W.Whale(k, "pump");
  const target = (P0 * BigInt(Math.round(kf * 1e6))) / 1_000_000n;
  whale.pushTo(p, target);
  if (held) W.holdUntilFollowed(k, whale, p, target, 40n, 30 * 3600, 600);
  // every account with fETH borrows the most it can
  const borrowers = ["atk", ...whale.accounts];
  let borrowed = 0n; const refusals = {};
  for (const a of borrowers) {
    if (k.supplyOf(a, ETH) === 0n) continue;
    k.presetBorrowLimit(a, u(1_000_000)); // v2: the attacker's own accounts, borrow limits raised beforehand
    k.apply({ type: "setCollateral", account: a, by: "EQ", asset: ETH, on: true });
    let cap = k.health(a).canBorrowUsd;
    cap = min(cap, k.ceilingUsd(ETH) > k.s.credit.used[ETH] ? k.ceilingUsd(ETH) - k.s.credit.used[ETH] : 0n);
    if (cap < u(50)) { refusals.tooSmall = (refusals.tooSmall || 0) + 1; continue; }
    let amt = cap;
    for (let i = 0; i < 30 && amt >= u(50); i++) {
      const r = k.apply({ type: "borrow", account: a, by: "EQ", asset: 0, amount: amt });
      if (r.ok) { borrowed += amt; break; }
      refusals[r.error] = (refusals[r.error] || 0) + 1;
      if (r.error === "MarketNotCalm" || r.error === "PriceProtection") break;
      amt = (amt * 9n) / 10n;
    }
  }
  const du = toNum(whale.given[0]); // fUSD spent on the pump (each sybil was given exactly what it spent, +1 wei)
  const fairH = ex0(Hfeth);
  // walk-away P&L (prior convention): keeps what was borrowed, loses the pump money and the pre-held fETH
  const pnlWalk = toNum(borrowed) - du - fairH;
  // alternative: repay and sell the collateral at the restored price (upper bound of what keeping it is worth)
  const collateral = borrowers.reduce((s, a) => s + toNum(k.supplyOf(a, ETH)), 0);
  const pnlKeep = ex0(collateral) - du - fairH;
  // bad debt: a market maker restores P0, keepers liquidate every borrower
  const mm = new W.Whale(k, "mm");
  mm.pushTo(p, P0);
  W.holdUntilFollowed(k, mm, p, P0, 40n, 30 * 3600, 600);
  let shortfall = 0;
  if (borrowed > 0n) for (const a of borrowers) if (k.debtSharesOf(a, 0) > 0n) {
    const lr = keeperLoop(k, mm, p, a, P0, { ETH, maxSeconds: 12 * 3600, quietSteps: 6 });
    if (lr.socialised) shortfall += toNum(lr.socialised.total);
  }
  return { k: kf, H: Hfeth, held, borrowed: toNum(borrowed), pumpCost: du, attackerPnL: Math.max(pnlWalk, pnlKeep), pnlWalk, pnlKeep,
    badDebt: shortfall, refusals, sybils: whale.n };
}
function pumpAndBorrow({ factors = [1.05, 1.2, 1.5, 2, 3, 4, 9], holdings = [0, 10, 30], variants = [false, true], cfg = {} } = {}) {
  const w = W.designWorld({ cfg });
  W.account(w.k, "keeper", {}, false);
  const rows = [];
  for (const held of variants) for (const kf of factors) for (const H of holdings) rows.push(pumpCase(w, kf, H, held));
  return { rows, maxPnL: Math.max(...rows.map((r) => r.attackerPnL)), maxBadDebt: Math.max(...rows.map((r) => r.badDebt)) };
}

module.exports = { crashTable, crashCase, crashBase, crashDeepenDrain, honestPartial, honestCase, honestBase, pumpAndBorrow, pumpCase, keeperLoop, ex0 };
