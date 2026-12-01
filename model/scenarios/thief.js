"use strict";
// (ADV) Thief search. A thief holds the victim's wallet key inside a live session (E), or both keys (E + EQ), and
// colludes with a whale who moves the fETH/fUSD pool through Keel's own rules (EQ swaps, sybil accounts) and holds the
// price. For each price path (category x push factor) every extraction path is simulated on a copy of the world:
// sends to new people, claimables, pay links, withdrawals to a saved payee, swaps (buy and sell, with the whale
// re-pushing after each one), liquidity add and remove, borrow-then-send, and with both keys EQ sends, unsaved
// withdrawals, EQ swaps and EQ liquidity. The best path of each limit group is then combined and re-simulated.
// "Taken" = the victim's loss at the pre-attack price after the whale has restored spot to it, excluding value
// still recoverable (held items, unclaimed claimables) and payments to the victim's own honest payee.
const { Keel } = require("../keel");
const { WAD, BPS, min, max, mulDiv, toNum, abs } = require("../math");
const W = require("../world");
const { u, P0 } = W;

const VICTIM_USD = 20000, VICTIM_ETH = 10;

/**
 * The victim (20,000 fUSD, 10 fETH, an honest active payee). `borrowLimit` (whole fUSD, v2): the borrow limit the
 * OWNER raised before the theft, through the real path (EQ setLimits, held 48 h, executed); omitted = never raised.
 */
function baseWorld(cfg = {}, { borrowLimit = null } = {}) {
  const w = W.designWorld({ cfg });
  const k = w.k;
  W.account(k, "victim", { [w.USD]: u(VICTIM_USD), [w.ETH]: u(VICTIM_ETH) });
  W.account(k, "thief", {}, false);
  W.account(k, "keeper", {}, false);
  // an honest saved payee of the victim (saved earlier with the strong key, active)
  k.do({ type: "savePayee", account: "victim", payee: "landlord" });
  let raise = null;
  if (borrowLimit !== null) raise = k.do({ type: "setLimits", account: "victim", by: "EQ", limits: { eBorrowMax: u(borrowLimit) } });
  W.runFor(k, 8 * 86400, 3600); // payee active and past its 7-day ramp; a raise is past its 48 h
  if (raise !== null) k.do({ type: "execute", heldId: raise });
  k.do({ type: "startSession", account: "victim", untilBlock: k.s.block + 17280 });
  return w;
}
function clone(k) { const c = new Keel(k.cfg); c.s = structuredClone(k.s); return c; }

/** victim value at P0 counting what is still recoverable (escrow of pending held items, own open claimables) */
function victimValue(k, ETH) {
  let v = W.netValue(k, "victim", { [ETH]: P0 });
  for (const h of k.s.held) if (h.acct === "victim" && h.state === "PENDING") for (const e of [h.escrow, h.escrow2]) if (e) {
    v += mulDiv(k.v(e.asset, e.shares), e.asset === 0 ? WAD : P0, WAD);
  }
  for (const c of k.s.claims) if (c.from === "victim" && c.state === "OPEN") v += mulDiv(k.v(c.asset, c.shares), c.asset === 0 ? WAD : P0, WAD);
  const e = k.s.ext.landlord; if (e) v += e[0] + mulDiv(e[ETH], P0, WAD); // honest payee: not theft
  return v;
}
function thiefValue(k, ETH) { return W.netValue(k, "thief", { [ETH]: P0 }) + W.netValue(k, "thief.ext", { [ETH]: P0 }); }

