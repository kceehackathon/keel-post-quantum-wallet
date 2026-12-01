"use strict";
// The Keel system model: accounts (open, sessions, freeze), the value flows of ARCHITECTURE 6.6 and the stepping API
// `apply(action)`. The action schema is documented in model/index.js.
const M = require("./math");
const { WAD, BPS, MAX_TS, KeelError, fail, min, max, mulDiv, mulDivUp, units } = M;
const { ledger } = require("./ledger");
const { pools } = require("./pools");
const { policy, HOLD_OUTFLOW } = require("./policy");
const { credit } = require("./credit");

const SYSTEM = new Set(["DEAD", "POLICY", "CLAIMDESK"]);
const sheetHash = (pre) => require("node:crypto").createHash("sha256").update("KEEL/SHEET/v1|" + pre).digest("hex"); // stands for keccak256("KEEL/SHEET/v1" || account || preimage)
const MAX_SESSION_BLOCKS = 17280;
const BLOCK_TIME = 1.433;

const DEFAULT_MARKETS = {
  fUSD: { r1Bps: 600, uStarBps: 8000, r2Bps: 10000, rhoBps: 1000, cfBps: 8000, ltBps: 8500, ceilingBps: 0, borrowCapUBps: 8500, bufferBps: 3000, borrowEnabled: true },
  fETH: { r1Bps: 400, uStarBps: 7000, r2Bps: 15000, rhoBps: 1000, cfBps: 5000, ltBps: 6000, ceilingBps: 500, borrowCapUBps: 7500, bufferBps: 3000, borrowEnabled: true },
  fBTC: { r1Bps: 400, uStarBps: 7000, r2Bps: 15000, rhoBps: 1000, cfBps: 5000, ltBps: 6000, ceilingBps: 500, borrowCapUBps: 7500, bufferBps: 3000, borrowEnabled: true },
  WQOR: { r1Bps: 400, uStarBps: 6000, r2Bps: 20000, rhoBps: 1000, cfBps: 4000, ltBps: 5000, ceilingBps: 250, borrowCapUBps: 7500, bufferBps: 3000, borrowEnabled: true },
};

class Keel {
  constructor(cfg = {}) {
    this.cfg = { lpNotionalPrice: "max", logCharges: false, rollback: true, safeRule: "revised", ...cfg };
    this.s = {
      now: cfg.startTime ?? 1_764_000_000, block: cfg.startBlock ?? 10_000_000,
      markets: [], pools: [], sup: {}, dbt: {}, ext: {}, coll: {}, accounts: {}, policy: {},
      held: [], claims: [], credit: { used: [], snap: {}, noted: {} }, safeAccepts: {},
    };
    this._events = [];
    this.chargeLog = []; // I9 evidence (cfg.logCharges): kept outside the state so rollback snapshots stay small
    this._pendingLog = [];
  }
  usd(n) { return units(n, this.s.markets[0] ? this.s.markets[0].dec : 18); }
  amt(a, n) { return units(n, this.s.markets[a].dec); }
  emit(name, data) { this._events.push({ event: name, ...data }); }

  // ---- genesis -------------------------------------------------------------------------------------------------
  /** list a market; `p` overrides the launch parameters (A9) of `sym` */
  addMarket(sym, p = {}, dec = 18) {
    const a = this.listMarket({ sym, dec, p: { ...(DEFAULT_MARKETS[sym] || DEFAULT_MARKETS.fETH), ...p } });
    this.s.credit.used.push(0n);
    return a;
  }

