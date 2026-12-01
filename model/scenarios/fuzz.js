"use strict";
// Seeded random-action fuzz of the whole model through apply(), checking the ARCHITECTURE 5.7 invariants that are
// stated on model state after every step: I1 solvency, I2 conservation, I3 monotonic indices, I4 share sums,
// I5 pool reserves (and x*y never falls on a swap), I7 health after debt-adding actions, I9 sliding windows,
// I15 oracle bounds, I16 ceilings after borrows, I17 escrow, plus the claim desk's share sum.
const { Keel } = require("../keel");
const { WAD, RAY, RAY2, BPS, mulDiv, mulDivUp, speedFactor } = require("../math");
const W = require("../world");
const { u } = W;

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function setup(cfg = {}) {
  const w = W.designWorld({ cfg: { logCharges: true, ...cfg }, savers: 100000, warm: 2 * 3600 });
  const k = w.k;
  const users = ["u0", "u1", "u2", "u3"];
  // v2 borrow limits (set before the run, as if raised by each owner earlier): u0 never raised it (0), u1 a small
  // one, u2 and u3 the hard maximum, so the fuzz covers refused borrows (LimitExceeded(5)) and the old paths
  const limits = { u0: 0, u1: 3000, u2: 1_000_000, u3: 1_000_000 };
  for (const n of users) {
    W.account(k, n, { [w.USD]: u(50000), [w.ETH]: u(10) });
    k.do({ type: "savePayee", account: n, payee: `${n}.payee` });
    k.presetBorrowLimit(n, u(limits[n]));
  }
  W.account(k, "liq", { [w.USD]: u(100000) });
  return { k, w, users };
}

function invariants(k, prev, act, res, minted, violations, step) {
  const bad = (what, extra) => { if (violations.length < 50) violations.push({ step, what, act: act.type, extra }); };
  k.s.markets.forEach((m0, a) => {
    const m = m0; // after the step every touched market was accrued; I1 on stored values
    const lhs = m.cash + mulDiv(m.D, m.B, RAY) + 2n;
    const rhs = mulDivUp(m.S, m.I * m.LF, RAY2) + m.reserve;
    if (lhs < rhs) bad("I1", { a, short: (rhs - lhs).toString() });
    let ext = 0n; for (const h in k.s.ext) ext += k.s.ext[h][a];
    if (ext + m.cash !== minted[a]) bad("I2", { a });
    const pm = prev.markets[a];
    if (pm && (m.I < pm.I || m.B < pm.B)) bad("I3.index", { a });
    if (pm && m.LF < pm.LF && !(res.events || []).some((e) => e.event === "LossSocialised" && e.asset === a)) bad("I3.LF", { a });
    let sS = 0n, sD = 0n;
    for (const h in k.s.sup) sS += k.s.sup[h][a];
    for (const h in k.s.dbt) sD += k.s.dbt[h][a];
    if (sS !== m.S) bad("I4.S", { a }); if (sD !== m.D) bad("I4.D", { a });
    // I17 escrow and the claim desk
    let esc = 0n; for (const h of k.s.held) if (h.state === "PENDING") for (const e of [h.escrow, h.escrow2]) if (e && e.asset === a) esc += e.shares;
    if (k.sharesOf("POLICY", a) !== esc) bad("I17", { a });
    let cl = 0n; for (const c of k.s.claims) if (c.state === "OPEN" && c.asset === a) cl += c.shares;
    if (k.sharesOf("CLAIMDESK", a) !== cl) bad("claims", { a });
  });
  k.s.pools.forEach((P, p) => {
    let L = 0n; for (const h in P.lp) L += P.lp[h];
    if (L !== P.L) bad("I4.L", { p });
    if (P.cx > k.supplyOf(`pool:${p}`, P.x) || P.cu > k.supplyOf(`pool:${p}`, 0)) bad("I5.reserves", { p });
    const pp = prev.pools[p];
    if (act.type === "swap" && res.ok && pp && P.cx * P.cu < pp.cx * pp.cu) bad("I5.k", { p });
    // I15
    const o = k.oracle(p);
    if (!(o.low24 <= o.pO && o.pO <= o.high24)) bad("I15.anchor", { p });
    if (o.kMin24 > o.kNow) bad("I15.kMin", { p });
    if (pp && pp.o && P.o && P.o.pOTs > pp.o.pOTs) {
      const f = speedFactor(P.o.pOTs - pp.o.pOTs);
      const tol = pp.o.pO / 10n ** 12n + 1n; // floors compound across several pokes inside one step
      if (P.o.pO > mulDiv(pp.o.pO, f, WAD) + tol || P.o.pO + tol < mulDiv(pp.o.pO, WAD, f)) bad("I15.speed", { p });
    }
  });
  if (res.ok && act.type === "borrow") {
    const H = k.health(act.account);
    if (H.hCfBps < (act.by === "E" ? 20000n : 10000n)) bad("I7", { h: H.hCfBps.toString() });
    k.s.markets.forEach((m, a) => {
      if (a === 0) return;
      if (k.s.credit.used[a] > k.ceilingUsd(a)) {
        const snap = k.s.credit.snap[act.account];
        if (snap && snap.mask[a]) bad("I16.ceiling", { a });
      }
    });
  }
}

