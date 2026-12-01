"use strict";
// KeelPolicy model (ARCHITECTURE 6.3, 6.4): limits and rolling buckets, saved payees and their ramp, eDebt stock,
// wallet-key cancel quota, the held queue with escrow. Mixed into Keel.
const { BPS, fail, min } = require("./math");
const BK = require("./buckets");

const HOLD_OUTFLOW = 24 * 3600, HOLD_EXPIRY = 7 * 86400, HOLD_PAYEE = 24 * 3600, PAYEE_RAMP = 7 * 86400;
const HOLD_RAISE = 48 * 3600;
const BORROW_LIMIT_MAX = 1_000_000; // whole fUSD, KeelConstants.MAX_BORROW_LIMIT_FUSD
const BUCKET = { eNew: 1, ePayee: 2, eSwap: 3, eLoss: 4, eBorrow: 5, qStranger: 6, payeeRamp: 7, total: 8 };

const policy = {
  /** KeelParams.defaultLimits(). v2 (borrow limit, MODEL_FINDINGS F10): eBorrowMax is the account's BORROW LIMIT (whole debt at pHi, any
   *  key) and its default is 0; v1 keeps the wallet-key debt stock of 250 */
  _defaultLimits() {
    const u = (n) => this.usd(n);
    return { eNew: u(100), ePayee: u(500), eSwap: u(500), eBorrowMax: this.v2() ? 0n : u(250), dailyTotal: u(25000) };
  },
  _pol(acct) {
    let P = this.s.policy[acct];
    if (!P) {
      const u = (n) => this.usd(n);
      P = this.s.policy[acct] = {
        limits: this._defaultLimits(),
        b: { eNew: BK.newBuckets(), ePayee: BK.newBuckets(), eSwap: BK.newBuckets(), eLoss: BK.newBuckets(),
          qStranger: BK.newBuckets(), total: BK.newBuckets() },
        ramp: {}, payees: {}, eDebt: 0n, eCancels: [], autoRepay: false,
      };
    }
    return P;
  },
  /** daily / 30-day limits of a bucket for an account */
  limitOf(acct, name) {
    const L = this._pol(acct).limits;
    switch (name) {
      case "eNew": return [L.eNew, 5n * L.eNew];
      case "ePayee": return [L.ePayee, 5n * L.ePayee];
      case "eSwap": return [L.eSwap, 5n * L.eSwap];
      case "eLoss": return [(L.eSwap * 200n) / BPS, (5n * L.eSwap * 200n) / BPS];
      case "qStranger": return [this.usd(1000), null];
      case "payeeRamp": return [this.usd(2000), null];
      case "total": return [L.dailyTotal, null];
      default: throw new Error(name);
    }
  },
  _charge(acct, charges) { // charges: [[name, amount, bucketObj?]] all-or-nothing
    const P = this._pol(acct), now = this.s.now;
    for (const [name, amt, b] of charges) {
      const [d, m] = this.limitOf(acct, name);
      if (!BK.fits(b || P.b[name], now, amt, d, m)) fail("LimitExceeded", BUCKET[name]);
    }
    for (const [name, amt, b] of charges) {
      BK.add(b || P.b[name], now, amt);
      this._log(acct, name, amt);
    }
  },
  _log(acct, name, amt) { if (this.cfg.logCharges) this._pendingLog.push({ acct, name, amt, t: this.s.now }); },
  isActivePayee(acct, to) { const py = this._pol(acct).payees[to]; return !!py && py.activeAt <= this.s.now; },
  /** recordOutflow (IKeelPolicy): returns hold */
  recordOutflow(acct, to, valueUsd, dest, by, allowHold) {
    const P = this._pol(acct);
    if (dest === "SAVED_PAYEE" && !this.isActivePayee(acct, to)) fail("NotSavedPayee");
    if (by === "E") {
      if (dest === "SAVED_PAYEE") this._charge(acct, [["ePayee", valueUsd], ["total", valueUsd]]);
      else this._charge(acct, [["eNew", valueUsd], ["total", valueUsd]]);
      return false;
    }
    if (dest === "SAVED_PAYEE") {
      const py = P.payees[to];
      if (this.s.now < py.rampEndsAt) {
        if (!P.ramp[to]) P.ramp[to] = BK.newBuckets();
        this._charge(acct, [["payeeRamp", valueUsd, P.ramp[to]], ["total", valueUsd]]);
      } else this._charge(acct, [["total", valueUsd]]);
      return false;
    }
    const [qd] = this.limitOf(acct, "qStranger");
    if (!BK.fits(P.b.qStranger, this.s.now, valueUsd, qd, null)) {
      if (!allowHold) fail("LimitExceeded", BUCKET.qStranger);
      this._charge(acct, [["total", valueUsd]]);
      return true;
    }
    this._charge(acct, [["qStranger", valueUsd], ["total", valueUsd]]);
    return false;
  },
  recordSwap(acct, notionalUsd, anchorLossUsd, by) {
    if (by === "E") this._charge(acct, [["eSwap", notionalUsd], ["eLoss", anchorLossUsd]]);
    else if (by === "EQ") this._charge(acct, [["qStranger", anchorLossUsd]]);
  },
  adjustEDebt(acct, inc, dec) {
    const P = this._pol(acct);
    if (inc > 0n && P.eDebt + inc > P.limits.eBorrowMax) fail("LimitExceeded", BUCKET.eBorrow);
    P.eDebt = P.eDebt + inc;
    P.eDebt = P.eDebt > dec ? P.eDebt - dec : 0n;
  },
  useECancel(acct) {
    const P = this._pol(acct), now = this.s.now;
    P.eCancels = P.eCancels.filter((t) => t > now - 30 * 86400);
    if (P.eCancels.length >= 3) fail("CancelQuotaUsed");
    P.eCancels.push(now);
  },
  allowances(acct) {
    const P = this._pol(acct), now = this.s.now, r = {};
    for (const n of ["eNew", "ePayee", "eSwap", "eLoss", "qStranger", "total"]) {
      const [d, m] = this.limitOf(acct, n);
      r[n] = BK.remaining(P.b[n], now, d, m);
    }
    r.eBorrow = P.limits.eBorrowMax > P.eDebt ? P.limits.eBorrowMax - P.eDebt : 0n;
    return r;
  },

  // ---- payees and limits ---------------------------------------------------------------------------------------
  queuePayee(acct, payee) {
    const P = this._pol(acct);
    if (P.payees[payee]) fail("PayeeExists");
    const activeAt = this.s.now + HOLD_PAYEE;
    P.payees[payee] = { activeAt, rampEndsAt: activeAt + PAYEE_RAMP };
  },
  removePayee(acct, payee) { delete this._pol(acct).payees[payee]; },
  /** lower-only is instant (M); any raise is queued 48 h (EQ) */
  setLimits(acct, l, raise) {
    const P = this._pol(acct), u = (n) => this.usd(n);
    const hard = { eNew: u(500), ePayee: u(2500), eSwap: u(5000), eBorrowMax: this.v2() ? u(BORROW_LIMIT_MAX) : u(1000), dailyTotal: u(250000) };
    const nl = { ...P.limits, ...l };
    let isRaise = false;
    for (const k in hard) { if (nl[k] > hard[k]) fail("BadLimits"); if (nl[k] > P.limits[k]) isRaise = true; }
    if (!isRaise) { P.limits = nl; P.raiseBarAt = this.s.now; return null; } // a lowering voids every pending raise
    if (!raise) fail("BadLimits");
    return this.queue(acct, "RAISE_LIMITS", { limits: nl }, HOLD_RAISE);
  },
  /** v2: the borrow limit (KeelAccountsExt._borrowLimit): the whole debt after a borrow, every debt asset at pHi
   *  (fUSD at face, rounded up), must be within limits.eBorrowMax, else LimitExceeded(5) */
  requireBorrowLimit(acct) {
    let v = 0n;
    this.s.markets.forEach((_, a) => { const d = this.debtOf(acct, a); if (d > 0n) v += this.valueUsd(a, d); });
    if (v > this._pol(acct).limits.eBorrowMax) fail("LimitExceeded", BUCKET.eBorrow);
  },
  /** scenario set-up only: a borrow limit the owner raised (and whose 48 h hold ran out) before the scenario starts.
   *  The raise path itself is model.fixed.borrow_limit_raise_held_48h. No effect under v1 (no borrow limit there). */
  presetBorrowLimit(acct, usd) {
    if (!this.v2()) return;
    const max = this.usd(BORROW_LIMIT_MAX);
    this._pol(acct).limits.eBorrowMax = usd > max ? max : usd;
  },

  // ---- held queue ----------------------------------------------------------------------------------------------
  queue(acct, kind, content, delay) {
    const id = this.s.held.length;
    const outflow = kind === "SEND" || kind === "WITHDRAW" || kind === "SWAP" || kind === "ADD_LIQUIDITY";
    this.s.held.push({ id, acct, kind, state: "PENDING", queuedAt: this.s.now, readyAt: this.s.now + delay,
      expiresAt: outflow ? this.s.now + delay + HOLD_EXPIRY : 0, content, escrow: null });
    this.emit("Held", { heldId: id, account: acct, kind });
    return id;
  },
  heldItem(id) { const h = this.s.held[id]; if (!h) fail("HeldNotExecutable"); return h; },
};

module.exports = { policy, BUCKET, HOLD_OUTFLOW, HOLD_PAYEE, PAYEE_RAMP, HOLD_RAISE };