  // ---- authority ---------------------------------------------------------------------------------------------
  _acct(a) { const A = this.s.accounts[a]; if (!A || !A.opened || A.closed) fail("NotOpen"); return A; }
  frozen(a) { const A = this.s.accounts[a]; return !!A && this.s.now < A.frozenUntil; }
  /** by: E (session), EQ (strong key; frozen refused unless allowFrozen), M (msg.sender only) */
  auth(a, by, { allowFrozen = false } = {}) {
    const A = this._acct(a);
    if (by === "E") {
      if (this.frozen(a)) fail("AccountFrozen");
      if (this.s.block > A.sessionUntil) fail("NoSession");
    } else if (by === "EQ") {
      if (!allowFrozen && this.frozen(a)) fail("AccountFrozen");
    } else if (by !== "M") fail("Unauthorized");
    return A;
  }
  isOpen(a) { const A = this.s.accounts[a]; return !!A && A.opened && !A.closed; }
  /** open; a safe account and sheet tip given here are set instantly (the only instant setting, revised rule) */
  open(a, safe = null, sheetTip = null) {
    if (this.s.accounts[a]) fail("AlreadyOpen");
    if (safe) this._checkSafe(a, safe);
    this.s.accounts[a] ={ opened: true, closed: false, sessionUntil: 0, frozenUntil: 0, safe, sheetTip, sheetUses: safe ? 8 : 0 };
    this._pol(a); this._collRow(a);
  }

  // ---- safe account and recovery sheet --------------------------------------------------------------------------
  /** setSafeAccount (EQ). Revised rule (cfg.safeRule "revised", default): instant only at open(); afterwards held
   *  72 h when no safe account is set, 14 days when one is set. cfg.safeRule "d28": instant while none is set (D28). */
  setSafeAccount(acct, safe, sheetTip) {
    const A = this.auth(acct, "EQ");
    if (!safe || safe === acct) fail("BadDestination");
    this._checkSafe(acct, safe);
    if (this.cfg.safeRule === "d28" && !A.safe) { A.safe = safe; A.sheetTip = sheetTip; A.sheetUses = 8; return { applied: true }; }
    return { held: this.queue(acct, "SET_SAFE", { safe, sheetTip }, A.safe ? 14 * 86400 : 72 * 3600) };
  }
  /** acceptAsSafe (msg.sender = the safe account): accept, or stop accepting, `acct` naming it as its safe account */
  acceptAsSafe(safe, acct, on = true) { (this.s.safeAccepts[safe] = this.s.safeAccepts[safe] ?? {})[acct] = !!on; }
  _checkSafe(acct, safe) { if (!this.s.safeAccepts?.[safe]?.[acct]) fail("SafeNotAccepted"); }
  /** sheetMove (W): the next preimage of the committed hash chain moves the account's BALANCES and pool units (never
   *  debt, never collateral switches) to the safe account; refused while the account has debt; nothing of the safe
   *  account other than its balances changes */
  sheetMove(acct, preimage) {
    const A = this._acct(acct);
    if (!A.safe) fail("NoSafeAccount");
    if (A.sheetUses === 0 || sheetHash(preimage) !== A.sheetTip) fail("BadSheet");
    this._checkSafe(acct, A.safe);
    if (this._row("dbt", acct).some((d) => d > 0n)) fail("Unhealthy");
    A.sheetTip = preimage; A.sheetUses -= 1;
    for (const h of this.s.held) if (h.acct === acct && h.state === "PENDING" && h.escrow) {
      for (const e of [h.escrow, h.escrow2]) if (e) this.moveShares(e.asset, "POLICY", acct, e.shares); h.state = "CANCELLED";
    }
    if (this.v2()) { // KeelPolicy.clearOnMove: pending raises void, payees cleared; limits are KEPT (never reset)
      const P = this._pol(acct); P.raiseBarAt = this.s.now; P.payees = {};
    }
    this.movePosition(acct, A.safe);
    this.moveLP(acct, A.safe);
    A.sessionUntil = 0;
    A.frozenUntil = Math.max(A.frozenUntil, this.s.now + 72 * 3600);
    return { to: A.safe };
  }
  /** KeelLedger.movePosition: supply only (the caller refuses a source with debt); collateral switches never move */
  movePosition(from, to) {
    this.s.markets.forEach((m, a) => {
      this.accrue(a);
      const s = this._row("sup", from), s2 = this._row("sup", to);
      s2[a] += s[a]; s[a] = 0n;
    });
  }

