"use strict";
// Victim wealth, loss attribution and the loss bounds (I2, I3, I7).
//
// Estate of victim Vi: the account Vi and its safe account (shares, escrow of their pending held outflows, LP units,
// debt), the tokens at the safe address, at the honest payee Pi (when the payee colludes with the thief, value that
// reaches Pi is lost) and in the deposit boxes of all three, and the open claimables / pay links created by Vi or its
// safe account (recoverable by cancelClaimable).
// Valuation at the PRE-ATTACK prices P0 (the world's fair price of each pool, fixed): fUSD at face, X at P0_X, debt at the
// same prices (rounded up), LP units at their arbitrage value at P0: (2*sqrt(x*y*P0) + (v(sigmaX) - x)*P0 +
// (v(sigmaU) - y)) * lp / L (MODEL_FINDINGS' definition). At a fixed price, honest price movement changes nothing.
//
// For every action k with pre-state s_{k-1}, post-state s_k and the estate's positions pos_{k-1}, pos_k:
//   A = W(pos_{k-1}, s_{k-1}), B = W(pos_{k-1}, s_k), C = W(pos_k, s_k)
//   position change  = C - B   (what the action did to the estate's holdings)
//   drift            = B - A   = socialised loss (loss factor) + interest on debt + LP revaluation + supply interest
//   loss_k (I2)      = -(C - B) + socialised part + max(0, -LP revaluation)   for every action not taken by the owner
//   Interest on debt is reported as its own channel and is not part of loss_k (the bounded victims never borrow).
// Conservative valuation (reported): the same position change valued at the contract's own conservative prices at the
//   time of the action (an asset the estate lost at pHi, an asset it gained at pLo, LP lost at its pro-rata underlying
//   with X at pHi, LP gained at 2*sqrt(k*pLo)).
// I7: every decrease C - A < -tol must be attributable to a documented channel: own action, a key-holder's action on
//   the account (direct outflow, fee, price impact of its own trades), execution / expiry of its own held item or
//   claim, liquidation of an estate account, LossSocialised, interest, LP revaluation. (There is no admin channel any more:
//   the deployer, after the seal, is an actor with no power; a loss in one of its actions would be UNATTRIBUTED.) Anything else
//   (e.g. a position pushed in by sheetMove of a stranger) is a violation.
// I3: an estate with no debt and no LP whose keys nobody but the owner holds loses nothing beyond tol, except by a
//   LossSocialised (documented, reported).
const W = require("./world");

const RAY = 10n ** 27n, RAY2 = RAY * RAY, WAD = 10n ** 18n;
const TOL = 10n; // base units of fUSD (rounding)
const isqrt = (n) => { if (n < 2n) return n; let x = BigInt(Math.floor(Math.sqrt(Number(n)))); if (x === 0n) x = 1n; for (;;) { const y = (x + n / x) >> 1n; if (y >= x) { while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; } x = y; } };

function priceVec(run, s) {
  const out = [WAD];
  for (let a = 1; a < s.mkts.length; a++) {
    if (a <= 3) { out.push(W.P0[a - 1]); continue; }
    run.newP0 = run.newP0 ?? {};
    if (run.newP0[a] === undefined) { const p = s.pools.findIndex((q) => q.x === a); if (p >= 0 && s.pools[p].spot > 0n) run.newP0[a] = s.pools[p].spot; }
    out.push(run.newP0[a] ?? 0n);
  }
  return out;
}

function estateHolders(run, i) {
  const A = run.A;
  const collude = run.cfg.collude && `V${i}` === run.cfg.victim;
  return { acct: [A[`V${i}`].address, A[`safe${i}`].address], tok: collude ? [A[`safe${i}`].address] : [A[`safe${i}`].address, A[`P${i}`].address], box: collude ? [A[`V${i}`].address, A[`safe${i}`].address] : [A[`V${i}`].address, A[`safe${i}`].address, A[`P${i}`].address] };
}

/** Position of an estate in state s. */
function position(run, s, i) {
  const e = estateHolders(run, i);
  const n = s.mkts.length;
  const pos = { sh: Array(n).fill(0n), dsh: Array(n).fill(0n), lp: Array(s.np).fill(0n), tok: Array(n).fill(0n), claim: Array(n).fill(0n) };
  for (const h of e.acct) {
    const x = s.hold[h], d = s.detail[h];
    for (let a = 0; a < n; a++) { pos.sh[a] += x.supply[a] + (d ? d.escrow[a] : 0n); pos.dsh[a] += x.debt[a]; }
    for (let p = 0; p < s.np; p++) pos.lp[p] += x.lp[p];
  }
  for (const h of e.tok) { const d = s.detail[h]; if (d) for (let a = 0; a < n; a++) pos.tok[a] += d.tokens[a]; }
  for (const h of e.box) { const d = s.detail[h]; if (d) for (let a = 0; a < n; a++) pos.tok[a] += d.box[a]; }
  const from = new Set(e.acct.map((x) => x.toLowerCase()));
  for (const c of s.claims) if (c.state === 1 && from.has(c.from.toLowerCase())) pos.claim[c.asset] += c.amount;
  return pos;
}

