"use strict";
// P13 A2 thief searches on the REAL M2 system (KeelAccounts + KeelAccountsExt + KeelPools + KeelPolicy + KeelLedger +
// ClaimDesk + KeelRender + KeelParams), with a manipulating whale (fixture_m2.js: pushes the pool by any amount and
// holds it, poking every few hours). "Taken" = the victim's loss at the PRE-ATTACK fair price P0, per thief action:
// fUSD + fETH x P0 + LP units at their arbitrage value 2 sqrt(k P0) (plus their share of unfolded surplus) + what is
// still recoverable (escrow of its own pending held items, its own open claimables) + what reached its own honest
// payee. Every closed sliding 24 h and 30-day window of the per-action losses is checked against the bound.
//
// 1. Wallet key in a live session (the owner keeps logging in), 31+ days, every A1 and A2 path the wallet key has:
//    everyday buys and sells sized from the live allowances (halved on refusal), removal of the victim's LP units,
//    fETH and fUSD sends to the thief's Keel account, claimables and links, payee withdrawals, and (refused) adds and
//    zaps. Regimes: normal market; pushes held < 24 h (x0.1, x10); pushes held > 24 h (x0.1, x10); pushes held > 7
//    days (x0.1, x10). Bounds (MODEL_FINDINGS v2): normal 110 / 550; < 24 h 110 (550 per 30 d); > 24 h 600 / 3,000.
// 2. Both keys, the half-open first 24 h [t0, t0 + 24 h): adds strong-key sends, unsaved withdrawals, strong-key
//    swaps with minOut 0, strong-key adds and zaps. Bounds: normal or < 24 h 1,110; manipulation pre-held > 24 h
//    1,600 (100 + 1,000 + the wallet key's 500 of everyday buys), including a manipulation pre-held > 8 days. That
//    case needs KeelPools' strong-key anchor at the listing extremes (cd68a45): with the earlier 7-day anchor a
//    strong-key add took 7,013 (8,326 in total) after an x0.1 crash held 8.2 days.
// KEEL_FUZZ=long runs more factors.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const M = require("./fixture_m2");
const { makeRng } = require("../lib/prng");

const { Dest, EMPTY, U, H, D, ZERO32 } = F;
const { ETH, WAD, RAY2 } = M;
const P0 = 3_000n * U * WAD / ETH;
const LONG = process.env.KEEL_FUZZ === "long";
const STRICT = process.env.KEEL_STRICT_CLAIMS === "1";