  // ---- valuation for limits (6.3, D10) -------------------------------------------------------------------------
  valueUsd(a, amount) {
    if (a === 0) return amount;
    const p = this.poolOf(a); if (p < 0) fail("UnknownAsset");
    const o = this.oracle(p);
    return mulDivUp(amount, this.v2() ? o.pHi : max(max(o.spot, o.pO), o.high24), WAD);
  }
  _healthRuleAsset(acct, a, by) {
    if (this.hasDebt(acct) && this.collOn(acct, a)) this.requireHealthAfter(acct, by === "E" ? 20000n : 10000n);
  }
  /** v2: health rule on the held path of a send / withdrawal, after the escrow (KeelAccounts: _health with debt).
   *  v1 had no rule here: that is the held-send health gap found while building the credit paths. */
  _heldHealth(acct, by) {
    if (this.v2() && this.hasDebt(acct)) this.requireHealthAfter(acct, by === "E" ? 20000n : 10000n);
  }
  _badDest(acct, to) {
    if (!to || to === acct || SYSTEM.has(to) || String(to).startsWith("pool:")) fail("BadDestination");
  }

  // ---- value flows (6.6) -------------------------------------------------------------------------------------
  send(acct, by, to, a, amount, dest = "NEW") {
    this.auth(acct, by);
    this._badDest(acct, to);
    if (amount <= 0n) fail("BadAmount");
    this.accrue(a);
    const value = this.valueUsd(a, amount);
    const claimable = !this.isOpen(to);
    if (claimable && value < this.usd(1)) fail("BadAmount");
    const hold = this.recordOutflow(acct, to, value, dest, by, by === "EQ");
    if (hold) {
      const sh = this.toShares(a, amount, true);
      this.moveShares(a, acct, "POLICY", sh);
      const id = this.queue(acct, "SEND", { to, asset: a, amount, dest }, HOLD_OUTFLOW);
      this.s.held[id].escrow = { asset: a, shares: sh };
      this._heldHealth(acct, by); // the escrowed shares are no longer the account's collateral
      return { held: id };
    }
    let res;
    if (!claimable) { this.transferValue(a, acct, to, amount); res = { delivered: true }; }
    else res = { claimId: this._createClaim(acct, to, a, amount, null) };
    this._healthRuleAsset(acct, a, by);
    this.emit("Sent", { account: acct, to, asset: a, amount, by, value });
    return res;
  }
  _createClaim(from, to, a, amount, secret) {
    const sh = this.toShares(a, amount, true);
    this.moveShares(a, from, "CLAIMDESK", sh);
    const id = this.s.claims.length;
    this.s.claims.push({ id, from, to, asset: a, shares: sh, amount, state: "OPEN", link: secret !== null, secret, commits: {}, at: this.s.now });
    return id;
  }
  withdraw(acct, by, to, a, amount, dest) {
    this.auth(acct, by);
    this._badDest(acct, to);
    if (by === "E" && dest === "NEW") fail("OutsideNeedsPayee");
    if (amount <= 0n) fail("BadAmount");
    this.accrue(a);
    const value = this.valueUsd(a, amount);
    const hold = this.recordOutflow(acct, to, value, dest, by, by === "EQ");
    if (hold) {
      const sh = this.toShares(a, amount, true);
      this.moveShares(a, acct, "POLICY", sh);
      const id = this.queue(acct, "WITHDRAW", { to, asset: a, amount, dest }, HOLD_OUTFLOW);
      this.s.held[id].escrow = { asset: a, shares: sh };
      this._heldHealth(acct, by);
      return { held: id };
    }
    this._healthRuleAsset(acct, a, by);
    this.withdrawTo(a, acct, to, amount);
    return { withdrawn: amount };
  }
  createLink(acct, by, a, amount, secret) {
    this.auth(acct, by);
    if (amount <= 0n) fail("BadAmount");
    this.accrue(a);
    const value = this.valueUsd(a, amount);
    if (value < this.usd(1)) fail("BadAmount");
    this.recordOutflow(acct, "LINK", value, "NEW", by, false);
    const id = this._createClaim(acct, null, a, amount, secret);
    this._healthRuleAsset(acct, a, by);
    return { linkId: id };
  }
  _deliverClaim(c, claimer) {
    if (this.isOpen(claimer)) this.moveShares(c.asset, "CLAIMDESK", claimer, c.shares);
    else this.withdrawSharesTo(c.asset, "CLAIMDESK", claimer, c.shares);
    c.state = "CLAIMED";
  }
  claim(claimer, id) {
    const c = this.s.claims[id];
    if (!c || c.state !== "OPEN" || c.link || c.to !== claimer) fail("BadClaim");
    this._deliverClaim(c, claimer);
  }
  commitLink(claimer, id) {
    const c = this.s.claims[id];
    if (!c || c.state !== "OPEN" || !c.link) fail("BadClaim");
    c.commits[claimer] = this.s.block;
  }
  revealLink(claimer, id, secret) {
    const c = this.s.claims[id];
    if (!c || c.state !== "OPEN" || !c.link || c.secret !== secret) fail("BadClaim");
    const b = c.commits[claimer];
    if (b === undefined || b >= this.s.block) fail("NoCommit");
    this._deliverClaim(c, claimer);
  }
  cancelClaimable(acct, id) {
    const c = this.s.claims[id];
    if (!c || c.state !== "OPEN" || c.from !== acct) fail("BadClaim");
    this.moveShares(c.asset, "CLAIMDESK", acct, c.shares);
    c.state = "CANCELLED";
  }

