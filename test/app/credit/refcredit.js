"use strict";
// The reference model's credit formulas (model/credit.js, rules "v2") evaluated on the CONTRACTS' state: a shim
// object carries the oracle values, positions and parameters read from the chain, and the model's own functions
// (refReserves, exitV, exitC, exitVLP, _sums, health, _ceilRaw, _ceilNow, debtCeilingX, statedMaxLoss) run on it
// unchanged. This isolates KeelCredit/RiskLib from the oracle (KeelPools quantises its buckets to 1e-4 in ln, the
// model does not), so the comparison can be exact to the base unit.
const { ethers } = require("hardhat");
const { credit } = require("../../../model/credit");
const M = require("../../../model/math");
const { WAD, BPS, INF: MINF, min, max, mulDiv, mulDivUp } = M;

const MODEL_FNS = ["refReserves", "exitV", "exitC", "exitVLP", "collValue", "debtCost", "_sums", "health", "collOn", "lpCollOn",
  "_ceilRaw", "_ceilNow", "ceilingUsd", "debtCeilingX", "_attrMask", "_usdAtPO", "_amtForUsd", "_lpUsdAtPO", "_lpForUsd", "_usdAtMax"];

/**
 * Read everything the credit formulas need for `holders` from the contracts. With `at` (a timestamp), the next block
 * is pinned to `at` and every read is made against the pending block, so the figures are those the next transaction
 * will see (pO moves every second while it follows the TWAP).
 */