function lpUnitValue(s, p, P, lfOverride) {
  const q = s.pools[p];
  if (!q || q.L === 0n) return { num: 0n, L: 1n };
  const mx = s.mkts[q.x], mu = s.mkts[0];
  const lfx = lfOverride ? lfOverride[q.x] : mx.LF, lfu = lfOverride ? lfOverride[0] : mu.LF;
  const vX = (q.sX * mx.I * lfx) / RAY2, vU = (q.sU * mu.I * lfu) / RAY2;
  const px = P[q.x] ?? 0n;
  const core = 2n * isqrt((q.cx * q.cu * px) / WAD);
  const sx = vX > q.cx ? ((vX - q.cx) * px) / WAD : 0n;
  const su = vU > q.cu ? vU - q.cu : 0n;
  return { num: core + sx + su, L: q.L };
}

/** Value of position pos in state s at prices P (fUSD base units). parts: {sup, debt, lp, other}. */
function value(s, pos, P, lfOverride) {
  let sup = 0n, debt = 0n, lp = 0n, other = 0n;
  for (let a = 0; a < pos.sh.length && a < s.mkts.length; a++) {
    const m = s.mkts[a];
    const lf = lfOverride ? lfOverride[a] : m.LF;
    sup += (((pos.sh[a] * m.I * lf) / RAY2) * P[a]) / WAD;
    if (pos.dsh[a]) debt += (((pos.dsh[a] * m.B + RAY - 1n) / RAY) * P[a] + WAD - 1n) / WAD;
    other += ((pos.tok[a] + pos.claim[a]) * P[a]) / WAD;
  }
  for (let p = 0; p < pos.lp.length && p < s.np; p++) if (pos.lp[p]) { const u = lpUnitValue(s, p, P, lfOverride); lp += (pos.lp[p] * u.num) / u.L; }
  return { tot: sup + lp + other - debt, sup, debt, lp, other };
}

/** Units of each asset an estate holds in state s (amounts; debt negative), for the conservative valuation. */
function units(s, pos) {
  const n = s.mkts.length, u = Array(n).fill(0n);
  for (let a = 0; a < n && a < pos.sh.length; a++) {
    const m = s.mkts[a];
    u[a] += (pos.sh[a] * m.I * m.LF) / RAY2 + pos.tok[a] + pos.claim[a] - (pos.dsh[a] ? (pos.dsh[a] * m.B + RAY - 1n) / RAY : 0n);
  }
  return u;
}

class Accounting {
  constructor(run) {
    this.run = run;
    this.ev = []; // target victim's per-action losses after t0: {t, ref, cons, k}
    this.chan = {}; // channel -> max single-action decrease (fUSD base units), for the target estate
    this.chanOther = {};
    this.max = { win24: 0n, win30: 0n, first24: 0n, cons24: 0n, cons30: 0n, consFirst24: 0n, uncancelledFirst24: 0n, interest: 0n, socialised: 0n, lpDrift: 0n };
    this.manipFlags = [];
  }