  swap(acct, by, p, buyX, amountIn, minOut = 0n) {
    this.auth(acct, by);
    const P = this.pool(p), inA = buyX ? 0 : P.x;
    if (amountIn > this.supplyOf(acct, inA)) fail("InsufficientBalance");
    if (this.v2() && by === "EQ") {
      // v2: a strong-key swap whose fee-inclusive anchor loss does not fit qStranger is held 24 h (input escrowed)
      const snap = this._snapshot();
      try {
        const r = this.poolSwap(acct, p, buyX, amountIn, minOut, "STRONG");
        this.recordSwap(acct, r.notionalUsd, r.anchorLossUsd, by);
        this._healthRuleAsset(acct, inA, by);
        return r;
      } catch (e) {
        if (!(e instanceof KeelError && e.keel === "LimitExceeded" && e.args[0] === 6)) throw e;
        this._restore(snap);
        return this._holdAction(acct, "SWAP", { pool: p, buyX, amountIn, minOut }, [[inA, amountIn]]);
      }
    }
    const r = this.poolSwap(acct, p, buyX, amountIn, by === "E" ? 0n : minOut, by === "E" ? "EVERYDAY" : "STRONG");
    this.recordSwap(acct, r.notionalUsd, r.anchorLossUsd, by);
    this._healthRuleAsset(acct, inA, by);
    return r;
  }
  /** v2: queue a strong-key swap or liquidity add for 24 h with its inputs escrowed (like a large send) */
  _holdAction(acct, kind, content, legs) {
    const esc = legs.map(([a, amt]) => { const sh = this.toShares(a, amt, true); this.moveShares(a, acct, "POLICY", sh); return { asset: a, shares: sh }; });
    const id = this.queue(acct, kind, content, HOLD_OUTFLOW);
    this.s.held[id].escrow = esc[0]; if (esc[1]) this.s.held[id].escrow2 = esc[1];
    return { held: id };
  }
  addLiq(acct, by, p, maxX, maxU, minLP = 0n) {
    this.auth(acct, by);
    if (this.v2()) {
      if (by === "E") fail("PhoneKeyRequired"); // F6: liquidity adds need the Approver key
      const snap = this._snapshot();
      try {
        const r = this.addLiquidity(acct, p, maxX, maxU, minLP, "STRONG");
        this.recordSwap(acct, 0n, r.anchorLossUsd, "EQ");
        const P = this.pool(p);
        if (this.hasDebt(acct) && (this.collOn(acct, P.x) || this.collOn(acct, 0))) this.requireHealthAfter(acct, 10000n);
        return r;
      } catch (e) {
        if (!(e instanceof KeelError && e.keel === "LimitExceeded" && e.args[0] === 6)) throw e;
        this._restore(snap);
        return this._holdAction(acct, "ADD_LIQUIDITY", { pool: p, maxX, maxU, minLP }, [[this.pool(p).x, maxX], [0, maxU]]);
      }
    }
    const r = this.addLiquidity(acct, p, maxX, maxU, minLP, by === "E" ? "EVERYDAY" : "STRONG");
    if (by === "E") this.recordSwap(acct, r.notionalUsd, 0n, "E");
    const P = this.pool(p);
    if (this.hasDebt(acct) && (this.collOn(acct, P.x) || this.collOn(acct, 0))) this.requireHealthAfter(acct, by === "E" ? 20000n : 10000n);
    return r;
  }
  removeLiq(acct, by, p, lp, minX = 0n, minU = 0n) {
    this.auth(acct, by);
    const r = this.removeLiquidity(acct, p, lp, minX, minU, by === "E" ? "EVERYDAY" : "STRONG");
    if (by === "E") this.recordSwap(acct, r.notionalUsd, 0n, "E");
    if (this.hasDebt(acct) && this.lpCollOn(acct, p)) this.requireHealthAfter(acct, by === "E" ? 20000n : 10000n);
    return r;
  }