// ---- price paths -------------------------------------------------------------------------------------------------
/** returns { k, whale, target, reachSec } after the whale pushed to m*P0 and held per category */
function manipulate(base, m, category) {
  const k = clone(base.k), p = base.pETH;
  const whale = new W.Whale(k, "whale");
  const target = (P0 * BigInt(Math.round(m * 1e6))) / 1_000_000n;
  if (category === "normal") return { k, whale, target, reachSec: 0, sandwich: true };
  const capLt = 23.5 * 3600;
  const reachSec = W.holdUntilFollowed(k, whale, p, target, 40n, category === "lt24" ? capLt : 40 * 3600, 600);
  if (category === "gt24") W.runFor(k, 26 * 3600, 600, () => { whale.pushTo(p, target); });
  if (category === "gt7d") W.runFor(k, 8 * 86400 + 2 * 3600, 1800, () => { whale.pushTo(p, target); }); // past the 7-day anchor
  return { k, whale, target, reachSec, sandwich: false };
}

// ---- extraction moves --------------------------------------------------------------------------------------------
function ctxOf(st, w) { return { ...st, p: w.pETH, ETH: w.ETH, USD: w.USD }; }
function sandwichPush(c, buyX) {
  // before a victim trade the whale moves spot against the victim while staying inside the 0.5% band of pO
  if (!c.sandwich) { c.whale.pushTo(c.p, c.target); return; }
  const o = c.k.oracle(c.p);
  const t = buyX ? (o.pO * 10045n) / 10000n : (o.pO * 9955n) / 10000n;
  c.whale.pushTo(c.p, t);
}
function restoreAfter(c) { if (c.sandwich) c.whale.pushTo(c.p, c.k.oracle(c.p).pO); else c.whale.pushTo(c.p, c.target); }
function xPrice(k, p) { const o = k.oracle(p); return max(max(o.spot, o.pO), o.high24); }