/** I9: replay the charge log; every sliding 24 h (30 d) window of each bucket stays within its limit */
function slidingWindows(k) {
  const out = [];
  const by = {};
  for (const c of k.chargeLog) (by[`${c.acct}|${c.name}`] ||= []).push(c);
  for (const key in by) {
    const [acct, name] = key.split("|");
    if (name === "payeeRamp") continue; // per payee; not split in the log
    const [d, m] = k.limitOf(acct, name);
    const L = by[key];
    let i0 = 0, i1 = 0, sD = 0n, sM = 0n;
    for (let j = 0; j < L.length; j++) {
      sD += L[j].amt; sM += L[j].amt;
      while (L[i0].t <= L[j].t - 86400) { sD -= L[i0].amt; i0++; }
      while (L[i1].t <= L[j].t - 30 * 86400) { sM -= L[i1].amt; i1++; }
      if (d !== null && sD > d) out.push({ acct, name, window: "24h", sum: sD.toString() });
      if (m !== null && sM > m) out.push({ acct, name, window: "30d", sum: sM.toString() });
    }
  }
  return out;
}

function randomAction(r, k, w, users) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const amt = (maxWhole) => { const v = r(); return u((v * v * maxWhole).toFixed(6)); };
  const acct = pick(users), by = r() < 0.6 ? "E" : "EQ", asset = r() < 0.6 ? w.USD : w.ETH;
  const x = Math.floor(r() * 22);
  switch (x) {
    case 0: return { type: "advance", seconds: Math.floor(r() * r() * 30000) + 1 };
    case 1: return { type: "advance", seconds: Math.floor(r() * 400) + 1 };
    case 2: return { type: "deposit", account: acct, asset, amount: amt(asset === 0 ? 5000 : 2), from: "bank" };
    case 3: return { type: "send", account: acct, by, to: pick([...users, "out1", "out2"]), asset, amount: amt(asset === 0 ? 2000 : 1) };
    case 4: return { type: "withdraw", account: acct, by, to: r() < 0.5 ? `${acct}.payee` : "out3", asset, amount: amt(asset === 0 ? 2000 : 1), dest: r() < 0.5 ? "SAVED_PAYEE" : "NEW" };
    case 5: case 6: return { type: "swap", account: acct, by, pool: w.pETH, buyX: r() < 0.5, amountIn: r() < 0.5 ? amt(1500) : amt(0.5), minOut: 0n };
    case 7: return { type: "addLiquidity", account: acct, by, pool: w.pETH, maxX: amt(1), maxU: amt(3000) };
    case 8: { const lp = k.lpOf(w.pETH, acct); return { type: "removeLiquidity", account: acct, by, pool: w.pETH, lp: lp === 0n ? 1n : (lp * BigInt(Math.floor(r() * 100) + 1)) / 100n }; }
    case 9: case 10: return { type: "borrow", account: acct, by, asset, amount: amt(asset === 0 ? 8000 : 1) };
    case 11: return { type: "repay", account: acct, asset, amount: amt(asset === 0 ? 8000 : 1) };
    case 12: return { type: "setCollateral", account: acct, by, asset, on: r() < 0.7 };
    case 13: return { type: "poke", pool: w.pETH };
    case 14: return { type: "fold", pool: w.pETH };
    case 15: return { type: "noteUnhealthy", account: acct };
    case 16: return { type: "liquidate", caller: r() < 0.5 ? "liq" : "keeper.out", account: acct, debtAsset: asset, coll: { id: r() < 0.5 ? w.ETH : w.USD, isPool: false }, mode: "B" };
    case 17: return { type: "socialise", account: acct, asset };
    case 18: return k.s.held.length ? { type: "execute", heldId: Math.floor(r() * k.s.held.length) } : { type: "poke", pool: w.pETH };
    case 19: return k.s.held.length ? { type: "cancel", account: acct, heldId: Math.floor(r() * k.s.held.length), by } : { type: "poke", pool: w.pETH };
    case 20: return { type: "startSession", account: acct, untilBlock: k.s.block + 17280 };
    case 21: { // a whale-sized price move by an EQ account
      return { type: "swap", account: "u3", by: "EQ", pool: w.pETH, buyX: r() < 0.5, amountIn: r() < 0.5 ? amt(9000) : amt(3), minOut: 0n };
    }
  }
}