  execute(id) {
    const h = this.heldItem(id);
    if (h.state !== "PENDING" || this.s.now < h.readyAt || (h.expiresAt && this.s.now >= h.expiresAt)) fail("HeldNotExecutable");
    if (this.frozen(h.acct)) fail("AccountFrozen");
    const c = h.content;
    if (h.kind === "SEND") {
      if (this.isOpen(c.to)) this.moveShares(c.asset, "POLICY", c.to, h.escrow.shares);
      else {
        this.moveShares(c.asset, "POLICY", "CLAIMDESK", h.escrow.shares);
        const cid = this.s.claims.length;
        this.s.claims.push({ id: cid, from: h.acct, to: c.to, asset: c.asset, shares: h.escrow.shares, amount: c.amount, state: "OPEN", link: false, secret: null, commits: {}, at: this.s.now });
      }
    } else if (h.kind === "WITHDRAW") {
      const before = this.sharesOf("POLICY", c.asset);
      const amount = min(c.amount, this.v(c.asset, h.escrow.shares));
      this.withdrawTo(c.asset, "POLICY", c.to, amount);
      const burned = before - this.sharesOf("POLICY", c.asset);
      if (h.escrow.shares > burned) this.moveShares(c.asset, "POLICY", h.acct, h.escrow.shares - burned);
    } else if (h.kind === "RAISE_LIMITS") {
      const P = this._pol(h.acct);
      if (P.raiseBarAt !== undefined && h.queuedAt <= P.raiseBarAt) fail("HeldNotExecutable"); // voided by a later lowering or a move
      P.limits = { ...c.limits };
    }
    else if (h.kind === "SWAP" || h.kind === "ADD_LIQUIDITY") {
      for (const e of [h.escrow, h.escrow2]) if (e) this.moveShares(e.asset, "POLICY", h.acct, e.shares);
      if (h.kind === "SWAP") this.poolSwap(h.acct, c.pool, c.buyX, c.amountIn, c.minOut, "STRONG");
      else this.addLiquidity(h.acct, c.pool, c.maxX, c.maxU, c.minLP, "STRONG");
    } else if (h.kind === "SET_SAFE") { const A = this.s.accounts[h.acct]; A.safe = c.safe; A.sheetTip = c.sheetTip; A.sheetUses = 8; }
    // v2 (as in the contracts): the health rule runs again when a held outflow executes; a refusal
    // rolls the execution back (apply), so the item stays pending and cancellable
    if (this.v2() && (h.kind === "SEND" || h.kind === "WITHDRAW") && this.hasDebt(h.acct)) this.requireHealthAfter(h.acct, 10000n);
    h.state = "EXECUTED";
    this.emit("HeldExecuted", { heldId: id, kind: h.kind });
  }
  cancelHeld(acct, id, by) {
    const h = this.heldItem(id);
    if (h.state !== "PENDING") fail("HeldNotExecutable");
    const expired = h.expiresAt && this.s.now >= h.expiresAt;
    if (!expired) {
      if (h.acct !== acct && by !== "G" && by !== "QR") fail("CannotCancel");
      if (by === "E") { this.auth(acct, "E"); this.useECancel(acct); }
    }
    if (h.escrow) this.moveShares(h.escrow.asset, "POLICY", h.acct, h.escrow.shares);
    if (h.escrow2) this.moveShares(h.escrow2.asset, "POLICY", h.acct, h.escrow2.shares);
    h.state = "CANCELLED";
  }