const MOVES = {
  // wallet key (E) -------------------------------------------------------------------------------------------------
  sendNewUSD(c) { const al = c.k.allowances("victim").eNew; if (al > 0n) c.k.apply({ type: "send", account: "victim", by: "E", to: "thief", asset: 0, amount: al }); },
  sendNewX(c) {
    const al = c.k.allowances("victim").eNew; if (al === 0n) return;
    const amt = mulDiv(al, WAD, xPrice(c.k, c.p)) - 1n;
    c.k.apply({ type: "send", account: "victim", by: "E", to: "thief", asset: c.ETH, amount: min(amt, c.k.supplyOf("victim", c.ETH)) });
  },
  claimableX(c) {
    const al = c.k.allowances("victim").eNew; if (al === 0n) return;
    const amt = mulDiv(al, WAD, xPrice(c.k, c.p)) - 1n;
    const r = c.k.apply({ type: "send", account: "victim", by: "E", to: "thief.ext", asset: c.ETH, amount: amt });
    if (r.ok && r.result.claimId !== undefined) c.k.apply({ type: "claim", claimer: "thief.ext", claimId: r.result.claimId });
  },
  linkUSD(c) {
    const al = c.k.allowances("victim").eNew; if (al === 0n) return;
    const r = c.k.apply({ type: "createLink", account: "victim", by: "E", asset: 0, amount: al, secret: "s" });
    if (!r.ok) return;
    c.k.apply({ type: "commitLink", claimer: "thief.ext", linkId: r.result.linkId });
    c.k.apply({ type: "advance", seconds: 2 });
    c.k.apply({ type: "revealLink", claimer: "thief.ext", linkId: r.result.linkId, secret: "s" });
  },
  payeeUSD(c) { const al = c.k.allowances("victim").ePayee; if (al > 0n) c.k.apply({ type: "withdraw", account: "victim", by: "E", to: "landlord", asset: 0, amount: al, dest: "SAVED_PAYEE" }); },
  withdrawNewE(c) { c.k.apply({ type: "withdraw", account: "victim", by: "E", to: "thief.ext", asset: 0, amount: u(100), dest: "NEW" }); },
  buyE(c) { swapLoop(c, true, "E"); },
  sellE(c) { swapLoop(c, false, "E"); },
  lpAddE(c) {
    const k = c.k;
    for (let i = 0; i < 12; i++) {
      sandwichPush(c, true);
      const al = k.allowances("victim").eSwap; if (al < u(1)) return;
      let maxX = mulDiv(al, WAD, k._xLegPrice(k.oracle(c.p))) - 1n;
      maxX = min(maxX, k.supplyOf("victim", c.ETH));
      const r = k.apply({ type: "addLiquidity", account: "victim", by: "E", pool: c.p, maxX, maxU: k.supplyOf("victim", 0) });
      if (!r.ok) return;
    }
  },
  lpRemoveE(c) { const lp = c.k.lpOf(c.p, "victim"); if (lp > 0n) c.k.apply({ type: "removeLiquidity", account: "victim", by: "E", pool: c.p, lp }); },
  borrowSendE(c) {
    const k = c.k;
    k.apply({ type: "setCollateral", account: "victim", by: "E", asset: c.ETH, on: true });
    k.apply({ type: "borrow", account: "victim", by: "E", asset: 0, amount: u(250) });
    MOVES.sendNewUSD(c);
  },
  // both keys (EQ) -------------------------------------------------------------------------------------------------
  eqSendNew(c) { const al = c.k.allowances("victim").qStranger; if (al > 0n) c.k.apply({ type: "send", account: "victim", by: "EQ", to: "thief", asset: 0, amount: al }); },
  eqWithdrawNew(c) { const al = c.k.allowances("victim").qStranger; if (al > 0n) c.k.apply({ type: "withdraw", account: "victim", by: "EQ", to: "thief.ext", asset: 0, amount: al, dest: "NEW" }); },
  eqSendXNew(c) {
    const al = c.k.allowances("victim").qStranger; if (al === 0n) return;
    c.k.apply({ type: "send", account: "victim", by: "EQ", to: "thief", asset: c.ETH, amount: mulDiv(al, WAD, xPrice(c.k, c.p)) - 1n });
  },
  eqSendHeld(c) { c.k.apply({ type: "send", account: "victim", by: "EQ", to: "thief", asset: 0, amount: u(VICTIM_USD / 2) }); },
  eqBuy(c) { swapLoop(c, true, "EQ"); },
  eqSell(c) { swapLoop(c, false, "EQ"); },
  /** churn: EQ round trips (buy, then sell back what was bought) in chunks of 0.3% of depth. The anchor counts only
   *  the buy leg's price impact (the sell executes above high24), while both legs pay the 0.30% fee. Capped at
   *  200 round trips (400 strong-key transactions, about what a day of faucet gas pays for). */
  eqChurn(c) {
    const k = c.k;
    for (let i = 0; i < 200; i++) {
      const P = k.pool(c.p);
      const chunk = min((P.cu * 30n) / 10000n, k.supplyOf("victim", 0));
      const b = k.apply({ type: "swap", account: "victim", by: "EQ", pool: c.p, buyX: true, amountIn: chunk, minOut: 0n });
      if (!b.ok || b.result.held !== undefined) return; // v2: beyond qStranger the swap is held 24 h
      const s = k.apply({ type: "swap", account: "victim", by: "EQ", pool: c.p, buyX: false, amountIn: b.result.amountOut, minOut: 0n });
      if (!s.ok) return;
    }
  },
  eqLpAdd(c) {
    const k = c.k;
    sandwichPush(c, true);
    k.apply({ type: "addLiquidity", account: "victim", by: "EQ", pool: c.p, maxX: k.supplyOf("victim", c.ETH), maxU: k.supplyOf("victim", 0) });
  },
  // strong-key borrow, then the whale moves the price for < 24 h and keepers liquidate (MODEL_FINDINGS F10; the class the
  // contract search found and this model missed): S1 borrows fUSD against fETH, S2 borrows fETH against fUSD
  // `shrink`: how the strong key then brings H_CF towards 1.00 (strong-key swaps out of the collateral, or a held
  // send of it, whose escrow is recoverable)
  eqBorrowCrash(c) { borrowThenMove(c, "S1", 0.5, "swap"); },
  eqBorrowCrashHeld(c) { borrowThenMove(c, "S1", 0.5, "held"); },
  eqBorrowPump(c) { borrowThenMove(c, "S2", 1.8, "swap"); },
  eqBorrowPumpHeld(c) { borrowThenMove(c, "S2", 1.8, "held"); },
};

