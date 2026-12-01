"use strict";
// KeelLedger model (ARCHITECTURE 5.1-5.4): internal cash, scaled supply and debt shares, Ray indices, loss factor,
// reserve, accrual on first touch, rounding always in the market's favour (table 5.3). Methods are mixed into Keel.
const { WAD, RAY, RAY2, BPS, YEAR, fail, min, mulDiv, mulDivUp } = require("./math");

const SEED_UNITS = 1000n;

const ledger = {
  // ---- views ---------------------------------------------------------------------------------------------------
  /** market state accrued to `now` without writing (what a view would compute) */
  mk(a) {
    const m = this.s.markets[a];
    if (!m) fail("UnknownAsset");
    const dt = BigInt(this.s.now - m.lastAccrual);
    if (dt === 0n || m.D === 0n) return m;
    return { ...m, ...this._accrued(m, dt) };
  },
  _rateWad(m, cash, D, B) {
    const DB = mulDiv(D, B, RAY);
    const den = cash + DB;
    const U = den === 0n ? 0n : mulDiv(DB, WAD, den);
    const p = m.p;
    const uS = (BigInt(p.uStarBps) * WAD) / BPS, r1 = (BigInt(p.r1Bps) * WAD) / BPS, r2 = (BigInt(p.r2Bps) * WAD) / BPS;
    const rb = U <= uS ? mulDiv(r1, U, uS) : r1 + mulDiv(r2, U - uS, WAD - uS);
    return { U, rb };
  },
  _accrued(m, dt) {
    const { rb } = this._rateWad(m, m.cash, m.D, m.B);
    const B2 = m.B + mulDivUp(m.B, rb * dt, WAD * YEAR); // rounded up
    const int = mulDiv(m.D, B2, RAY) - mulDiv(m.D, m.B, RAY); // rounded down
    const res = (int * BigInt(m.p.rhoBps)) / BPS; // rounded down
    let I2 = m.I, reserve = m.reserve + res;
    const sl = m.S * m.LF;
    if (sl > 0n) I2 = m.I + mulDiv(int - res, RAY2, sl); // rounded down
    else reserve += int - res;
    return { B: B2, I: I2, reserve, lastAccrual: this.s.now };
  },
  accrue(a) {
    const m = this.s.markets[a];
    if (!m) fail("UnknownAsset");
    const dt = BigInt(this.s.now - m.lastAccrual);
    if (dt === 0n) return;
    if (m.D === 0n) { m.lastAccrual = this.s.now; return; }
    const before = { I: m.I, B: m.B };
    Object.assign(m, this._accrued(m, dt));
    this.emit("Accrued", { asset: a, dI: m.I - before.I, dB: m.B - before.B });
  },
  /** rates for display: utilisation, borrow and supply rate, all Wad */
  rates(a) {
    const m = this.mk(a);
    const { U, rb } = this._rateWad(m, m.cash, m.D, m.B);
    const rs = mulDiv(mulDiv(rb, U, WAD), BPS - BigInt(m.p.rhoBps), BPS);
    return { U, rb, rs };
  },
  /** value of `shares` supply shares: s*I*LF/RAY^2, rounded down */
  v(a, shares) { const m = this.mk(a); return mulDiv(shares, m.I * m.LF, RAY2); },
  toShares(a, amount, up) { const m = this.mk(a); return up ? mulDivUp(amount, RAY2, m.I * m.LF) : mulDiv(amount, RAY2, m.I * m.LF); },
  sharesOf(h, a) { const r = this.s.sup[h]; return r ? r[a] || 0n : 0n; },
  supplyOf(h, a) { return this.v(a, this.sharesOf(h, a)); },
  debtSharesOf(h, a) { const r = this.s.dbt[h]; return r ? r[a] || 0n : 0n; },
  debtOf(h, a) { const m = this.mk(a); return mulDivUp(this.debtSharesOf(h, a), m.B, RAY); }, // rounded up
  hasDebt(h) { const r = this.s.dbt[h]; return !!r && r.some((x) => x > 0n); },
  poolOwnedSupply(a) {
    let s = 0n;
    this.s.pools.forEach((p, i) => { s += this.supplyOf(`pool:${i}`, a); });
    return s;
  },

  // ---- share bookkeeping ---------------------------------------------------------------------------------------
  _row(tab, h) { if (!this.s[tab][h]) this.s[tab][h] = this.s.markets.map(() => 0n); return this.s[tab][h]; },
  _addShares(h, a, sh) { const r = this._row("sup", h); r[a] += sh; this.s.markets[a].S += sh; },
  _subShares(h, a, sh) {
    const r = this._row("sup", h);
    if (r[a] < sh) fail("InsufficientBalance");
    r[a] -= sh; this.s.markets[a].S -= sh;
  },
  moveShares(a, from, to, sh) {
    this.accrue(a);
    const r = this._row("sup", from);
    if (r[a] < sh) fail("InsufficientBalance");
    r[a] -= sh; this._row("sup", to)[a] += sh;
  },
  /** burn ceil(amount) shares from `from`, credit floor(amount) shares to `to`; returns shares burned */
  transferValue(a, from, to, amount) {
    this.accrue(a);
    const up = this.toShares(a, amount, true), down = this.toShares(a, amount, false);
    this._subShares(from, a, up);
    this._addShares(to, a, down);
    return up;
  },
  /** remove `amount` of value from `holder` into the market's reserve (swap protocol fee) */
  toReserve(a, holder, amount) {
    this.accrue(a);
    const sh = this.toShares(a, amount, true);
    this._subShares(holder, a, sh);
    this.s.markets[a].reserve += amount;
  },

  // ---- token in / out ------------------------------------------------------------------------------------------
  /** deposit (flush of a box): tokens from ext[from] credited to `owner` as shares rounded down */
  deposit(a, from, owner, amount) {
    this.accrue(a);
    if (amount <= 0n) fail("BadAmount");
    const ext = this._ext(from);
    if (ext[a] < amount) fail("InsufficientBalance");
    ext[a] -= amount;
    this.s.markets[a].cash += amount;
    this._addShares(owner, a, this.toShares(a, amount, false));
    this.emit("Deposit", { asset: a, owner, amount });
  },
  /** tokens leave the ledger: burn ceil shares of `from`, pay `amount` tokens to ext[to] */
  withdrawTo(a, from, to, amount) {
    this.accrue(a);
    if (amount <= 0n) fail("BadAmount");
    const m = this.s.markets[a];
    if (amount > m.cash) fail("InsufficientCash");
    this._subShares(from, a, this.toShares(a, amount, true));
    m.cash -= amount;
    this._ext(to)[a] += amount;
    this.emit("Withdrawn", { asset: a, from, to, amount });
  },
  /** withdraw exactly `shares` (escrows, claims): pays their value, returns the amount */
  withdrawSharesTo(a, from, to, shares) {
    this.accrue(a);
    const amount = this.v(a, shares);
    const m = this.s.markets[a];
    if (amount > m.cash) fail("InsufficientCash");
    this._subShares(from, a, shares);
    m.cash -= amount;
    this._ext(to)[a] += amount;
    return amount;
  },
  _ext(name) { if (!this.s.ext[name]) this.s.ext[name] = this.s.markets.map(() => 0n); return this.s.ext[name]; },

  // ---- debt ----------------------------------------------------------------------------------------------------
  /** borrow in place (D16): debt shares up (rounded up), supply shares up (rounded down), cash unchanged */
  ledgerBorrow(a, account, amount) {
    this.accrue(a);
    const m = this.s.markets[a];
    const dsh = mulDivUp(amount, RAY, m.B);
    this._row("dbt", account)[a] += dsh; m.D += dsh;
    this._addShares(account, a, this.toShares(a, amount, false));
  },
  /** repay in place from payer's supply: debt shares burned rounded down; a full repay charges the rounded-up debt */
  ledgerRepay(a, payer, account, amount) {
    this.accrue(a);
    const m = this.s.markets[a];
    const d = this._row("dbt", account);
    const owed = mulDivUp(d[a], m.B, RAY);
    if (amount >= owed) amount = owed;
    if (amount === 0n) return 0n;
    let sh = mulDiv(amount, RAY, m.B);
    if (amount === owed || sh > d[a]) sh = d[a];
    this._subShares(payer, a, this.toShares(a, amount, true));
    d[a] -= sh; m.D -= sh;
    return amount;
  },
  /** bad debt: reserve first, then the loss factor falls (D44). Returns the socialised amount (beyond reserve). */
  ledgerSocialise(a, account) {
    this.accrue(a);
    const m = this.s.markets[a];
    const d = this._row("dbt", account);
    const L = mulDivUp(d[a], m.B, RAY);
    m.D -= d[a]; d[a] = 0n;
    const fromRes = min(m.reserve, L);
    m.reserve -= fromRes;
    const rest = L - fromRes;
    if (rest > 0n) {
      const V = mulDiv(m.S, m.I * m.LF, RAY2); // total supply value
      if (V === 0n) { m.LF = 0n; } else {
        const cut = mulDivUp(m.LF, rest, V); // LF falls by at least LF*rest/V (rounded against suppliers)
        m.LF = m.LF > cut ? m.LF - cut : 0n;
      }
      this.emit("LossSocialised", { asset: a, account, amount: rest, fromReserve: fromRes });
    }
    return { total: L, fromReserve: fromRes, socialised: rest };
  },

  // ---- listing -------------------------------------------------------------------------------------------------
  listMarket(cfg) {
    const a = this.s.markets.length;
    this.s.markets.push({
      sym: cfg.sym, dec: cfg.dec ?? 18, cash: 0n, S: 0n, D: 0n, I: RAY, B: RAY, reserve: 0n, LF: RAY,
      lastAccrual: this.s.now, p: { ...cfg.p },
    });
    for (const tab of ["sup", "dbt", "ext"]) for (const h in this.s[tab]) this.s[tab][h].push(0n);
    for (const h in this.s.coll) this.s.coll[h].assets.push(false);
    // seed SEED_UNITS base units, shares to DEAD
    const m = this.s.markets[a];
    m.cash += SEED_UNITS;
    this._addShares("DEAD", a, SEED_UNITS);
    return a;
  },
};

module.exports = { ledger, SEED_UNITS };
