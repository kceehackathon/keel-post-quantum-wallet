"use strict";
// Standard worlds and scenario helpers: the design's example state (pool 30 fETH / 90,000 fUSD), a whale that trades
// only through Keel's own rules (EQ swaps, <= 10% of depth each, anchor loss charged to each sybil account's 1,000-a-day
// qStranger allowance, D12), oracle holds with keeper pokes, and valuation at a fixed price.
const { Keel } = require("./keel");
const { WAD, BPS, min, max, mulDiv, units, abs } = require("./math");

const u = (n) => units(n, 18);
const P0 = u(3000); // fETH price, fUSD base units per fETH base unit x 1e18 (both 18 decimals)

/**
 * designWorld(opts): fUSD + fETH (+ fBTC + WQOR if opts.allPools) and the fETH/fUSD pool 30 / 90,000.
 * opts.savers: fUSD deposited by a saver (default 300,000) ; opts.reserve: reserve seed (2,000, D63)
 * opts.warm: seconds to run the oracle before returning (default 26 h, so kMin24 and the anchors are settled)
 */
function designWorld(opts = {}) {
  const k = new Keel(opts.cfg || {});
  const USD = k.addMarket("fUSD", opts.fusdParams || {});
  const ETH = k.addMarket("fETH", opts.ethParams || {});
  let BTC = -1, QOR = -1;
  if (opts.allPools) { BTC = k.addMarket("fBTC"); QOR = k.addMarket("WQOR"); }
  const pETH = k.listPool(ETH);
  k.do({ type: "mint", to: "deployer", asset: USD, amount: u(10_000_000) });
  k.do({ type: "seedReserve", from: "deployer", asset: USD, amount: u(opts.reserve ?? 2000) });
  // LP seeding account
  k.do({ type: "open", account: "lp0" });
  k.do({ type: "mint", to: "lp0", asset: ETH, amount: u(opts.poolX ?? 30) });
  k.do({ type: "mint", to: "lp0", asset: USD, amount: u(opts.poolU ?? 90000) });
  k.do({ type: "deposit", account: "lp0", asset: ETH, amount: u(opts.poolX ?? 30) });
  k.do({ type: "deposit", account: "lp0", asset: USD, amount: u(opts.poolU ?? 90000) });
  k.do({ type: "addLiquidity", account: "lp0", by: "EQ", pool: pETH, maxX: u(opts.poolX ?? 30), maxU: u(opts.poolU ?? 90000) });
  const pools = { ETH: pETH };
  if (opts.allPools) {
    pools.BTC = k.listPool(BTC); pools.QOR = k.listPool(QOR);
    for (const [a, p, x, y] of [[BTC, pools.BTC, "1.5", "90000"], [QOR, pools.QOR, "45000", "45000"]]) {
      k.do({ type: "mint", to: "lp0", asset: a, amount: u(x) }); k.do({ type: "mint", to: "lp0", asset: USD, amount: u(y) });
      k.do({ type: "deposit", account: "lp0", asset: a, amount: u(x) }); k.do({ type: "deposit", account: "lp0", asset: USD, amount: u(y) });
      k.do({ type: "addLiquidity", account: "lp0", by: "EQ", pool: p, maxX: u(x), maxU: u(y) });
    }
  }
  if ((opts.savers ?? 300000) > 0) {
    k.do({ type: "open", account: "saver" });
    k.do({ type: "mint", to: "saver", asset: USD, amount: u(opts.savers ?? 300000) });
    k.do({ type: "deposit", account: "saver", asset: USD, amount: u(opts.savers ?? 300000) });
  }
  runFor(k, opts.warm ?? 26 * 3600, 360);
  return { k, USD, ETH, BTC, QOR, pETH, pools };
}

/** advance time in steps, poking every pool at each step (keepers/indexers touch pools) */
function runFor(k, seconds, step = 360, each) {
  let t = 0;
  while (t < seconds) {
    const dt = Math.min(step, seconds - t);
    k.exec({ type: "advance", seconds: dt });
    k.s.pools.forEach((P, p) => { if (P.o) k.exec({ type: "poke", pool: p }); });
    t += dt;
    if (each && each(t) === false) break;
  }
  return t;
}

/** open an account with deposits { asset: amount } */
function account(k, name, deposits = {}, session = true) {
  if (!k.s.accounts[name]) k.do({ type: "open", account: name });
  for (const a in deposits) {
    const amt = deposits[a]; if (amt === 0n) continue;
    k.do({ type: "mint", to: name, asset: Number(a), amount: amt });
    k.do({ type: "deposit", account: name, asset: Number(a), amount: amt });
  }
  if (session) k.do({ type: "startSession", account: name, untilBlock: k.s.block + 17280 });
  return name;
}

/**
 * A whale that trades only through Keel: EQ swaps of <= 10% of the input reserve, rotating to a fresh sybil account
 * when one account's qStranger (1,000 a day of EQ anchor loss, D12) is used up. Funded from an unlimited outside
 * balance. pnl(price) values all its holdings (supply in every sybil + outside tokens) minus what it was given.
 */