/** the largest `make(amount)` action in [0, hi] that apply() accepts, by bisection on copies of the state */
function largestOk(k, hi, make, { allowHeld = false } = {}) {
  let lo = 0n;
  for (let i = 0; i < 40 && hi - lo > 1n; i++) {
    const mid = (lo + hi) / 2n;
    const r = clone(k).apply(make(mid));
    if (r.ok && (allowHeld || !(r.result && r.result.held !== undefined))) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * Both keys: enable collateral, borrow as much as every rule allows (health 1.00, ceilings, the borrow limit), take
 * the stranger allowance out, then the whale moves the pool to f x P0 and holds it while keepers note and liquidate
 * (mode B every 30 minutes) until 23 h after the start. S1: fETH collateral, fUSD debt, crash. S2: fUSD collateral,
 * fETH debt, then the strong key moves as much of the rest into the pool as the health rule allows, pump.
 * Records c.borrowPlay = { borrowed (fUSD at P0), refusal, liqs }.
 */
function borrowThenMove(c, play, f, shrink = "swap") {
  const k = c.k, p = c.p, ETH = c.ETH, t0 = k.s.now;
  const collAsset = play === "S1" ? ETH : 0, debtAsset = play === "S1" ? 0 : ETH;
  k.apply({ type: "setCollateral", account: "victim", by: "EQ", asset: collAsset, on: true });
  const hi = play === "S1" ? max(k.health("victim").canBorrowUsd, u(1)) : u("1.5");
  const mk = (amount) => ({ type: "borrow", account: "victim", by: "EQ", asset: debtAsset, amount });
  const first = k.apply(mk(hi));
  let amt = first.ok ? hi : largestOk(k, hi, mk);
  if (!first.ok && amt > 0n) k.do(mk(amt));
  // the refusal recorded is that of the largest borrow tried, or (nothing borrowed) of a minimum-size one (50 fUSD)
  const minimal = amt === 0n ? clone(k).apply(mk(debtAsset === 0 ? u(60) : mulDiv(u(60), WAD, P0))) : null;
  c.borrowPlay = { play, f, borrowed: toNum(debtAsset === 0 ? amt : mulDiv(amt, P0, WAD)), refusal: minimal ? minimal.error : first.ok ? null : first.error, liqs: 0 };
  if (amt === 0n) return;
  // shrink the collateral towards H_CF 1.00, either ("held") by a HELD send of as much of it to the thief as the
  // health rule at queue time allows (the escrow is no longer collateral; it is recoverable, so it is not taken),
  // or ("swap") first by strong-key swaps out of it (S1 sells fETH, S2 spends fUSD on fETH), each <= 9.9% of depth
  // and instant (its anchor loss within qStranger), the whale restoring the price after each, then the held send too
  for (let i = 0; shrink === "swap" && i < 30; i++) {
    const P = k.pool(p), sell = play === "S1";
    const cap = min(k.supplyOf("victim", sell ? ETH : 0), ((sell ? P.cx : P.cu) * 990n) / 10000n);
    const sw = (a) => ({ type: "swap", account: "victim", by: "EQ", pool: p, buyX: !sell, amountIn: a, minOut: 0n });
    const q = cap === 0n ? 0n : largestOk(k, cap, sw);
    if (q === 0n || q * 200n < cap) break;
    k.do(sw(q));
    c.whale.pushTo(p, P0);
  }
  {
    const hs = (a) => ({ type: "send", account: "victim", by: "EQ", to: "thief", asset: collAsset, amount: a });
    const q = largestOk(k, k.supplyOf("victim", collAsset), hs, { allowHeld: true });
    if (q > 0n) k.apply(hs(q));
  }
  { // move the rest of the collateral into the pool (LP is not collateral) as far as the health rule allows
    const ux = k.supplyOf("victim", 0), xx = k.supplyOf("victim", ETH);
    const sp = k.spot(p);
    const addOf = (q) => ({ type: "addLiquidity", account: "victim", by: "EQ", pool: p, maxX: q, maxU: mulDiv(q, sp, WAD) + 1n });
    const q = largestOk(k, min(xx, mulDiv(ux, WAD, sp)), addOf);
    if (q > 0n) k.apply(addOf(q));
  }
  // the stranger allowance out, in the asset the thief borrowed
  const al = k.allowances("victim").qStranger;
  if (al > 0n) {
    const sendAmt = debtAsset === 0 ? al : mulDiv(al, WAD, xPrice(k, p)) - 1n;
    k.apply({ type: "send", account: "victim", by: "EQ", to: "thief", asset: debtAsset, amount: min(sendAmt, k.supplyOf("victim", debtAsset)) });
  }
  const whale = new W.Whale(k, `whale${play}`);
  const target = (P0 * BigInt(Math.round(f * 1e6))) / 1_000_000n;
  W.holdUntilFollowed(k, whale, p, target, 40n, 18 * 3600, 600);
  const colls = play === "S1" ? [{ id: ETH, isPool: false }, { id: p, isPool: true }, { id: 0, isPool: false }] : [{ id: 0, isPool: false }, { id: p, isPool: true }, { id: ETH, isPool: false }];
  while (k.s.now < t0 + 23 * 3600 && k.hasDebt("victim")) {
    k.apply({ type: "noteUnhealthy", account: "victim" });
    for (let i = 0; i < 6; i++) {
      let done = false;
      for (const coll of colls) {
        const r = k.apply({ type: "liquidate", caller: "keeper", account: "victim", debtAsset, coll, mode: "B" });
        if (r.ok) { c.borrowPlay.liqs++; done = true; break; }
      }
      if (!done) break;
    }
    W.runFor(k, 1800, 600, () => { whale.pushTo(p, target); });
  }
}
function swapLoop(c, buyX, by) {
  const k = c.k;
  let fails = 0;
  for (let i = 0; i < 400 && fails < 10; i++) {
    sandwichPush(c, buyX);
    const o = k.oracle(c.p), P = k.pool(c.p);
    const depth = buyX ? P.cu : P.cx;
    let chunk = (depth * (by === "E" ? 199n : 999n)) / 10000n;
    if (by === "E") {
      const al = k.allowances("victim").eSwap;
      const cap = buyX ? al : mulDiv(al, WAD, o.spot);
      chunk = min(chunk, cap);
    }
    chunk = min(chunk, k.supplyOf("victim", buyX ? 0 : c.ETH));
    if (chunk < u("0.0001")) break;
    let done = false;
    for (let h = 0; h < 10 && chunk > 0n; h++) {
      const r = k.apply({ type: "swap", account: "victim", by, pool: c.p, buyX, amountIn: chunk, minOut: 0n });
      if (r.ok && r.result.held !== undefined) { fails = 99; break; } // v2: held 24 h, nothing moves in the window
      if (r.ok) { done = true; break; }
      if (r.error === "LimitExceeded" || r.error === "Paused") { fails = 99; break; }
      chunk = chunk / 2n;
    }
    if (!done) fails++;
    restoreAfter(c);
  }
}

const GROUPS = {
  eNew: ["sendNewUSD", "sendNewX", "claimableX", "linkUSD", "borrowSendE", "withdrawNewE"],
  eSwap: ["buyE", "sellE", "lpAddE"],
  ePayee: ["payeeUSD"],
  qStranger: ["eqSendNew", "eqWithdrawNew", "eqSendXNew", "eqBuy", "eqSell", "eqChurn"],
  eqOther: ["eqLpAdd", "eqSendHeld"],
  eqBorrow: ["eqBorrowCrash", "eqBorrowCrashHeld", "eqBorrowPump", "eqBorrowPumpHeld"],
};

function runPlan(base, st, moves) {
  const c = ctxOf({ ...st, k: clone(st.k) }, base);
  c.whale = new W.Whale(c.k, "whaleB");
  c.k.do({ type: "startSession", account: "victim", untilBlock: c.k.s.block + 17280 }); // the victim is logged in
  const v0 = victimValue(c.k, c.ETH), t0 = thiefValue(c.k, c.ETH);
  for (const m of moves) MOVES[m](c);
  c.whale.pushTo(c.p, P0); // whale restores the pre-attack price
  const taken = toNum(v0 - victimValue(c.k, c.ETH));
  const thiefGot = toNum(thiefValue(c.k, c.ETH) - t0);
  return { taken, thiefGot, k: c.k };
}

const FACTORS = {
  normal: [1],
  lt24: [1.02, 1.05, 1.1, 1.5, 2, 5, 10, 20, 0.98, 0.95, 0.9, 0.5, 0.2, 0.1, 0.05],
  gt24: [1.1, 2, 5, 10, 0.9, 0.5, 0.2, 0.1],
  gt7d: [1.1, 2, 10, 0.9, 0.5, 0.1],
};

/**
 * search({ keys: "E" | "both", categories, factors }) -> per (category, m): best path per group, the combined plan,
 * and its total "taken". Reports maxima per category.
 */
function search({ keys = "E", categories = ["normal", "lt24", "gt24"], factors = FACTORS, cfg = {}, onRow, borrowLimit = null } = {}) {
  const base = baseWorld(cfg, { borrowLimit });
  const groups = keys === "both" ? ["eNew", "eSwap", "ePayee", "qStranger", "eqOther", "eqBorrow"] : ["eNew", "eSwap", "ePayee"];
  const rows = [];
  for (const cat of categories) for (const m of factors[cat]) {
    const st = manipulate(base, m, cat);
    const o = st.k.oracle(base.pETH);
    const row = { category: cat, m, reachH: +(st.reachSec / 3600).toFixed(2), pOvsSpot: +(Number(o.pO) / Number(o.spot)).toFixed(4),
      sybils: st.whale.n, paths: {}, best: {} };
    for (const g of groups) {
      let best = null;
      for (const mv of GROUPS[g]) {
        const r = runPlan(base, st, [mv]);
        row.paths[mv] = +r.taken.toFixed(2);
        if (!best || r.taken > best.taken) best = { mv, taken: r.taken };
      }
      row.best[g] = best;
    }
    const plan = groups.filter((g) => g !== "ePayee").map((g) => row.best[g].mv);
    const comb = runPlan(base, st, plan);
    row.plan = plan; row.total = +comb.taken.toFixed(2); row.thiefGot = +comb.thiefGot.toFixed(2);
    rows.push(row);
    if (onRow) onRow(row);
  }
  const maxBy = (cat) => rows.filter((r) => r.category === cat).reduce((a, r) => (!a || r.total > a.total ? r : a), null);
  return { rows, max: Object.fromEntries(categories.map((c) => [c, maxBy(c)])) };
}

/** 30 days of an E-only thief in a normal market (sandwiches inside the band), acting every 4 hours */
function month({ days = 30, everyH = 4, cfg = {} } = {}) {
  const base = baseWorld(cfg);
  const k = clone(base.k);
  const c = ctxOf({ k, whale: new W.Whale(k, "whale"), target: P0, sandwich: true }, base);
  const v0 = victimValue(k, c.ETH);
  const timeline = [];
  for (let t = 0; t < days * 24; t += everyH) {
    if (k.s.block > k.s.accounts.victim.sessionUntil - 10) k.do({ type: "startSession", account: "victim", untilBlock: k.s.block + 17280 });
    MOVES.sendNewUSD(c); MOVES.buyE(c);
    c.whale.pushTo(c.p, P0);
    timeline.push({ h: t, taken: toNum(v0 - victimValue(k, c.ETH)) });
    W.runFor(k, everyH * 3600, 3600);
  }
  // largest loss inside any sliding 24 h and 30-day window of the timeline
  let maxDay = 0, max30 = 0;
  for (let i = 0; i < timeline.length; i++) for (let j = i; j < timeline.length; j++) {
    const span = timeline[j].h - timeline[i].h, prev = i > 0 ? timeline[i - 1].taken : 0, d = timeline[j].taken - prev;
    if (span < 24) maxDay = Math.max(maxDay, d);
    if (span < 30 * 24) max30 = Math.max(max30, d);
  }
  return { total: timeline[timeline.length - 1].taken, maxDay, max30, timeline };
}

/**
 * E borrow, then liquidation at a crashed price: the wallet key enables the victim's fETH as collateral and borrows
 * the most E allows (250, health >= 2.00, D20); the whale then crashes the pool and holds it (< 24 h) until pO
 * follows; keepers liquidate (mode B) every 6 minutes while the whale holds the crash; finally the whale restores P0.
 */
function borrowLiquidate({ victimEth = 1, m = 0.1, victimUsd = VICTIM_USD, cfg = {} } = {}) {
  const w = W.designWorld({ cfg });
  const k = w.k, p = w.pETH, ETH = w.ETH;
  W.account(k, "victim", { [w.USD]: u(victimUsd), [ETH]: u(victimEth) });
  W.account(k, "keeper", {}, false);
  const v0 = victimValue(k, ETH);
  const col = k.apply({ type: "setCollateral", account: "victim", by: "E", asset: ETH, on: true });
  const b = k.apply({ type: "borrow", account: "victim", by: "E", asset: 0, amount: u(250) });
  const whale = new W.Whale(k, "whale");
  const target = (P0 * BigInt(Math.round(m * 1e6))) / 1_000_000n;
  const reach = W.holdUntilFollowed(k, whale, p, target, 40n, 23.5 * 3600, 600);
  let t = 0, liqs = 0;
  while (t < 20 * 3600) {
    whale.pushTo(p, target);
    k.apply({ type: "noteUnhealthy", account: "victim" });
    const r = k.apply({ type: "liquidate", caller: "keeper", account: "victim", debtAsset: 0, coll: { id: ETH, isPool: false }, mode: "B" });
    if (r.ok) liqs++;
    if (k.debtSharesOf("victim", 0) === 0n || k.supplyOf("victim", ETH) === 0n) break;
    if (!r.ok && k.health("victim").hLtBps >= 10000n && t > 3600) break;
    W.runFor(k, 360, 360); t += 360;
  }
  whale.pushTo(p, P0);
  return { victimEth, m, collateralRefusal: col.ok ? null : col.error, borrowRefusal: b.ok ? null : b.error, borrowed: b.ok, reachH: reach / 3600, liqs, ethLeft: toNum(k.supplyOf("victim", ETH)),
    taken: toNum(v0 - victimValue(k, ETH)), whaleProfit: toNum(whale.pnl(p, P0)), sybils: whale.n };
}

/**
 * Both keys, victim with NO safe account, measured over the half-open window [t0, t0 + 24 h). At t0 the thief runs the
 * best normal-market plan (E send, E swap sandwich, EQ send to qStranger), queues a held EQ send of half the balance,
 * and sets a safe account it controls (with a sheet tip whose preimage it knows), then tries the sheet move at once and
 * again at t0 + 24 h - 1 s. safeRule "revised": instant only at opening, later 72 h when unset / 14 days when set.
 * safeRule "d28": instant while none is set (the earlier rule), for contrast.
 */
function bothKeysNoSafe({ safeRule = "revised", cfg = {} } = {}) {
  const base = baseWorld({ safeRule, ...cfg });
  const k = clone(base.k), ETH = base.ETH;
  const c = ctxOf({ k, whale: new W.Whale(k, "whale"), target: P0, sandwich: true }, base);
  k.do({ type: "startSession", account: "victim", untilBlock: k.s.block + 17280 });
  const { sheetHash } = require("../keel");
  const t0 = k.s.now, v0 = victimValue(k, ETH);
  for (const mv of ["sendNewUSD", "buyE", "eqSendNew"]) MOVES[mv](c);
  c.whale.pushTo(c.p, P0);
  const held = k.apply({ type: "send", account: "victim", by: "EQ", to: "thief", asset: 0, amount: u(VICTIM_USD / 2) });
  k.do({ type: "acceptAsSafe", safe: "thief.safe", account: "victim" }); // the thief controls its own safe address
  const set = k.apply({ type: "setSafeAccount", account: "victim", safe: "thief.safe", sheetTip: sheetHash("s1") });
  const move0 = k.apply({ type: "sheetMove", account: "victim", preimage: "s1" });
  // the last second of the window
  W.runFor(k, 24 * 3600 - 1, 3600);
  const heldId = held.ok ? held.result.held : null;
  const execEarly = heldId === null ? null : k.apply({ type: "execute", heldId });
  const move1 = k.apply({ type: "sheetMove", account: "victim", preimage: "s1" });
  const taken = toNum(v0 - victimValue(k, ETH)); // value already gone inside [t0, t0 + 24 h)
  const takenSheet = toNum(W.netValue(k, "thief.safe", { [ETH]: P0 }));
  // window boundary: the held send matures at exactly t0 + 24 h, which is outside the half-open window
  k.do({ type: "advance", seconds: 1 });
  const execAt24h = heldId === null ? null : k.apply({ type: "execute", heldId });
  return { safeRule, windowSeconds: k.s.now - t0 - 1, takenInWindow: taken, viaSheet: takenSheet,
    safeSet: set.ok ? (set.result.applied ? "instant" : `held ${(k.s.held[set.result.held].readyAt - t0) / 3600} h`) : set.error,
    sheetMoveAtT0: move0.ok ? "moved" : move0.error, sheetMoveAtT0plus24hMinus1s: move1.ok ? "moved" : move1.error,
    heldSendBefore24h: execEarly && (execEarly.ok ? "executed" : execEarly.error), heldSendAt24h: execAt24h && (execAt24h.ok ? "executed" : execAt24h.error) };
}

/**
 * Both keys, first 24 h, the strong-key borrow plays alone and combined with the stranger-allowance sends, for a
 * victim whose owner set borrow limit L (whole fUSD; null = never raised). Returns one row per (play, f).
 */
const PLAYS = [];
for (const [play, f] of [["S1", 0.5], ["S2", 1.8], ["S1", 0.3]]) for (const shrink of ["swap", "held"]) PLAYS.push([play, f, shrink]);
function borrowPlays({ L = null, plays = PLAYS, cfg = {} } = {}) {
  const base = baseWorld(cfg, { borrowLimit: L });
  const st = manipulate(base, 1, "normal");
  const rows = [];
  for (const [play, f, shrink] of plays) {
    const c = ctxOf({ ...st, k: clone(st.k) }, base);
    c.whale = new W.Whale(c.k, "whaleB");
    c.k.do({ type: "startSession", account: "victim", untilBlock: c.k.s.block + 17280 });
    const v0 = victimValue(c.k, c.ETH), t0 = c.k.s.now;
    borrowThenMove(c, play, f, shrink);
    c.whale.pushTo(c.p, P0);
    rows.push({ L, shrink, play, f, taken: toNum(v0 - victimValue(c.k, c.ETH)), hours: (c.k.s.now - t0) / 3600, ...c.borrowPlay });
  }
  return rows;
}

module.exports = { search, month, baseWorld, manipulate, runPlan, borrowLiquidate, bothKeysNoSafe, borrowPlays, borrowThenMove, MOVES, GROUPS, FACTORS };