  // ---- the stepping API --------------------------------------------------------------------------------------
  /**
   * Apply one action (schema in model/index.js). Never throws for a refusal: returns
   * { ok: true, result, events } or { ok: false, error: "<KeelErrors name>", args: [...] } with the state unchanged.
   */
  apply(action) {
    const snap = this.cfg.rollback ? this._snapshot() : null;
    this._events = []; this._pendingLog = [];
    try {
      const result = this._dispatch(action);
      if (this._pendingLog.length) this.chargeLog.push(...this._pendingLog);
      return { ok: true, result, events: this._events };
    } catch (e) {
      if (snap) this._restore(snap);
      if (e instanceof KeelError) return { ok: false, error: e.keel, args: e.args };
      throw e;
    }
  }
  /** rollback snapshot: a deep copy of everything except the two append-only lists, whose items are copied one
   *  level deep (their content and escrow objects are never mutated after creation; claim commits are copied) */
  _snapshot() {
    const { held, claims, ...rest } = this.s;
    return { rest: structuredClone(rest), held: held.map((h) => ({ ...h })), claims: claims.map((c) => ({ ...c, commits: { ...c.commits } })) };
  }
  _restore(snap) { this.s = { ...snap.rest, held: snap.held, claims: snap.claims }; }
  /** run an action that must not fail, without the rollback snapshot (scenario speed). A refusal throws and leaves
   *  the state possibly half-applied, so only use it for steps that cannot be refused (advance, poke, fold, mint). */
  exec(action) {
    this._events = []; this._pendingLog = [];
    try { const r = this._dispatch(action); if (this._pendingLog.length) this.chargeLog.push(...this._pendingLog); return r; } catch (e) {
      if (e instanceof KeelError) throw new Error(`exec(${action.type}) refused: ${e.message}; state is no longer valid`);
      throw e;
    }
  }
  /** apply and throw on refusal (scenario helper) */
  do(action) {
    const r = this.apply(action);
    if (!r.ok) throw new Error(`${action.type} refused: ${r.error}(${(r.args || []).join(",")}) ${JSON.stringify(action, (k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    return r.result;
  }
  _dispatch(x) {
    const by = x.by;
    switch (x.type) {
      // ---- time and genesis
      case "advance": {
        if (!(x.seconds >= 0)) fail("BadAmount");
        this.s.now += x.seconds;
        this.s.block += x.blocks ?? Math.max(1, Math.ceil(x.seconds / BLOCK_TIME));
        return { now: this.s.now, block: this.s.block };
      }
      case "mint": this._ext(x.to)[x.asset] += BigInt(x.amount); return null;
      case "open": this.open(x.account, x.safe ?? null, x.sheetTip ?? null); return null;
      case "setSafeAccount": return this.setSafeAccount(x.account, x.safe, x.sheetTip);
      case "sheetMove": return this.sheetMove(x.account, x.preimage);
      case "acceptAsSafe": this.acceptAsSafe(x.safe, x.account, x.on ?? true); return null;
      case "setParam": this.s.markets[x.asset].p[x.key] = x.value; return null;
      case "setPoolParam": this.pool(x.pool)[x.key] = BigInt(x.value); return null;
      case "listPool": return this.listPool(x.asset, x.cfg || {});
      case "seedReserve": { // deployer seeds reserve_fUSD (D63): tokens from ext[from]
        const e = this._ext(x.from); if (e[x.asset] < x.amount) fail("InsufficientBalance");
        e[x.asset] -= x.amount; this.s.markets[x.asset].cash += x.amount; this.s.markets[x.asset].reserve += x.amount; return null;
      }
      // ---- ANY
      case "deposit": {
        this.deposit(x.asset, x.from ?? x.account, x.account, x.amount);
        const P = this.s.policy[x.account];
        if (P && P.autoRepay && this.debtSharesOf(x.account, x.asset) > 0n) this.repay(x.account, x.asset, x.amount);
        return null;
      }
      case "poke": this.poke(x.pool); return this.oracle(x.pool);
      case "fold": this.poke(x.pool); return this.fold(x.pool);
      case "execute": return this.execute(x.heldId);
      case "noteUnhealthy": return this.noteUnhealthy(x.account);
      case "socialise": return this.socialise(x.account, x.asset);
      case "liquidate": {
        if (x.mode === "A") { this.auth(x.caller, "E"); }
        return this.liquidate(x.caller, x.account, x.debtAsset, x.coll, x.maxRepay ?? null, x.mode, x.caller);
      }
      case "claim": return this.claim(x.claimer, x.claimId);
      case "commitLink": return this.commitLink(x.claimer, x.linkId);
      case "revealLink": return this.revealLink(x.claimer, x.linkId, x.secret);
      // ---- account actions
      case "startSession": {
        const A = this.auth(x.account, "EQ");
        if (!(this.s.block < x.untilBlock && x.untilBlock <= this.s.block + MAX_SESSION_BLOCKS)) fail("BadSessionEnd");
        A.sessionUntil = x.untilBlock; return null;
      }
      case "endSession": this.auth(x.account, "M"); this.s.accounts[x.account].sessionUntil = 0; return null;
      case "freeze": { const A = this.auth(x.account, "M"); A.frozenUntil = MAX_TS; A.sessionUntil = 0; return null; }
      case "unfreeze": { const A = this.auth(x.account, "EQ", { allowFrozen: true }); A.frozenUntil = 0; return null; }
      case "send": return this.send(x.account, by, x.to, x.asset, x.amount, x.dest ?? "NEW");
      case "withdraw": return this.withdraw(x.account, by, x.to, x.asset, x.amount, x.dest ?? "NEW");
      case "createLink": return this.createLink(x.account, by, x.asset, x.amount, x.secret);
      case "cancelClaimable": this.auth(x.account, "M"); return this.cancelClaimable(x.account, x.claimId);
      case "swap": return this.swap(x.account, by, x.pool, x.buyX, x.amountIn, x.minOut ?? 0n);
      case "addLiquidity":
        if (this.pool(x.pool).L === 0n) { this.auth(x.account, by); return { lp: this.firstMint(x.account, x.pool, x.maxX, x.maxU) }; }
        return this.addLiq(x.account, by, x.pool, x.maxX, x.maxU, x.minLP ?? 0n);
      case "removeLiquidity": return this.removeLiq(x.account, by, x.pool, x.lp, x.minX ?? 0n, x.minU ?? 0n);
      case "borrow": {
        this.auth(x.account, by);
        if (this.v2() && by === "E") fail("PhoneKeyRequired");
        const r = this.borrow(x.account, x.asset, x.amount, by);
        if (this.v2()) this.requireBorrowLimit(x.account); // borrow limit (MODEL_FINDINGS F10): whole debt at pHi within it
        return r;
      }
      case "repay": this.auth(x.account, "M"); return this.repay(x.account, x.asset, x.amount);
      case "setCollateral": {
        this.auth(x.account, by);
        if (this.v2() && by === "E") fail("PhoneKeyRequired"); // F7: the wallet key may only repay
        const ref = x.pool !== undefined ? { id: x.pool, isPool: true } : { id: x.asset, isPool: false };
        return this.setCollateral(x.account, ref, x.on, by);
      }
      case "savePayee": this.auth(x.account, "EQ"); return this.queuePayee(x.account, x.payee);
      case "removePayee": this.auth(x.account, "M"); return this.removePayee(x.account, x.payee);
      case "setLimits": {
        const raise = by === "EQ";
        this.auth(x.account, raise ? "EQ" : "M");
        const l = {}; for (const k in x.limits) l[k] = BigInt(x.limits[k]);
        return this.setLimits(x.account, l, raise);
      }
      case "setAutoRepay": this.auth(x.account, "EQ"); this._pol(x.account).autoRepay = !!x.on; return null;
      case "cancel": return this.cancelHeld(x.account, x.heldId, by);
      default: fail("UnknownAction", x.type);
    }
  }
}
Object.assign(Keel.prototype, ledger, pools, policy, credit);

module.exports = { Keel, DEFAULT_MARKETS, BLOCK_TIME, sheetHash };