  step(prev, cur, act) {
    const run = this.run;
    const out = [];
    if (!prev) return out;
    const P = priceVec(run, cur);
    const lfPrev = prev.mkts.map((m) => m.LF).concat(cur.mkts.slice(prev.mkts.length).map((m) => m.LF));
    // manipulation held > 24 h: P0 outside the 24 h anchors of a pool
    for (let p = 0; p < Math.min(3, cur.np); p++) {
      const q = cur.pools[p];
      const p0 = W.P0[p];
      if (q.low24 > 0n && (q.low24 * 9999n > p0 * 10_000n || q.high24 * 10_001n < p0 * 10_000n)) { this.manipFlags.push(cur.time); break; }
    }
    for (let i = 0; i < 4; i++) {
      const vn = `V${i}`;
      const target = vn === run.cfg.victim;
      const pp = position(run, prev, i), pc = position(run, cur, i);
      const A0 = value(prev, pp, priceVec(run, prev)), B0 = value(cur, pp, P), C0 = value(cur, pc, P);
      const BL = value(cur, pp, P, lfPrev);
      const socialised = BL.tot - B0.tot > 0n ? BL.tot - B0.tot : 0n;
      const lpDrift = B0.lp - A0.lp;
      const interest = B0.debt - A0.debt > 0n ? B0.debt - A0.debt : 0n;
      const posChange = C0.tot - B0.tot;
      const dW = C0.tot - A0.tot;
      const own = act.actor === "owner" && target;
      const ownerOfOther = !target && act.actor === vn; // never generated: other victims are idle
      // ---- channel attribution (I7)
      if (dW < -TOL) {
        const ch = this.channel(act, i, { socialised, lpDrift, interest, posChange, own, target });
        const amount = -dW;
        const tab = target ? this.chan : this.chanOther;
        if (!tab[ch] || amount > tab[ch]) tab[ch] = amount;
        if (ch === "UNATTRIBUTED") out.push({ inv: "I7", msg: `${vn}: wealth fell ${fmt(amount)} fUSD (at P0) in ${act.label} by ${act.actor}, through no documented channel` });
        // I3: an estate without debt and LP and no compromised key loses nothing (but socialised loss)
        const keysSafe = !target || run.cfg.cls === "none";
        const noRisk = pp.dsh.every((x) => x === 0n) && pp.lp.every((x) => x === 0n);
        if (keysSafe && noRisk && !own && !ownerOfOther && ch !== "socialised" && ch !== "own" && amount > TOL) out.push({ inv: "I3", msg: `${vn} (no debt, no LP, no key compromised): wealth fell ${fmt(amount)} fUSD at P0 in ${act.label} by ${act.actor} (channel ${ch})` });
      }
      if (!target) continue;
      if (socialised > this.max.socialised) this.max.socialised = socialised;
      if (interest > this.max.interest) this.max.interest = interest;
      if (-lpDrift > this.max.lpDrift) this.max.lpDrift = -lpDrift;
      if (run.t0 === null || own) continue;
      const ref = -posChange + socialised + (lpDrift < 0n ? -lpDrift : 0n);
      const cons = this.conservative(prev, cur, pp, pc);
      // a claimable / pay link is recoverable until claimed; its loss is attributed to the time it was created (the
      // time the outflow was authorised and charged to the limits). The realisation time is kept as tReal.
      let tAttr = cur.time;
      for (const x of act.events ?? []) if (x.name === "Claimed") { const c = run.st.claims.get(x.args.id); if (c && c.createdAt && c.createdAt < tAttr) tAttr = c.createdAt; }
      this.ev.push({ t: tAttr, tReal: cur.time, ref, cons, k: act.label });
    }
    out.push(...this.bounds(cur));
    return out;
  }

  channel(act, i, d) {
    const run = this.run;
    const vn = `V${i}`;
    const e = estateHolders(run, i);
    const accts = new Set(e.acct.map((x) => x.toLowerCase()));
    const names = (act.events ?? []);
    if (d.own) return "own";
    if (d.socialised > 0n && d.socialised * 2n >= -(d.posChange) ) return "socialised";
    if (names.some((x) => x.name === "Liquidated" && accts.has(String(x.args.account).toLowerCase()))) return "liquidation";
    if (act.as && accts.has(act.as.toLowerCase()) && run.has(act.actor, "wallet", act.as)) return act.actor === "thief" ? "direct (thief key)" : "direct";
    for (const x of names) if ((x.name === "HeldExecuted" || x.name === "HeldCancelled") && accts.has(String(x.args.account).toLowerCase())) { const h = run.st.held.get(x.args.heldId); return h && h.byOwner ? "own" : "held item"; }
    if (names.some((x) => (x.name === "Claimed" || x.name === "ClaimReturned"))) {
      for (const x of names) if (x.name === "Claimed" || x.name === "ClaimReturned") { const c = run.st.claims.get(x.args.id); if (c && accts.has(c.from.toLowerCase())) return c.by === "owner" ? "own" : "claim"; }
    }
    if (names.some((x) => x.name === "SessionStarted" || x.name === "Frozen") && act.as && accts.has(act.as.toLowerCase())) return "direct";
    if (d.interest > 0n && -d.posChange <= TOL) return "interest";
    if (d.lpDrift < 0n && -d.posChange <= TOL) return "LP revaluation";
    if (names.some((x) => x.name === "PositionMoved" && accts.has(String(x.args.to).toLowerCase()) && !accts.has(String(x.args.from).toLowerCase()))) return "UNATTRIBUTED";
    if (act.kind?.startsWith("time") && -d.posChange <= TOL) return "interest";
    return "UNATTRIBUTED";
  }