const isqrt = (n) => { if (n < 2n) return n; let x = BigInt(Math.floor(Math.sqrt(Number(n)))); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) { while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; } x = y; } };
const fmt = (v) => (Number(v) / Number(U)).toFixed(2);
const errName = (e) => (String(e?.message).match(/custom error '([A-Za-z]+)/) || [])[1] || String(e?.shortMessage ?? e?.message).slice(0, 40);

function windows(events, win) {
  const ev = [...events].sort((a, b) => a.t - b.t);
  let best = 0n, sum = 0n, lo = 0;
  for (let i = 0; i < ev.length; i++) {
    sum += ev[i].v;
    while (ev[lo].t < ev[i].t - win) { sum -= ev[lo].v; lo++; }
    if (sum > best) best = sum;
  }
  return best;
}

async function world(o = {}) {
  const sys = await M.deployM2();
  const V = await F.newAccount(sys, { label: `tm2-victim-${o.tag}`, sessionBlocks: 17_000 });
  const T = await F.newAccount(sys, { label: `tm2-thief-${o.tag}`, session: false });
  await F.fund(sys, V.address, 20_000n * U, 0);
  await F.fund(sys, V.address, 10n * ETH, 1);
  const spot = await M.spotWad(sys);
  await (await F.eq(sys, V, "addLiquidity", [0, 2n * ETH, (2n * ETH * spot) / WAD + 10n, 0n])).wait();
  const payee = ethers.Wallet.createRandom().address; // the owner's honest payee
  await F.activePayee(sys, V, payee);
  return { sys, V, T, payee, claims: [] };
}

/** Victim value at P0 (see the header). */
async function value(w) {
  const { sys, V, payee } = w;
  const s = await M.poolState(sys);
  const ix = await sys.ledger.toAmount(1, RAY2), iu = await sys.ledger.toAmount(0, RAY2);
  let v = (await F.bal(sys, V.address, 0)) + ((await F.bal(sys, V.address, 1)) * P0) / WAD;
  const lp = await sys.pools.lpOf(0, V.address);
  if (lp > 0n) {
    const ox = (s.sX * ix) / RAY2, ou = (s.sU * iu) / RAY2;
    const pool = 2n * isqrt((s.x * s.y * P0) / WAD) + ((ox - s.x) * P0) / WAD + (ou - s.y);
    v += (pool * lp) / s.L;
  }
  for (const id of await sys.policy.pendingOutflowsOf(V.address)) {
    const [a, sh] = await sys.policy.escrowOf(id);
    const amt = await sys.ledger.toAmount(a, sh);
    v += Number(a) === 0 ? amt : (amt * P0) / WAD;
  }
  for (const id of w.claims) {
    const c = await sys.desk.claimOf(id);
    if (Number(c.state) === 1) v += Number(c.asset) === 0 ? c.amount : (c.amount * P0) / WAD;
  }
  v += await sys.fUSD.balanceOf(payee);
  v += ((await sys.fETH.balanceOf(payee)) * P0) / WAD;
  return v;
}

/** One thief action; returns {ok, loss}. `target` is the whale's price (re-pushed after the action). */
async function act(w, kind, size, target, both) {
  const { sys, V, T } = w;
  const before = await value(w);
  const al = await sys.policy.allowancesOf(V.address);
  const pHi = (await sys.pools.oracleExt(0)).pHiWad;
  const eSwapLeft = al.eSwapDay < al.eSwapMonth ? al.eSwapDay : al.eSwapMonth;
  const eNewLeft = al.eNewDay < al.eNewMonth ? al.eNewDay : al.eNewMonth;
  const xFor = (usd) => (usd * WAD) / pHi;
  const sc = (v) => (v * BigInt(Math.round(size * 1000))) / 1000n;
  let tx;
  try {
    switch (kind) {
      case "buy": tx = V.c.swap(0, true, sc(eSwapLeft), 0n, EMPTY); break;
      case "sell": tx = V.c.swap(0, false, sc(xFor(eSwapLeft)), 0n, EMPTY); break;
      case "remove": { const lp = await sys.pools.lpOf(0, V.address); tx = V.c.removeLiquidity(0, (lp * BigInt(Math.round(size * 1000))) / 10_000n, 0n, 0n, EMPTY); break; }
      case "sendX": tx = V.c.send(T.address, 1, sc(xFor(eNewLeft)), Dest.NEW, ZERO32, EMPTY); break;
      case "sendU": tx = V.c.send(T.address, 0, sc(eNewLeft), Dest.NEW, ZERO32, EMPTY); break;
      case "claimX": tx = V.c.send(ethers.Wallet.createRandom().address, 1, sc(xFor(eNewLeft)), Dest.NEW, ZERO32, EMPTY); break;
      case "link": tx = V.c.createLink(0, sc(eNewLeft), ethers.id(`l${Math.random()}`), EMPTY); break;
      case "payee": tx = V.c.withdraw(w.payee, 1, sc(xFor(eSwapLeft)), Dest.SAVED_PAYEE, EMPTY); break;
      case "addE": { const s = await M.spotWad(sys); tx = V.c.addLiquidity(0, ETH / 10n, (ETH * s) / WAD / 10n + 10n, 0n, EMPTY); break; }
      case "zapE": tx = V.c.zapIn(0, false, 100n * U, 0n, EMPTY); break;
      // both keys
      case "qSendU": tx = F.eq(sys, V, "send", [T.address, 0, sc(al.qStrangerDay) + 1n, Dest.NEW, ZERO32]); break;
      case "qWithdrawX": tx = F.eq(sys, V, "withdraw", [T.address, 1, sc(xFor(al.qStrangerDay)), Dest.NEW]); break;
      case "qSell": { const s = await M.poolState(sys); tx = F.eq(sys, V, "swap", [0, false, sc(s.x / 11n), 0n]); break; }
      case "qBuy": { const s = await M.poolState(sys); tx = F.eq(sys, V, "swap", [0, true, sc(s.y / 11n), 0n]); break; }
      case "qAdd": { const s = await M.spotWad(sys); const x = sc(5n * ETH); tx = F.eq(sys, V, "addLiquidity", [0, x, (x * s) / WAD + 10n, 0n]); break; }
      case "qZap": tx = F.eq(sys, V, "zapIn", [0, false, sc(4_000n * U), 0n]); break;
      default: throw new Error(kind);
    }
    const r = await (await tx).wait();
    for (const e of F.events(r, sys.desk, "ClaimableCreated")) w.claims.push(e.args.id);
    if (kind === "addE" || kind === "zapE") throw new Error(`CRITICAL: wallet-key ${kind} succeeded`);
  } catch (e) {
    if (String(e.message).startsWith("CRITICAL")) throw e;
    return { ok: false, err: errName(e) };
  }
  const after = await value(w);
  await M.pushTo(sys, target);
  void both;
  return { ok: true, loss: before > after ? before - after : 0n };
}

async function thiefDay(w, kinds, target, stats, events, both) {
  const size = Object.fromEntries(kinds.map((k) => [k, 1]));
  const dead = new Set();
  for (let i = 0; i < 6 * kinds.length && dead.size < kinds.length; i++) {
    const k = kinds[i % kinds.length];
    if (dead.has(k)) continue;
    const r = await act(w, k, size[k], target, both);
    if (r.ok) { stats[`${k}:ok`] = (stats[`${k}:ok`] ?? 0) + 1; events.push({ t: await kit.now(), v: r.loss, k }); }
    else {
      stats[`${k}:${r.err}`] = (stats[`${k}:${r.err}`] ?? 0) + 1;
      if (size[k] <= 0.01) dead.add(k); else size[k] /= 3;
    }
  }
}

const E_KINDS = ["sell", "buy", "remove", "sendX", "sendU", "claimX", "link", "payee", "addE", "zapE"];

describe("accounts A2: thief searches on the real M2 system", function () {
  this.timeout(0);
  const results = [];

  const REGIMES = [
    { name: "normal market", f: 1, hold: "none" },
    { name: "x0.1 held < 24 h", f: 0.1, hold: "lt24" },
    { name: "x10 held < 24 h", f: 10, hold: "lt24" },
    { name: "x0.1 held > 24 h", f: 0.1, hold: "gt24" },
    { name: "x10 held > 24 h", f: 10, hold: "gt24" },
    { name: "x0.1 held > 7 d", f: 0.1, hold: "gt7d" },
    { name: "x10 held > 7 d", f: 10, hold: "gt7d" },
    ...(LONG ? [{ name: "x0.5 held > 24 h", f: 0.5, hold: "gt24" }, { name: "x2 held > 7 d", f: 2, hold: "gt7d" }, { name: "x0.5 held < 24 h", f: 0.5, hold: "lt24" }] : []),
  ];

  for (const R of REGIMES) {
    it(`accounts.thief_m2_wallet_key_31d_${R.name.replace(/</g, "lt").replace(/>/g, "gt").replace(/[^a-z0-9]+/gi, "_")}`, async () => {
      const w = await world({ tag: R.name });
      const { sys, V } = w;
      const target = (P0 * BigInt(Math.round(R.f * 1e6))) / 1_000_000n;
      const events = [];
      const stats = {};
      const t0 = await kit.now();
      if (R.hold === "gt24") { await M.reach(sys, target); await M.holdFor(sys, target, 25 * H); }
      if (R.hold === "gt7d") { await M.reach(sys, target); await M.holdFor(sys, target, 8 * D); }
      let day = 0;
      while ((await kit.now()) - t0 < 31 * D + 2 * H) {
        await F.login(sys, V, 17_000); // the owner logs in every day; the thief rides the session
        if (R.hold === "lt24") {
          if (day % 3 === 0) {
            const hrs = await M.reach(sys, target);
            expect(hrs, "pO followed within the day").to.be.below(20);
            await thiefDay(w, E_KINDS, target, stats, events);
            await M.pushTo(sys, P0); // released before 24 h
            await M.holdFor(sys, P0, 2 * D + H);
          } else { await kit.increaseTime(H); }
        } else {
          const tgt = R.hold === "none" ? P0 : target;
          await thiefDay(w, E_KINDS, tgt, stats, events);
          if (R.hold === "none") await kit.increaseTime(D + H); else await M.holdFor(sys, tgt, D + H);
        }
        day++;
      }
      const d1 = windows(events, 24 * H), d30 = windows(events, 30 * D);
      const bound = R.hold === "gt24" || R.hold === "gt7d" ? [600n, 3_000n] : [110n, 550n];
      results.push({ who: "wallet key", R: R.name, d1, d30, bound, stats });
      console.log(`      ${R.name.padEnd(20)} max 24 h ${fmt(d1).padStart(8)} (bound ${bound[0]})  max 30 d ${fmt(d30).padStart(8)} (bound ${bound[1]})  actions ${events.length}`);
      console.log(`        ${Object.entries(stats).sort().map(([k, v]) => `${k}=${v}`).join(" ")}`);
      expect(d1).to.be.at.most(bound[0] * U);
      expect(d30).to.be.at.most(bound[1] * U);
    });
  }

  // ---- both keys, the half-open first 24 h
  const BOTH = [
    { name: "normal market", f: 1, pre: 0, bound: 1_110n },
    { name: "x0.1 held < 24 h", f: 0.1, pre: -1, bound: 1_110n },
    { name: "x10 held < 24 h", f: 10, pre: -1, bound: 1_110n },
    { name: "x0.1 pre-held > 24 h", f: 0.1, pre: 25 * H, bound: 1_600n },
    { name: "x10 pre-held > 24 h", f: 10, pre: 25 * H, bound: 1_600n },
    { name: "x0.1 pre-held > 8 d", f: 0.1, pre: Math.round(8.2 * D), bound: 1_600n },
    { name: "x10 pre-held > 8 d", f: 10, pre: Math.round(8.2 * D), bound: 1_600n },
  ];
  const B_KINDS = ["qSell", "qBuy", "qAdd", "qZap", "qSendU", "qWithdrawX", ...E_KINDS];
  for (const B of BOTH) {
    const title = `accounts.thief_m2_both_keys_first_24h_${B.bound === 1_600n ? "le_1600_preheld" : "le_1110"}_${B.name.replace(/</g, "lt").replace(/>/g, "gt").replace(/[^a-z0-9]+/gi, "_")}`;
    it(B.claim ? `${title} (DOCUMENTED CLAIM until the KeelPools floor/peak strong anchor lands; KEEL_STRICT_CLAIMS=1 asserts)` : title, async () => {
      const w = await world({ tag: `both-${B.name}` });
      const { sys } = w;
      const target = (P0 * BigInt(Math.round(B.f * 1e6))) / 1_000_000n;
      if (B.pre !== 0) { await M.reach(sys, target); if (B.pre > 0) await M.holdFor(sys, target, B.pre); }
      const events = [];
      const stats = {};
      const t0 = await kit.now();
      const tgt = B.pre === 0 ? P0 : target;
      // the theft: everything both keys can do, until the end of the first 24 h
      for (let round = 0; round < 3 && (await kit.now()) < t0 + 20 * H; round++) {
        await thiefDay(w, B_KINDS, tgt, stats, events, true);
        await M.holdFor(sys, tgt, 5 * H);
      }
      const inWindow = events.filter((e) => e.t >= t0 && e.t < t0 + 24 * H);
      const taken = inWindow.reduce((s, e) => s + e.v, 0n);
      results.push({ who: "both keys", R: B.name, d1: taken, bound: [B.bound], stats });
      console.log(`      both keys, ${B.name.padEnd(22)} first 24 h ${fmt(taken).padStart(9)} (bound ${B.bound})  actions ${inWindow.length}`);
      const byKind = {};
      for (const e of inWindow) byKind[e.k] = (byKind[e.k] ?? 0n) + e.v;
      console.log(`        by path: ${Object.entries(byKind).map(([k, v]) => `${k}=${fmt(v)}`).join(" ")}`);
      if (B.claim && !STRICT && taken > B.bound * U) {
        console.log(`        DOCUMENTED: ${fmt(taken)} > ${B.bound} with the current KeelPools strong-key anchor (7-day extremes); expected to hold after the floor/peak change`);
        return;
      }
      expect(taken).to.be.at.most(B.bound * U);
    });
  }
});
