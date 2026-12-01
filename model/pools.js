"use strict";
// KeelPools model (ARCHITECTURE 5.5, 8.1, 8.4): constant-product curves on supply shares owned by the pool, fold,
// pro-rata LP mint/burn (D43), the oracle (ring of cumulative ln p / ln k, TWAP, speed-limited pO, k6h, 25 hourly
// anchor buckets) and the swap guards (EVERYDAY / STRONG / LIQUIDATION / AGENT). Mixed into Keel.
const { WAD, BPS, fail, min, max, abs, mulDiv, mulDivUp, sqrt, lnWad, lnInt, expWad, expToInt, speedFactor } = require("./math");

const DAY_BUCKETS = 8, OBS_RING = 64, OBS_SPACING = 360, TWAP_WINDOW = 1800, K_WINDOW = 21600, ANCHOR_BUCKETS = 25, WARMUP = 1800;
const MIN_LP_BURN = 1000n;
const E_BAND_BPS = 50n, E_MAX_DEPTH_BPS = 200n, Q_MAX_DEPTH_BPS = 1000n, E_FILL_BPS = 9900n, E_LP_BAND_BPS = 100n;

const pools = {
  ph(p) { return `pool:${p}`; },
  pool(p) { const P = this.s.pools[p]; if (!P) fail("NoLiquidity"); return P; },
  poolOf(asset) { const i = this.s.pools.findIndex((P) => P.x === asset); return i; },
  spot(p) { const P = this.pool(p); return P.cx === 0n ? 0n : mulDiv(P.cu, WAD, P.cx); },

  listPool(x, cfg = {}) {
    const p = this.s.pools.length;
    this.s.pools.push({
      x, cx: 0n, cu: 0n, L: 0n, lp: {}, created: null,
      feeBps: BigInt(cfg.feeBps ?? 30), pfBps: BigInt(cfg.pfBps ?? 5),
      lpCfBps: BigInt(cfg.lpCfBps ?? 6000), lpLtBps: BigInt(cfg.lpLtBps ?? 7000), o: null,
    });
    for (const h in this.s.coll) this.s.coll[h].pools.push(false);
    return p;
  },

  // ---- oracle --------------------------------------------------------------------------------------------------
  _initOracle(P) {
    const spot = mulDiv(P.cu, WAD, P.cx), k = P.cx * P.cu, now = this.s.now;
    const bk = Array(ANCHOR_BUCKETS).fill(null);
    const H = Math.floor(now / 3600);
    bk[H % ANCHOR_BUCKETS] = { stamp: H, minPO: spot, maxPO: spot, minK: k };
    P.o = { lastTs: now, lastBlock: this.s.block, cumP: 0n, cumK: 0n, ring: [{ ts: now, cumP: 0n, cumK: 0n }],
      lastObsTs: now, pO: spot, pOTs: now, twap: spot, k6h: k, bk, warm: false,
      dbk: Array(DAY_BUCKETS).fill(null).map((_, i) => (i === Math.floor(now / 86400) % DAY_BUCKETS ? { stamp: Math.floor(now / 86400), minPO: spot, maxPO: spot, minK: k } : null)),
      peak: spot, floor: spot };
    P.created = now;
  },
  /** the oracle as it would be after a first touch now (pure; copy-on-write) */
  _oracleAt(P) {
    const o0 = P.o, now = this.s.now;
    if (o0.lastBlock === this.s.block) return o0;
    const o = { ...o0, ring: o0.ring, bk: o0.bk.slice(), dbk: o0.dbk.slice(), lastBlock: this.s.block };
    const dt = now - o.lastTs;
    const spot = mulDiv(P.cu, WAD, P.cx), k = P.cx * P.cu;
    if (dt > 0) {
      o.cumP = o.cumP + lnWad(spot) * BigInt(dt);
      o.cumK = o.cumK + lnInt(k) * BigInt(dt);
      o.lastTs = now;
      if (now - o.lastObsTs >= OBS_SPACING) {
        o.ring = o.ring.concat([{ ts: now, cumP: o.cumP, cumK: o.cumK }]);
        if (o.ring.length > OBS_RING) o.ring = o.ring.slice(o.ring.length - OBS_RING);
        o.lastObsTs = now;
      }
    }
    // TWAP: newest observation with ts <= now - 1800
    let obs = null;
    for (let i = o.ring.length - 1; i >= 0; i--) if (o.ring[i].ts <= now - TWAP_WINDOW) { obs = o.ring[i]; break; }
    if (obs && now > obs.ts) {
      o.twap = expWad((o.cumP - obs.cumP) / BigInt(now - obs.ts));
      const f = speedFactor(now - o.pOTs);
      const lo = mulDiv(o.pO, WAD, f), hi = mulDiv(o.pO, f, WAD);
      o.pO = o.twap < lo ? lo : o.twap > hi ? hi : o.twap;
      o.pOTs = now;
      o.warm = true;
    }
    // k6h: newest observation with ts <= now - 6 h, else the oldest
    let ok = null;
    for (let i = o.ring.length - 1; i >= 0; i--) if (o.ring[i].ts <= now - K_WINDOW) { ok = o.ring[i]; break; }
    if (!ok) ok = o.ring[0];
    o.k6h = now > ok.ts ? expToInt((o.cumK - ok.cumK) / BigInt(now - ok.ts)) : k;
    // anchor bucket of this hour
    const H = Math.floor(now / 3600), idx = H % ANCHOR_BUCKETS, b = o.bk[idx];
    if (!b || b.stamp !== H) o.bk[idx] = { stamp: H, minPO: o.pO, maxPO: o.pO, minK: k };
    else o.bk[idx] = { stamp: H, minPO: min(b.minPO, o.pO), maxPO: max(b.maxPO, o.pO), minK: min(b.minK, k) };
    // 7-day anchor (rules v2): 8 daily buckets (current day + previous 7), and the extremes of pO since listing
    const D = Math.floor(now / 86400), di = D % DAY_BUCKETS, db = o.dbk[di];
    if (!db || db.stamp !== D) o.dbk[di] = { stamp: D, minPO: o.pO, maxPO: o.pO, minK: k };
    else o.dbk[di] = { stamp: D, minPO: min(db.minPO, o.pO), maxPO: max(db.maxPO, o.pO), minK: min(db.minK, k) };
    o.peak = max(o.peak, o.pO); o.floor = min(o.floor, o.pO);
    return o;
  },
  /** first touch in a block, before any trade */
  poke(p) {
    const P = this.pool(p);
    if (!P.o) return;
    if (P.o.lastBlock === this.s.block) return;
    P.o = this._oracleAt(P);
    if (this.v2()) this._updateCeil(P.x);
  },
  /** oracle view as of now (no writes): the OracleView struct */
  oracle(p) {
    const P = this.pool(p);
    if (!P.o) fail("NoLiquidity");
    const o = this._oracleAt(P);
    const H = Math.floor(this.s.now / 3600);
    const kNow = P.cx * P.cu, spot = mulDiv(P.cu, WAD, P.cx);
    let low = o.pO, high = o.pO, kMin = kNow;
    for (const b of o.bk) if (b && b.stamp >= H - 24 && b.stamp <= H) {
      low = min(low, b.minPO); high = max(high, b.maxPO); kMin = min(kMin, b.minK);
    }
    const D = Math.floor(this.s.now / 86400);
    let low7 = low, high7 = high, kMin7 = kMin;
    for (const b of o.dbk) if (b && b.stamp >= D - 7 && b.stamp <= D) { low7 = min(low7, b.minPO); high7 = max(high7, b.maxPO); kMin7 = min(kMin7, b.minK); }
    const peak = max(o.peak, o.pO), floor = min(o.floor, o.pO);
    return { spot, twap: o.twap, pO: o.pO, low24: low, high24: high, kNow, k6h: o.k6h, kMin24: kMin,
      low7d: low7, high7d: high7, kMin7d: kMin7, peak, floor,
      // conservative prices (rules v2): X given away is valued at pHi, X received at pLo
      pHi: max(max(spot, o.pO), max(high7, peak)), pLo: min(min(spot, o.pO), low7),
      warm: this.s.now - P.created >= WARMUP };
  },

  // ---- curve maths ---------------------------------------------------------------------------------------------
  quote(p, buyX, amountIn) {
    const P = this.pool(p);
    const eff = (amountIn * (BPS - P.feeBps)) / BPS;
    const rIn = buyX ? P.cu : P.cx, rOut = buyX ? P.cx : P.cu;
    return mulDiv(rOut, eff, rIn + eff);
  },
  /** exact-input amount needed to move spot to `target` (Wad), helper for scenarios */
  amountToPrice(p, target) {
    const P = this.pool(p), k = P.cx * P.cu, f = BPS - P.feeBps;
    const s = this.spot(p);
    if (target > s) { const u1 = sqrt((k * target) / WAD); return { buyX: true, amountIn: u1 > P.cu ? mulDivUp(u1 - P.cu, BPS, f) : 0n }; }
    const x1 = sqrt((k * WAD) / target); return { buyX: false, amountIn: x1 > P.cx ? mulDivUp(x1 - P.cx, BPS, f) : 0n };
  },

  fold(p) {
    const P = this.pool(p);
    if (P.L === 0n) return { fx: 0n, fu: 0n };
    this.accrue(P.x); this.accrue(0);
    const vX = this.supplyOf(this.ph(p), P.x), vU = this.supplyOf(this.ph(p), 0);
    const sX = vX > P.cx ? vX - P.cx : 0n, sU = vU > P.cu ? vU - P.cu : 0n;
    const fx = min(sX, mulDiv(sU, P.cx, P.cu));
    const fu = mulDiv(fx, P.cu, P.cx);
    P.cx += fx; P.cu += fu;
    if (fx > 0n || fu > 0n) this.emit("Folded", { pool: p, fx, fu });
    return { fx, fu };
  },

  // ---- swaps ---------------------------------------------------------------------------------------------------
  /** guarded swap (8.4). mode: EVERYDAY | STRONG | LIQUIDATION | AGENT. Returns { amountOut, notionalUsd, anchorLossUsd } */
  poolSwap(account, p, buyX, amountIn, minOut, mode) {
    const P = this.pool(p);
    if (P.L === 0n || P.cx === 0n) fail("NoLiquidity");
    if (amountIn <= 0n) fail("BadAmount");
    this.poke(p); this.accrue(P.x); this.accrue(0);
    const o = this.oracle(p);
    const inA = buyX ? 0 : P.x, outA = buyX ? P.x : 0;
    const rIn = buyX ? P.cu : P.cx;
    const eff = (amountIn * (BPS - P.feeBps)) / BPS;
    const out = this.quote(p, buyX, amountIn);
    const everyday = mode === "EVERYDAY" || mode === "AGENT";
    if (everyday) {
      if (!o.warm) fail("PriceProtection");
      if (abs(o.spot - o.pO) * BPS > E_BAND_BPS * o.pO) fail("PriceProtection");
      if (amountIn * BPS > E_MAX_DEPTH_BPS * rIn) fail("TooDeep");
    } else if (mode === "STRONG") {
      if (amountIn * BPS > Q_MAX_DEPTH_BPS * rIn) fail("TooDeep");
    }
    const { lo, hi } = this.anchors(o, mode);
    const anchorOut = buyX ? mulDiv(eff, WAD, lo) : mulDiv(eff, hi, WAD);
    if (everyday && out * BPS < E_FILL_BPS * anchorOut) fail("PriceProtection");
    if (out < minOut || out === 0n) fail("InsufficientOutput");
    let anchorLossUsd, notionalUsd;
    if (this.v2()) {
      // fee-inclusive loss against the anchor; notional = the larger leg, X valued at the conservative price pHi
      const gross = buyX ? mulDiv(amountIn, WAD, lo) : mulDiv(amountIn, hi, WAD);
      const l = gross > out ? gross - out : 0n;
      anchorLossUsd = buyX ? mulDivUp(l, lo, WAD) : l;
      notionalUsd = buyX ? amountIn : max(out, mulDivUp(amountIn, o.pHi, WAD)); // a buy loses at most what it pays
    } else {
      const lossOut = anchorOut > out ? anchorOut - out : 0n;
      anchorLossUsd = buyX ? mulDivUp(lossOut, o.low24, WAD) : lossOut;
      notionalUsd = buyX ? amountIn : out;
    }
    // effects: input shares from the account, 0.05% to the input market's reserve, the rest to the pool
    const sharesIn = this.toShares(inA, amountIn, true);
    const feeAmt = (amountIn * P.pfBps) / BPS, toPool = amountIn - feeAmt;
    const poolSh = this.toShares(inA, toPool, true), feeSh = sharesIn - poolSh;
    this._subShares(account, inA, sharesIn);
    this._addShares(this.ph(p), inA, poolSh);
    this.s.markets[inA].reserve += min(feeAmt, this.v(inA, feeSh));
    if (buyX) { P.cu += toPool; P.cx -= out; } else { P.cx += toPool; P.cu -= out; }
    this.moveShares(outA, this.ph(p), account, this.toShares(outA, out, false));
    this.emit("Swapped", { account, pool: p, buyX, amountIn, amountOut: out, mode, anchorLossUsd });
    return { amountOut: out, notionalUsd, anchorLossUsd, anchorOut };
  },

  // ---- liquidity -----------------------------------------------------------------------------------------------
  _lpBandCheck(o, add) {
    if (add && abs(o.spot - o.pO) * BPS > E_BAND_BPS * o.pO) fail("PriceProtection");
    const lo = mulDiv(o.low24, BPS - E_LP_BAND_BPS, BPS), hi = mulDiv(o.high24, BPS + E_LP_BAND_BPS, BPS);
    if (o.spot < lo || o.spot > hi) fail("PriceProtection");
  },
  v2() { return this.cfg.rules === "v2"; },
  /** swap anchors. v1: low24 / high24. v2: the 24 h and 7-day extremes; with cfg.eqAnchor "extreme", strong-key
   *  swaps are measured against the floor / peak of pO since listing */
  anchors(o, mode) {
    // everyday (wallet-key) fills keep the 24 h anchor in v2: their loss is bounded by the notional valued at pHi
    if (!this.v2() || mode === "EVERYDAY" || mode === "AGENT") return { lo: o.low24, hi: o.high24 };
    // strong-key swaps and adds are measured against the floor / peak of pO since listing (default), or against the
    // 24 h and 7-day extremes with cfg.eqAnchor = "7d" (beatable by a manipulation held > 7 days)
    if (this.cfg.eqAnchor !== "7d") return { lo: min(o.floor, o.low24), hi: max(o.peak, o.high24) };
    return { lo: min(o.low24, o.low7d), hi: max(o.high24, o.high7d) };
  },
  /** v2: loss of a liquidity deposit (a X, b fUSD) if the price goes to either anchor: max_q a q + b - 2 sqrt(a b q) */
  _lpAnchorLoss(o, a, b, mode) {
    const { lo, hi } = this.anchors(o, mode);
    let worst = 0n;
    for (const q of [lo, hi]) {
      const l = mulDiv(a, q, WAD) + b - 2n * sqrt(mulDiv(a * b, q, WAD));
      if (l > worst) worst = l;
    }
    return worst + 1n;
  },
  /** price used to value the X leg of a liquidity change for the eSwap bucket (see model/index.js, ambiguity A3) */
  _xLegPrice(o) {
    if (this.v2()) return o.pHi;
    const r = this.cfg.lpNotionalPrice;
    if (r === "spot") return o.spot;
    if (r === "pO") return o.pO;
    return max(max(o.spot, o.pO), o.high24); // default: D10's valuation rule
  },
  firstMint(account, p, ax, au) {
    const P = this.pool(p);
    if (P.L !== 0n) fail("BadAmount");
    this.accrue(P.x); this.accrue(0);
    const lp = sqrt(ax * au);
    if (lp <= MIN_LP_BURN) fail("BadAmount");
    this.moveShares(P.x, account, this.ph(p), this.toShares(P.x, ax, true));
    this.moveShares(0, account, this.ph(p), this.toShares(0, au, true));
    P.cx = ax; P.cu = au; P.L = lp;
    P.lp.DEAD = MIN_LP_BURN; P.lp[account] = (P.lp[account] || 0n) + lp - MIN_LP_BURN;
    this._initOracle(P);
    if (this.v2()) this._initCeil(P.x);
    this.emit("LiquidityChanged", { account, pool: p, add: true, lp: lp - MIN_LP_BURN, amountX: ax, amountU: au });
    return lp - MIN_LP_BURN;
  },
  addLiquidity(account, p, maxX, maxU, minLP, mode) {
    const P = this.pool(p);
    if (P.L === 0n) return { lp: this.firstMint(account, p, maxX, maxU), amountX: maxX, amountU: maxU, notionalUsd: 0n };
    this.poke(p); this.accrue(P.x); this.accrue(0);
    const o = this.oracle(p);
    if (mode === "EVERYDAY") {
      if (!o.warm) fail("PriceProtection");
    }
    if (mode === "EVERYDAY" || mode === "STRONG") this._lpBandCheck(o, true);
    this.fold(p);
    const vX = this.supplyOf(this.ph(p), P.x), vU = this.supplyOf(this.ph(p), 0), L = P.L;
    const lp = min(mulDiv(maxX, L, vX), mulDiv(maxU, L, vU));
    if (lp === 0n) fail("BadAmount");
    if (lp < minLP) fail("InsufficientOutput");
    const amountX = mulDivUp(vX, lp, L), amountU = mulDivUp(vU, lp, L);
    this.moveShares(P.x, account, this.ph(p), this.toShares(P.x, amountX, true));
    this.moveShares(0, account, this.ph(p), this.toShares(0, amountU, true));
    P.cx += mulDiv(P.cx, lp, L); P.cu += mulDiv(P.cu, lp, L); P.L += lp;
    P.lp[account] = (P.lp[account] || 0n) + lp;
    const notionalUsd = mulDivUp(amountX, this._xLegPrice(o), WAD) + (this.v2() ? amountU : 0n);
    const anchorLossUsd = this.v2() ? this._lpAnchorLoss(o, amountX, amountU, mode) : 0n;
    this.emit("LiquidityChanged", { account, pool: p, add: true, lp, amountX, amountU });
    return { lp, amountX, amountU, notionalUsd, anchorLossUsd };
  },
  _burnLP(account, p, lp) {
    const P = this.pool(p);
    if (lp <= 0n || (P.lp[account] || 0n) < lp) fail("InsufficientBalance");
    const L = P.L;
    const shX = mulDiv(this.sharesOf(this.ph(p), P.x), lp, L), shU = mulDiv(this.sharesOf(this.ph(p), 0), lp, L);
    P.cx -= mulDivUp(P.cx, lp, L); P.cu -= mulDivUp(P.cu, lp, L); P.L -= lp;
    P.lp[account] -= lp;
    this.moveShares(P.x, this.ph(p), account, shX);
    this.moveShares(0, this.ph(p), account, shU);
    return { amountX: this.v(P.x, shX), amountU: this.v(0, shU) };
  },
  removeLiquidity(account, p, lp, minX, minU, mode) {
    const P = this.pool(p);
    this.poke(p); this.accrue(P.x); this.accrue(0);
    const o = this.oracle(p);
    if (mode === "EVERYDAY") this._lpBandCheck(o, false);
    this.fold(p);
    const r = this._burnLP(account, p, lp);
    if (r.amountX < minX || r.amountU < minU) fail("InsufficientOutput");
    const notionalUsd = mulDivUp(r.amountX, this._xLegPrice(o), WAD);
    this.emit("LiquidityChanged", { account, pool: p, add: false, lp, amountX: r.amountX, amountU: r.amountU });
    return { ...r, notionalUsd };
  },
  liquidationUnwind(account, p, lp) {
    this.poke(p); this.accrue(this.pool(p).x); this.accrue(0); this.fold(p);
    return this._burnLP(account, p, lp);
  },
  moveLP(from, to) {
    this.s.pools.forEach((P) => { const u = P.lp[from] || 0n; if (u > 0n) { P.lp[from] = 0n; P.lp[to] = (P.lp[to] || 0n) + u; } });
  },
  transferLP(p, from, to, lp) {
    const P = this.pool(p);
    if ((P.lp[from] || 0n) < lp) fail("InsufficientBalance");
    P.lp[from] -= lp; P.lp[to] = (P.lp[to] || 0n) + lp;
  },
  onLoss(a) {
    this.s.pools.forEach((P, p) => {
      if (P.L === 0n || (P.x !== a && a !== 0)) return;
      const side = a === 0 ? P.cu : P.cx;
      const val = this.supplyOf(this.ph(p), a);
      if (side > val) { P.cx = mulDiv(P.cx, val, side); P.cu = mulDiv(P.cu, val, side); }
    });
  },
  lpOf(p, h) { return this.pool(p).lp[h] || 0n; },
  /** fUSD value of `units` LP at a price (default spot): (v(sX)*price + v(sU)) * units / L */
  lpValue(p, units, priceWad) {
    const P = this.pool(p);
    if (P.L === 0n) return 0n;
    const pr = priceWad ?? this.spot(p);
    const tot = mulDiv(this.supplyOf(this.ph(p), P.x), pr, WAD) + this.supplyOf(this.ph(p), 0);
    return mulDiv(tot, units, P.L);
  },
};

module.exports = { pools, MIN_LP_BURN, WARMUP };