async function snapshot(ctx, holders = [], { at } = {}) {
  const { ledger, pools, params, credit: cr } = ctx;
  let ov = {};
  if (at !== undefined) {
    await ethers.provider.send("evm_setNextBlockTimestamp", [at]);
    ov = { blockTag: "pending" };
  }
  const tag = ov.blockTag ?? "latest";
  const n = Number(await ledger.marketCount(ov));
  const np = Number(await pools.poolCount(ov));
  const markets = [];
  for (let a = 0; a < n; a++) {
    const p = await params.marketParams(a, ov);
    const m = await ledger.market(a, ov);
    markets.push({ dec: ctx.decs[a], p: { cfBps: Number(p.cfBps), ltBps: Number(p.ltBps), ceilingBps: Number(p.ceilingBps) },
      reserve: m.reserve, D: m.debtShares, B: m.borrowIndex, cash: m.cash });
  }
  const poolsA = [];
  for (let p = 0; p < np; p++) {
    const s = await pools.pool(p, ov);
    const pp = await params.poolParams(p, ov);
    const P = { x: Number(s.x), L: s.lpTotal, cx: s.curveX, cu: s.curveU, lpCfBps: BigInt(pp.lpCfBps), lpLtBps: BigInt(pp.lpLtBps), feeBps: BigInt(pp.feeBps), o: null, vX: 0n, vU: 0n };
    if (s.lpTotal > 0n) {
      const o = await pools.oracle(p, ov);
      const e = await pools.oracleExt(p, ov);
      P.o = { spot: o.spotWad, pO: o.pOWad, kNow: o.kNow, k6h: o.k6h, kMin24: o.kMin24, low24: o.low24Wad, high24: o.high24Wad, low7d: e.low7dWad, high7d: e.high7dWad, kMin7d: e.kMin7d, bornAt: e.bornAt };
      const holder = await pools.poolHolder(p, ov);
      P.vX = (await ledger.supplyOf(P.x, holder, ov))[1];
      P.vU = (await ledger.supplyOf(0, holder, ov))[1];
    }
    poolsA.push(P);
  }
  const accts = {};
  for (const h of holders) {
    const cm = Number(await ledger.collateralMask(h, ov));
    const row = { sup: [], sh: [], debt: [], dsh: [], lp: [], assets: [], pools: [] };
    for (let a = 0; a < n; a++) {
      const s = await ledger.supplyOf(a, h, ov);
      row.sh.push(s[0]); row.sup.push(s[1]);
      const d = await ledger.debtOf(a, h, ov);
      row.dsh.push(d[0]); row.debt.push(d[1]);
      row.assets.push((cm & (1 << a)) !== 0);
    }
    for (let p = 0; p < np; p++) { row.lp.push(await pools.lpOf(p, h, ov)); row.pools.push((cm & (1 << (8 + p))) !== 0); }
    accts[h] = row;
  }
  const ceil = {};
  const used = [];
  for (let a = 0; a < n; a++) {
    const w = BigInt(await ethers.provider.getStorage(cr.target, ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint8", "uint256"], [a, 3])), tag));
    const v = w & (2n ** 128n - 1n), t = (w >> 128n) & (2n ** 64n - 1n);
    if (t > 0n) ceil[a] = { v, t: Number(t) };
    used.push(BigInt(await ethers.provider.getStorage(cr.target, 4 + a, tag)));
  }
  const now = at !== undefined ? at : Number((await ethers.provider.getBlock("latest")).timestamp);
  return { n, np, markets, pools: poolsA, accts, ceil, used, now, fusdDec: ctx.decs[0] };
}

/** A model-shaped object over a snapshot: the model's credit functions run on it as `this`. */
function shim(S) {
  const o = {
    s: {
      now: S.now,
      markets: S.markets,
      pools: S.pools,
      coll: Object.fromEntries(Object.entries(S.accts).map(([h, r]) => [h, { assets: r.assets, pools: r.pools }])),
      credit: { used: S.used, snap: {}, noted: {}, ceil: S.ceil },
    },
    cfg: { rules: "v2" },
    v2() { return true; },
    usd(n) { return M.units(n, S.fusdDec); },
    oracle(p) { const P = S.pools[p]; if (!P || !P.o) M.fail("NoLiquidity"); return P.o; },
    poolOf(a) { return S.pools.findIndex((P) => P.x === a); },
    pool(p) { return S.pools[p]; },
    supplyOf(h, a) { if (String(h).startsWith("pool:")) { const P = S.pools[Number(h.slice(5))]; return a === 0 ? P.vU : P.vX; } return S.accts[h] ? S.accts[h].sup[a] : 0n; },
    debtOf(h, a) { return S.accts[h] ? S.accts[h].debt[a] : 0n; },
    debtSharesOf(h, a) { return S.accts[h] ? S.accts[h].dsh[a] : 0n; },
    lpOf(p, h) { return S.accts[h] ? S.accts[h].lp[p] : 0n; },
    ph(p) { return `pool:${p}`; },
    mk(a) { return S.markets[a]; },
    /** pools model lpValue: (v(sigmaX) price + v(sigmaU)) units / L */
    lpValue(p, units, priceWad) { const P = S.pools[p]; if (P.L === 0n) return 0n; return mulDiv(mulDiv(P.vX, priceWad, WAD) + P.vU, units, P.L); },
  };
  for (const f of MODEL_FNS) o[f] = credit[f];
  return o;
}

/** Health of h by the model's formulas. */
function healthOf(S, h) {
  const k = shim(S);
  const r = k.health(h);
  const norm = (x) => (x >= MINF ? 2n ** 256n - 1n : x);
  return { hCf: norm(r.hCfBps), hLt: norm(r.hLtBps), canBorrow: r.canBorrowUsd, debtB: r.debtB, debtL: r.debtL };
}

/** Collateral ceiling of X by the model (raw, then the ratchet on the contract's stored state), volatile-debt ceiling. */
function ceilingsOf(S, a) {
  const k = shim(S);
  return { raw: k._ceilRaw(a), ceiling: k._ceilNow(a), debtCeiling: k.debtCeilingX(a) };
}

/** statedMaxLoss by the model's v2 formula (fUSD); volatile X with the conservative max(debt ceiling, debt in X). */
function statedOf(S, a) {
  const k = shim(S);
  if (a === 0) {
    let s = 0n;
    for (let x = 1; x < S.n; x++) if (k.poolOf(x) >= 0 && S.pools[k.poolOf(x)].o) s += max(k._ceilNow(x), S.used[x] || 0n);
    const r = S.markets[0].reserve;
    return s > r ? s - r : 0n;
  }
  const c = k.debtCeilingX(a);
  const m = S.markets[a];
  const du = mulDivUp(m.D, m.B, 10n ** 27n);
  const s = max(c, du), r = m.reserve;
  return s > r ? s - r : 0n;
}

/**
 * Liquidation size by the model's liquidate() (lines copied from model/credit.js up to the seized amount), with
 * KeelCredit's two rounding readings: seizeUsd and q rounded DOWN (`modelRounding: true` gives the model's up/up).
 */
function liqSizeOf(S, h, a, coll, maxRepay, mode, { modelRounding = false } = {}) {
  const k = shim(S);
  const H = k.health(h);
  const l = k._sums(h, "liq");
  const Dv = l.D, CvBps = l.lt;
  const ltC = coll.isPool ? S.pools[coll.id].lpLtBps : BigInt(S.markets[coll.id].p.ltBps);
  const dBps = mode === "B" ? 130n : min(max(BPS - H.hLtBps, 200n), 1000n);
  const debtAmt = k.debtOf(h, a);
  const debtUsd = k._usdAtPO(a, debtAmt);
  const collAmt = coll.isPool ? k.lpOf(coll.id, h) : k.supplyOf(h, coll.id);
  const unitUsd = (q) => (coll.isPool ? k._lpUsdAtPO(coll.id, q) : k._usdAtPO(coll.id, q));
  const collUsd = unitUsd(collAmt);
  const collRefV = coll.isPool ? k.exitVLP(coll.id, collAmt, "liq") : k.collValue(coll.id, collAmt, "liq");
  const dust = collRefV < k.usd(100);
  let r;
  if (Dv < k.usd(100) || Dv >= MINF) r = debtUsd;
  else {
    const num = 11000n * Dv - CvBps;
    const den = 11000n - (ltC * (BPS + dBps)) / BPS;
    r = num <= 0n ? 0n : mulDivUp(num, 1n, den);
  }
  r = min(r, debtUsd);
  if (maxRepay !== undefined && maxRepay !== null) r = min(r, maxRepay);
  if (!dust) r = min(r, (collUsd * 2500n) / BPS);
  let seizeUsd, q;
  if (modelRounding) {
    seizeUsd = mulDivUp(r, BPS + dBps, BPS);
    q = coll.isPool ? k._lpForUsd(coll.id, seizeUsd) : k._amtForUsd(coll.id, seizeUsd);
  } else {
    seizeUsd = mulDiv(r, BPS + dBps, BPS);
    if (coll.isPool) { const P = S.pools[coll.id]; const tot = k._lpUsdAtPO(coll.id, P.L); q = tot === 0n ? 0n : mulDiv(seizeUsd, P.L, tot); }
    else q = coll.id === 0 ? seizeUsd : mulDiv(seizeUsd, WAD, k.oracle(k.poolOf(coll.id)).pO);
  }
  if (dust || q > collAmt) q = collAmt;
  return { r, q, dBps, dust, hLt: H.hLtBps, Dv, CvBps, debtAmt, debtUsd, collAmt, collUsd, seizeUsd };
}

module.exports = { snapshot, shim, healthOf, ceilingsOf, statedOf, liqSizeOf };
