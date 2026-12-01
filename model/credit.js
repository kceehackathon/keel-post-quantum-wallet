"use strict";
// KeelCredit model (ARCHITECTURE 5.6, 8.3, 8.5, 8.6, 8.8): exit value at reference reserves, health (H_CF at the
// borrow reference, H_LT at the liquidation reference), borrow checks in order, collateral and volatile-debt
// ceilings with conservative attribution (D17, D18), utilisation cap and buffer on projected cash (D16),
// liquidation eligibility and sizing to health 1.10 (D60), modes A and B, dust rule (D70), socialise (D44).
const { WAD, BPS, INF, fail, min, max, abs, mulDiv, mulDivUp, sqrt, expWad, lnWad } = require("./math");
const LN_1_25 = lnWad(125n * 10n ** 16n);

const LIQ_DELAY = 1800, CALM_BPS = 200n, TARGET_BPS = 11000n, MAX_SEIZE_BPS = 2500n;
const MIN_DISC = 200n, MAX_DISC = 1000n, SLIPPAGE_BPS = 300n, KEEPER_BPS = 100n;

const credit = {
  _cr() { return this.s.credit; },
  collOn(h, a) { const c = this.s.coll[h]; return !!c && !!c.assets[a]; },
  lpCollOn(h, p) { const c = this.s.coll[h]; return !!c && !!c.pools[p]; },
  _collRow(h) {
    if (!this.s.coll[h]) this.s.coll[h] = { assets: this.s.markets.map(() => false), pools: this.s.pools.map(() => false) };
    return this.s.coll[h];
  },

  // ---- reference reserves and exit value ---------------------------------------------------------------------
  /** kind: "bcoll" (borrow ref, collateral), "bdebt" (borrow ref, debt), "liq" (liquidation ref) */
  refReserves(p, kind) {
    const o = this.oracle(p);
    let pr, kr;
    if (kind === "liq") { pr = o.pO; kr = min(o.kNow, o.k6h); }
    else { pr = kind === "bcoll" ? min(o.spot, o.pO) : max(o.spot, o.pO); kr = min(o.kNow, o.kMin24); }
    return { xr: sqrt((kr * WAD) / pr), yr: sqrt((kr * pr) / WAD), pr, kr, o };
  },
  exitV(p, q, kind) { if (q === 0n) return 0n; const { xr, yr } = this.refReserves(p, kind); return mulDiv(yr, q, xr + q); },
  exitC(p, q, kind) { if (q === 0n) return 0n; const { xr, yr } = this.refReserves(p, kind); return q >= xr ? INF : mulDivUp(yr, q, xr - q); },
  exitVLP(p, lp, kind) {
    const P = this.pool(p); if (lp === 0n || P.L === 0n) return 0n;
    const { yr } = this.refReserves(p, kind);
    return mulDiv(yr * lp, 2n * P.L - lp, P.L * P.L);
  },
  /** value of collateral asset a amount q / cost of debt q at a reference ("b" or "liq") */
  collValue(a, q, ref) { return a === 0 ? q : this.exitV(this.poolOf(a), q, ref === "liq" ? "liq" : "bcoll"); },
  debtCost(a, q, ref) { return a === 0 ? q : this.exitC(this.poolOf(a), q, ref === "liq" ? "liq" : "bdebt"); },

  /** sums at a reference: cf = Σ CF·V (bps-weighted), lt = Σ LT·V, D = Σ C */
  _sums(h, ref) {
    let cf = 0n, lt = 0n, D = 0n, Vsum = 0n;
    this.s.markets.forEach((m, a) => {
      if (this.collOn(h, a)) {
        const q = this.supplyOf(h, a);
        if (q > 0n) { const V = this.collValue(a, q, ref); Vsum += V; cf += BigInt(m.p.cfBps) * V; lt += BigInt(m.p.ltBps) * V; }
      }
      const d = this.debtOf(h, a);
      if (d > 0n) { const C = this.debtCost(a, d, ref); D = D >= INF || C >= INF ? INF : D + C; }
    });
    this.s.pools.forEach((P, p) => {
      if (this.lpCollOn(h, p)) {
        const u = this.lpOf(p, h);
        if (u > 0n) { const V = this.exitVLP(p, u, ref === "liq" ? "liq" : "bcoll"); Vsum += V; cf += P.lpCfBps * V; lt += P.lpLtBps * V; }
      }
    });
    return { cf, lt, D, V: Vsum };
  },
  health(h) {
    const b = this._sums(h, "b"), l = this._sums(h, "liq");
    const hCf = b.D === 0n ? INF : b.D >= INF ? 0n : b.cf / b.D;
    const hLt = l.D === 0n ? INF : l.D >= INF ? 0n : l.lt / l.D;
    const canBorrow = b.D >= INF ? 0n : b.cf / BPS > b.D ? b.cf / BPS - b.D : 0n;
    return { hCfBps: hCf, hLtBps: hLt, canBorrowUsd: canBorrow, debtB: b.D, debtL: l.D, collCfB: b.cf / BPS, collLtL: l.lt / BPS };
  },
  requireHealthAfter(h, minBps) {
    if (minBps > 0n && this.hasDebt(h)) { if (this.health(h).hCfBps < minBps) fail("Unhealthy"); }
    this._refreshSnapshot(h);
  },

  // ---- ceilings ------------------------------------------------------------------------------------------------
  /** collateral ceiling of volatile X in fUSD: ceilingBps x sqrt(kMin24 * pO) (D62) */
  ceilingUsd(a) {
    const p = this.poolOf(a); if (p < 0) return 0n;
    if (this.v2()) return this._ceilNow(a);
    const o = this.oracle(p);
    return mulDiv(BigInt(this.s.markets[a].p.ceilingBps), sqrt((o.kMin24 * o.pO) / WAD), BPS);
  },
  /** v2 raw ceiling: ceilingBps x sqrt(kMin7d x low7d) - the fUSD side at the 7-day minimum depth and price */
  _ceilRaw(a) {
    const o = this.oracle(this.poolOf(a));
    return mulDiv(BigInt(this.s.markets[a].p.ceilingBps), sqrt((o.kMin7d * min(o.low7d, o.pO)) / WAD), BPS);
  },
  /** v2 ratchet: the effective ceiling follows the raw one down at once, and up by at most x1.25 per 7 days */
  _ceilNow(a) {
    const st = this.s.credit.ceil && this.s.credit.ceil[a];
    const raw = this._ceilRaw(a);
    if (!st) return raw;
    const g = expWad((LN_1_25 * BigInt(this.s.now - st.t)) / 604800n);
    const grown = mulDiv(st.v, g, WAD);
    return raw < grown ? raw : grown;
  },
  _initCeil(a) { (this.s.credit.ceil ||= {})[a] = { v: this._ceilRaw(a), t: this.s.now }; },
  _updateCeil(a) { if (this.s.credit.ceil && this.s.credit.ceil[a]) this.s.credit.ceil[a] = { v: this._ceilNow(a), t: this.s.now }; },
  /** volatile-debt ceiling of X in X units: ceilingBps x sqrt(kMin24 / pO) (D18) */
  debtCeilingX(a) {
    const p = this.poolOf(a); if (p < 0) return 0n;
    const o = this.oracle(p);
    if (this.v2()) return mulDiv(BigInt(this.s.markets[a].p.ceilingBps), sqrt((o.kMin7d * WAD) / max(o.high7d, o.pO)), BPS);
    return mulDiv(BigInt(this.s.markets[a].p.ceilingBps), sqrt((o.kMin24 * WAD) / o.pO), BPS);
  },
  /** volatile assets an account's debt is attributed to: every enabled volatile collateral, LP counted in its X */
  _attrMask(h) {
    const mask = this.s.markets.map(() => false);
    this.s.markets.forEach((m, a) => { if (a !== 0 && this.collOn(h, a) && this.supplyOf(h, a) > 0n) mask[a] = true; });
    this.s.pools.forEach((P, p) => { if (this.lpCollOn(h, p) && this.lpOf(p, h) > 0n) mask[P.x] = true; });
    return mask;
  },
  _snapshotOf(h, val, mask) {
    const cr = this._cr(), old = cr.snap[h];
    if (old) old.mask.forEach((on, a) => { if (on) cr.used[a] -= old.val; });
    if (val > 0n) { cr.snap[h] = { val, mask }; mask.forEach((on, a) => { if (on) cr.used[a] += val; }); }
    else delete cr.snap[h];
  },
  _refreshSnapshot(h) {
    const b = this._sums(h, "b");
    this._snapshotOf(h, b.D, this._attrMask(h)); // an infinite buy-back cost (INF) saturates every ceiling
  },
  statedMaxLoss(a) {
    if (a === 0) {
      let s = 0n;
      // v2: the live figure counts debt already outstanding above a ceiling that has since fallen
      this.s.markets.forEach((m, x) => { if (x !== 0 && this.poolOf(x) >= 0) s += this.v2() ? max(this.ceilingUsd(x), this.s.credit.used[x] || 0n) : this.ceilingUsd(x); });
      const r = this.s.markets[0].reserve;
      return s > r ? s - r : 0n;
    }
    const c = this.debtCeilingX(a), r = this.s.markets[a].reserve;
    return c > r ? c - r : 0n;
  },

  // ---- borrow --------------------------------------------------------------------------------------------------
  /** pools involved in an account's credit: enabled collateral, LP, debt assets, plus the asset borrowed */
  _involvedPools(h, extra) {
    const s = new Set();
    this.s.markets.forEach((m, a) => {
      if (a !== 0 && (this.collOn(h, a) && this.supplyOf(h, a) > 0n || this.debtSharesOf(h, a) > 0n || a === extra)) s.add(this.poolOf(a));
    });
    this.s.pools.forEach((P, p) => { if (this.lpCollOn(h, p) && this.lpOf(p, h) > 0n) s.add(p); });
    s.delete(-1);
    return [...s];
  },
  /** linear fUSD value of an asset amount at max(spot, pO) (borrow value, eDebt, min-debt) */
  _usdAtMax(a, q) { if (a === 0) return q; const o = this.oracle(this.poolOf(a)); return mulDivUp(q, max(o.spot, o.pO), WAD); },
  borrow(h, a, amount, by) {
    const m = this.s.markets[a];
    if (!m) fail("UnknownAsset");
    if (amount <= 0n) fail("BadAmount");
    // 1. listed, enabled (fixed at deployment; there is no pause)
    if (!m.p.borrowEnabled) fail("Paused");
    this.s.markets.forEach((_, i) => this.accrue(i));
    this.s.pools.forEach((_, p) => this.poke(p));
    // 2. calm market on every involved pool (D19), warm-up
    for (const p of this._involvedPools(h, a)) {
      const o = this.oracle(p);
      if (!o.warm) fail("PriceProtection");
      if (abs(o.spot - o.pO) * BPS > CALM_BPS * o.pO) fail("MarketNotCalm");
    }
    // effects are applied tentatively (apply() rolls back on any failure)
    const beforeD = this.debtOf(h, a);
    const mkt = this.mk(a);
    const debtValBefore = mulDiv(mkt.D, mkt.B, 10n ** 27n);
    this.ledgerBorrow(a, h, amount);
    // 3. minimum debt
    if (this._usdAtMax(a, this.debtOf(h, a)) < this.usd(50)) fail("BadAmount");
    // 4. health at the borrow reference
    const hh = this.health(h);
    if (hh.hCfBps < (by === "E" ? 20000n : 10000n)) fail("Unhealthy");
    // 5. E: wallet-key debt stock
    if (by === "E") this.adjustEDebt(h, this._usdAtMax(a, amount), 0n);
    // 6. collateral ceilings (whole debt attributed to every enabled volatile collateral)
    this._refreshSnapshot(h);
    this.s.markets.forEach((mm, x) => {
      if (x !== 0 && this._cr().snap[h] && this._cr().snap[h].mask[x] && this._cr().used[x] > this.ceilingUsd(x)) fail("CeilingReached");
    });
    // 7. volatile-debt ceiling
    if (a !== 0) { const mk2 = this.mk(a); if (mulDivUp(mk2.D, mk2.B, 10n ** 27n) > this.debtCeilingX(a)) fail("CeilingReached"); }
    // 8. U cap and buffer on projected cash (cash - amount)
    const cash = m.cash;
    if (cash < amount) fail("UtilisationCap");
    const pc = cash - amount, dv = debtValBefore + amount;
    if (dv * BPS > BigInt(m.p.borrowCapUBps) * (pc + dv)) fail("UtilisationCap");
    if (pc * BPS < BigInt(m.p.bufferBps) * this.poolOwnedSupply(a)) fail("UtilisationCap");
    this.emit("Borrowed", { account: h, asset: a, amount, by, debtBefore: beforeD });
  },
  repay(h, a, amount) {
    this.accrue(a);
    const repaid = this.ledgerRepay(a, h, h, amount);
    this.adjustEDebt(h, 0n, this._usdAtMax(a, repaid));
    this.requireHealthAfter(h, 0n);
    return repaid;
  },
  setCollateral(h, ref, on, by) {
    const c = this._collRow(h);
    if (ref.isPool) c.pools[ref.id] = on; else c.assets[ref.id] = on;
    if (!on && this.hasDebt(h)) this.requireHealthAfter(h, by === "E" ? 20000n : 10000n);
    else this._refreshSnapshot(h);
  },

  // ---- liquidation ---------------------------------------------------------------------------------------------
  noteUnhealthy(h) {
    const cr = this._cr();
    const un = this.hasDebt(h) && this.health(h).hLtBps < 10000n;
    if (un) { if (!cr.noted[h]) cr.noted[h] = this.s.now; } else delete cr.noted[h];
    return un;
  },
  /**
   * liquidate(liquidator, account, debtAsset, coll {id,isPool}, maxRepay, mode, caller): the pool sale (mode "B")
   * only. Mode "A" (repay-and-take from the liquidator's own balance) and liquidator mode were deleted
   * (FORMAL_SAFETY C2): any other mode fails Deleted.
   * Sizing (8.6): r = (1.10 Dv - Cv) / (1.10 - LT_c (1 + d)), clamped to [0, debt], <= maxRepay, <= value of 25% of
   * the collateral (lifted below 100 fUSD of remaining collateral value), whole debt if total debt < 100 fUSD.
   */
  liquidate(liquidator, h, a, coll, maxRepay, mode, caller) {
    if (mode !== undefined && mode !== null && mode !== "B") fail("Deleted");
    const cr = this._cr();
    this.s.markets.forEach((_, i) => this.accrue(i));
    this.s.pools.forEach((_, p) => this.poke(p));
    if (!cr.noted[h] || cr.noted[h] > this.s.now - LIQ_DELAY) fail("NotLiquidatable");
    const H = this.health(h);
    if (H.hLtBps >= 10000n) fail("NotLiquidatable");
    if (this.debtSharesOf(h, a) === 0n) fail("BadAmount");
    if (coll.isPool ? !this.lpCollOn(h, coll.id) : !this.collOn(h, coll.id)) fail("BadAmount");
    const l = this._sums(h, "liq");
    const Dv = l.D, CvBps = l.lt; // Cv in bps-weighted units
    const ltC = coll.isPool ? this.pool(coll.id).lpLtBps : BigInt(this.s.markets[coll.id].p.ltBps);
    const dBps = 130n; // pool fee 0.30% + keeper fee 1%
    // value terms in fUSD at pO (marginal)
    const debtAmt = this.debtOf(h, a);
    const debtUsd = this._usdAtPO(a, debtAmt);
    const collAmt = coll.isPool ? this.lpOf(coll.id, h) : this.supplyOf(h, coll.id);
    if (collAmt === 0n) fail("BadAmount");
    const unitUsd = (q) => (coll.isPool ? this._lpUsdAtPO(coll.id, q) : this._usdAtPO(coll.id, q));
    const collUsd = unitUsd(collAmt);
    const collRefV = coll.isPool ? this.exitVLP(coll.id, collAmt, "liq") : this.collValue(coll.id, collAmt, "liq");
    const dust = collRefV < this.usd(100);
    let r;
    if (Dv < this.usd(100)) r = debtUsd;
    else {
      const num = TARGET_BPS * Dv - CvBps;
      const den = TARGET_BPS - (ltC * (BPS + dBps)) / BPS;
      r = num <= 0n ? 0n : mulDivUp(num, 1n, den);
    }
    r = min(r, debtUsd);
    if (maxRepay !== undefined && maxRepay !== null) r = min(r, maxRepay);
    if (!dust) r = min(r, (collUsd * MAX_SEIZE_BPS) / BPS);
    if (r === 0n) fail("BadAmount");
    // collateral to seize: worth r (1 + d) at pO, capped at the collateral (all of it under the dust rule)
    const seizeUsd = mulDivUp(r, BPS + dBps, BPS);
    let q = coll.isPool ? this._lpForUsd(coll.id, seizeUsd) : this._amtForUsd(coll.id, seizeUsd);
    if (dust || q > collAmt) q = collAmt;
    const res = { r, q, dBps, mode: "B", dust, hBefore: H.hLtBps };
    const repayAsset = a;
    {
      // pool sale: proceeds credited to the borrower in the debt asset
      let proceeds = 0n;
      if (coll.isPool) {
        const P = this.pool(coll.id);
        const u = this.liquidationUnwind(h, coll.id, q);
        // the X leg is sold for fUSD (debt fUSD), the fUSD leg is used directly
        if (a === 0) { proceeds = u.amountU + (u.amountX > 0n ? this._liqSale(h, coll.id, true, u.amountX) : 0n); }
        else if (a === P.x) { proceeds = u.amountX + (u.amountU > 0n ? this._liqSale(h, coll.id, false, u.amountU) : 0n); }
        else fail("UnknownAsset");
      } else if (coll.id === a) proceeds = q;
      else if (a === 0) proceeds = this._liqSale(h, this.poolOf(coll.id), true, q);
      else if (coll.id === 0) proceeds = this._liqSale(h, this.poolOf(a), false, q);
      else fail("UnknownAsset"); // X1 collateral for X2 debt: two hops, not modelled (see index.js A9)
      const feeUsd = max((r * KEEPER_BPS) / BPS, this.usd(1) / 2n);
      let fee = min(this._amtForUsd(repayAsset, feeUsd), proceeds);
      const cap = dust ? debtAmt : min(this._amtForUsd(a, r), debtAmt);
      const repaid = this.ledgerRepay(a, h, h, min(cap, proceeds - fee));
      if (fee > 0n) {
        if (this.s.accounts[caller] && this.s.accounts[caller].opened) this.transferValue(repayAsset, h, caller, fee);
        else this.withdrawTo(repayAsset, h, caller, fee);
      }
      res.proceeds = proceeds; res.fee = fee; res.repaid = repaid;
    }
    this.adjustEDebt(h, 0n, this._usdAtPO(a, res.repaid));
    this._refreshSnapshot(h);
    const H2 = this.health(h);
    res.hAfter = H2.hLtBps;
    if (H2.hLtBps >= 10000n) delete cr.noted[h];
    this.emit("Liquidated", { account: h, liquidator, ...res });
    return res;
  },
  _liqSale(h, p, sellX, amountIn) {
    const { xr, yr } = this.refReserves(p, "liq");
    const P = this.pool(p);
    const eff = (amountIn * (BPS - P.feeBps)) / BPS;
    // quote at the liquidation reference (sellX: X in for fUSD; else fUSD in for X)
    const quote = sellX ? mulDiv(yr, eff, xr + eff) : mulDiv(xr, eff, yr + eff);
    const minOut = mulDiv(quote, BPS - SLIPPAGE_BPS, BPS);
    return this.poolSwap(h, p, !sellX, amountIn, minOut, "LIQUIDATION").amountOut;
  },
  _usdAtPO(a, q) { if (a === 0) return q; const o = this.oracle(this.poolOf(a)); return mulDiv(q, o.pO, WAD); },
  _amtForUsd(a, usd) { if (a === 0) return usd; const o = this.oracle(this.poolOf(a)); return mulDivUp(usd, WAD, o.pO); },
  _lpUsdAtPO(p, units) { return this.lpValue(p, units, this.oracle(p).pO); },
  _lpForUsd(p, usd) { const P = this.pool(p); const tot = this._lpUsdAtPO(p, P.L); return tot === 0n ? 0n : mulDivUp(usd, P.L, tot); },
  socialise(h, a) {
    if (this.debtSharesOf(h, a) === 0n) fail("BadAmount");
    let any = false;
    this.s.markets.forEach((m, x) => { if (this.collOn(h, x) && this.sharesOf(h, x) > 0n) any = true; });
    this.s.pools.forEach((P, p) => { if (this.lpCollOn(h, p) && this.lpOf(p, h) > 0n) any = true; });
    if (any) fail("StillCollateralised");
    const r = this.ledgerSocialise(a, h);
    this.onLoss(a);
    this._refreshSnapshot(h);
    delete this._cr().noted[h];
    return r;
  },
};

module.exports = { credit };