function fuzz({ steps = 20000, seed = 0x4b45454c, cfg = {} } = {}) {
  const { k, w, users } = setup(cfg);
  k.do({ type: "mint", to: "bank", asset: w.USD, amount: u(1e9) });
  k.do({ type: "mint", to: "bank", asset: w.ETH, amount: u(1e6) });
  const minted = k.s.markets.map((m, a) => { let s = k.s.markets[a].cash; for (const h in k.s.ext) s += k.s.ext[h][a]; return s; });
  const r = rng(seed);
  const violations = [], ops = {}, refused = {};
  let step = 0, crashes = 0;
  const snapPrev = () => ({ markets: k.s.markets.map((m) => ({ I: m.I, B: m.B, LF: m.LF })), pools: k.s.pools.map((P) => ({ cx: P.cx, cu: P.cu, o: P.o && { pO: P.o.pO, pOTs: P.o.pOTs } })) });
  const run = (act, prev = snapPrev()) => {
    const res = k.apply(act);
    const key = act.type + (act.by ? "." + act.by : act.mode ? "." + act.mode : "");
    if (res.ok) ops[key] = (ops[key] || 0) + 1; else refused[`${key}:${res.error}`] = (refused[`${key}:${res.error}`] || 0) + 1;
    invariants(k, prev, act, res, minted, violations, step);
    return res;
  };
  // macro: a whale (sybil EQ swaps funded from the bank) moves the pool and holds it for hours while keepers note,
  // liquidate (pool sale) and socialise; then it restores the price. Exercises the liquidation paths.
  const crash = () => {
    const p = w.pETH, wh = new W.Whale(k, `wh${crashes++}`, undefined, "bank");
    const s0 = k.spot(p), f = r() < 0.75 ? 0.3 + 0.4 * r() : 1.5 + 1.5 * r();
    const target = (s0 * BigInt(Math.round(f * 1e6))) / 1_000_000n;
    // a leveraged borrower: fETH collateral, fUSD debt near its borrowing capacity
    const lev = `lev${crashes}`;
    run({ type: "open", account: lev });
    k.presetBorrowLimit(lev, u(1_000_000)); // its owner switched borrowing on before (v2)
    run({ type: "deposit", account: lev, asset: w.ETH, amount: u((1 + r() * 4).toFixed(4)), from: "bank" });
    run({ type: "setCollateral", account: lev, by: "EQ", asset: w.ETH, on: true });
    const room = k.ceilingUsd(w.ETH) > k.s.credit.used[w.ETH] ? k.ceilingUsd(w.ETH) - k.s.credit.used[w.ETH] : 0n;
    const hc = k.health(lev).canBorrowUsd, cap = hc < room ? hc : room;
    if (cap > u(60)) run({ type: "borrow", account: lev, by: "EQ", asset: 0, amount: (cap * 95n) / 100n });
    run({ type: "startSession", account: "liq", untilBlock: k.s.block + 17280 });
    let prev = snapPrev();
    wh.pushTo(p, target);
    const hold = 10 + Math.floor(r() * 40);
    for (let i = 0; i < hold; i++) {
      run({ type: "advance", seconds: 600 }, prev);
      for (const n of [...users, lev]) {
        run({ type: "noteUnhealthy", account: n });
        run({ type: "liquidate", caller: "keeper.out", account: n, debtAsset: 0, coll: { id: w.ETH, isPool: false }, mode: "B" });
        run({ type: "socialise", account: n, asset: 0 });
      }
      prev = snapPrev(); wh.pushTo(p, target);
    }
    wh.pushTo(p, s0);
    run({ type: "poke", pool: p }, prev);
  };
  for (step = 0; step < steps; step++) {
    if (r() < 0.0004) crash();
    run(randomAction(r, k, w, users));
    if (step % 2000 === 0) for (const n of [...users, "liq"]) k.apply({ type: "startSession", account: n, untilBlock: k.s.block + 17280 });
  }
  const windows = slidingWindows(k);
  const okCount = Object.values(ops).reduce((a, b) => a + b, 0);
  return { steps, seed, okCount, ops, refused, violations, windowViolations: windows, crashes, socialised: (k.s.markets[0].LF < RAY) };
}

module.exports = { fuzz, rng };