class Whale {
  constructor(k, name = "whale", fund = u(100_000_000), fundFrom = null) {
    // fundFrom: an outside holder to deposit from instead of minting (keeps token totals fixed, for the fuzz)
    this.k = k; this.name = name; this.n = 0; this.cur = null; this.fund = fund; this.fundFrom = fundFrom;
    this.given = k.s.markets.map(() => 0n); this.swaps = 0;
    this._new();
  }
  _new() {
    this.cur = `${this.name}#${this.n++}`;
    this.k.exec({ type: "open", account: this.cur });
  }
  _ensure(asset, amount) {
    const k = this.k, have = k.supplyOf(this.cur, asset);
    if (have >= amount) return;
    const need = amount - have + 1n;
    if (!this.fundFrom) k.exec({ type: "mint", to: this.cur, asset, amount: need });
    this.given[asset] += need;
    k.exec({ type: "deposit", account: this.cur, asset, amount: need, from: this.fundFrom ?? this.cur });
  }
  get accounts() { return Array.from({ length: this.n }, (_, i) => `${this.name}#${i}`); }
  /** anchor loss (fUSD) an EQ swap of `chunk` would be charged now, computed exactly as KeelPools does */
  _lossFor(p, buyX, chunk) {
    const k = this.k, P = k.pool(p), o = k.oracle(p);
    const out = k.quote(p, buyX, chunk), { lo, hi } = k.anchors(o, "STRONG");
    const base = k.v2() ? chunk : (chunk * (BPS - P.feeBps)) / BPS; // v2 counts the loss fee-inclusive
    const anchorOut = buyX ? mulDiv(base, WAD, lo) : mulDiv(base, hi, WAD);
    const l = anchorOut > out ? anchorOut - out : 0n;
    return { loss: buyX ? (l * lo + WAD - 1n) / WAD : l, out };
  }
  /** trade exactly amountIn: EQ swaps of <= 10% of depth, each sized so that its anchor loss fits the current sybil's
   *  remaining qStranger (a fresh sybil is opened when the remainder is used up). Runs without rollback snapshots. */
  trade(p, buyX, amountIn) {
    const k = this.k; let left = amountIn, out = 0n;
    const inA = buyX ? 0 : k.pool(p).x;
    while (left > 0n) {
      const P = k.pool(p);
      let hi = min(left, ((buyX ? P.cu : P.cx) * 999n) / 10000n);
      const room = k.allowances(this.cur).qStranger;
      let chunk = hi;
      if (this._lossFor(p, buyX, hi).loss > room) {
        let lo = 0n;
        for (let i = 0; i < 64 && hi - lo > 1n; i++) { const mid = (lo + hi) / 2n; if (this._lossFor(p, buyX, mid).loss <= room) lo = mid; else hi = mid; }
        chunk = lo;
      }
      if (chunk === 0n || this._lossFor(p, buyX, chunk).out === 0n || (chunk < left && room < this.k.usd(1))) { this._new(); continue; }
      this._ensure(inA, chunk);
      const r = k.exec({ type: "swap", account: this.cur, by: "EQ", pool: p, buyX, amountIn: chunk, minOut: 0n });
      this.swaps++; out += r.amountOut; left -= chunk;
    }
    return out;
  }  /** move spot to target (Wad) */
  pushTo(p, target, tolBps = 1n) {
    const k = this.k;
    for (let i = 0; i < 200; i++) {
      const s = k.spot(p);
      if (abs(s - target) * 10000n <= tolBps * target) return;
      const { buyX, amountIn } = k.amountToPrice(p, target);
      if (amountIn === 0n) return;
      this.trade(p, buyX, amountIn);
    }
  }
  /** value of all whale holdings at `price` for X of pool p (fUSD + X*price), minus capital given */
  pnl(p, price) {
    const k = this.k, P = k.pool(p); let v = 0n;
    for (const a of this.accounts) v += k.supplyOf(a, 0) + mulDiv(k.supplyOf(a, P.x), price, WAD);
    return v - this.given[0] - mulDiv(this.given[P.x], price, WAD);
  }
}

/** hold spot at `target` (re-pushing every step) until |spot - pO| <= bandBps of pO, or maxSeconds */
function holdUntilFollowed(k, whale, p, target, bandBps = 40n, maxSeconds = 72 * 3600, step = 360) {
  let t = 0;
  for (;;) {
    whale.pushTo(p, target);
    const o = k.oracle(p);
    if (abs(o.spot - o.pO) * BPS <= bandBps * o.pO) return t;
    if (t >= maxSeconds) return t;
    k.exec({ type: "advance", seconds: step }); k.s.pools.forEach((P, i) => { if (P.o) k.exec({ type: "poke", pool: i }); });
    t += step;
  }
}

/** net value of a holder at a fixed X price for each pool (map asset -> price), including LP at that price */
function netValue(k, h, prices) {
  let v = 0n;
  k.s.markets.forEach((m, a) => {
    const pr = a === 0 ? WAD : prices[a] ?? 0n;
    v += mulDiv(k.supplyOf(h, a), pr, WAD) - mulDiv(k.debtOf(h, a), pr, WAD);
    const e = k.s.ext[h]; if (e) v += mulDiv(e[a], pr, WAD);
  });
  k.s.pools.forEach((P, p) => { const units = P.lp[h] || 0n; if (units > 0n) v += k.lpValue(p, units, prices[P.x]); });
  return v;
}

module.exports = { designWorld, runFor, account, Whale, holdUntilFollowed, netValue, u, P0 };