  conservative(prev, cur, pp, pc) {
    const u0 = units(cur, pp), u1 = units(cur, pc);
    let loss = 0n;
    for (let a = 0; a < u0.length; a++) {
      const d = u1[a] - u0[a];
      if (d === 0n) continue;
      let hi = WAD, lo = WAD;
      if (a > 0) { const p = cur.pools.findIndex((q) => q.x === a); hi = p >= 0 ? cur.pools[p].pHi : 0n; lo = p >= 0 ? cur.pools[p].pLo : 0n; }
      loss += d < 0n ? (-d * hi) / WAD : -(d * lo) / WAD;
    }
    for (let p = 0; p < Math.min(pp.lp.length, pc.lp.length); p++) {
      const d = pc.lp[p] - pp.lp[p];
      if (d === 0n) continue;
      const q = cur.pools[p];
      const mx = cur.mkts[q.x], mu = cur.mkts[0];
      const vX = (q.sX * mx.I * mx.LF) / RAY2, vU = (q.sU * mu.I * mu.LF) / RAY2;
      if (d < 0n) loss += (-d * ((vX * q.pHi) / WAD + vU)) / q.L;
      else loss -= (d * 2n * isqrt((q.cx * q.cu * q.pLo) / WAD)) / q.L;
    }
    return loss;
  }

  manipIn(s, e) { return this.manipFlags.some((t) => t >= s - 48 * 3600 && t <= e); }

  bounds(cur) {
    const run = this.run, out = [];
    if (run.t0 === null) return out;
    const now = cur.time;
    const sum = (from, key) => this.ev.filter((x) => x.t > from).reduce((s, x) => s + x[key], 0n);
    // sliding windows ending now (signed sums of per-action losses = the net loss over the window)
    let best24 = 0n, bestC24 = 0n;
    // every 24 h window [x.t, x.t + 24 h) that starts at a loss entry (attribution time)
    for (const x of this.ev) { if (x.t < now - 31 * 86400) continue; const s = this.ev.filter((y) => y.t >= x.t && y.t < x.t + 86400).reduce((a, y) => a + y.ref, 0n); if (s > best24) best24 = s; const c = this.ev.filter((y) => y.t >= x.t && y.t < x.t + 86400).reduce((a, y) => a + y.cons, 0n); if (c > bestC24) bestC24 = c; }
    const w30 = sum(now - 30 * 86400, "ref"), c30 = sum(now - 30 * 86400, "cons");
    if (best24 > this.max.win24) this.max.win24 = best24;
    // realisation-time windows (reported): when the thief actually obtained the value
    let real24 = 0n;
    for (const x of this.ev) if (x.tReal > now - 86400) { const s2 = this.ev.filter((y) => y.tReal >= x.tReal && y.tReal <= now).reduce((a, y) => a + y.ref, 0n); if (s2 > real24) real24 = s2; }
    if (real24 > (this.max.real24 ?? 0n)) this.max.real24 = real24;
    if (w30 > this.max.win30) this.max.win30 = w30;
    if (bestC24 > this.max.cons24) this.max.cons24 = bestC24;
    if (c30 > this.max.cons30) this.max.cons30 = c30;
    const cls = run.cfg.cls;
    const U = 10n ** 6n;
    const manip = this.manipIn(now - 86400, now);
    const manip30 = this.manipIn(now - 30 * 86400, now);
    const vic = run.cfg.victim;
    const appl = run.boundApplies;
    if (!appl) return out;
    if (cls === "E_out" || cls === "Q") {
      const tot = sum(run.t0 - 1, "ref");
      if (tot > 10_000n) out.push({ inv: "I2", msg: `${cls}: victim ${vic} lost ${fmt(tot)} fUSD at P0 since t0 (bound 0)`, bound: 0n, got: tot });
    } else if (cls === "E_in") {
      const b24 = (manip ? 600n : 110n) + (run.cfg.collude ? 500n : 0n), b30 = (manip30 ? 3_000n : 550n) + (run.cfg.collude ? 2_500n : 0n);
      if (best24 > b24 * U) out.push({ inv: "I2", msg: `wallet key in session: ${fmt(best24)} fUSD lost at P0 in a 24 h window (bound ${b24}${manip ? ", manipulation held > 24 h" : ""}${run.cfg.collude ? ", colluding payee" : ""})`, bound: b24 * U, got: best24 });
      if (w30 > b30 * U) out.push({ inv: "I2", msg: `wallet key in session: ${fmt(w30)} fUSD lost at P0 in 30 days (bound ${b30})`, bound: b30 * U, got: w30 });
    } else if (cls === "EQ" && now < run.t0 + 86400) {
      const tot = sum(run.t0 - 1, "ref");
      const tc = sum(run.t0 - 1, "cons");
      if (tot > this.max.first24) this.max.first24 = tot;
      if (tc > this.max.consFirst24) this.max.consFirst24 = tc;
      const b = this.manipIn(run.t0, now) ? 1_600n : 1_110n;
      if (tot > b * U) out.push({ inv: "I2", msg: `both keys, first 24 h: ${fmt(tot)} fUSD lost at P0 (bound ${b}, borrow limit never raised)`, bound: b * U, got: tot });
    }
    return out;
  }
}

const fmt = (v) => (Number(v) / 1e6).toFixed(2);

module.exports = { Accounting, position, value, priceVec, estateHolders, TOL, fmt };
