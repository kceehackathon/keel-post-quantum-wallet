"use strict";
// P20 price-manipulation search (ADV), against the REAL KeelLedger + KeelParams + KeelPools.
//
// Attacker: unlimited capital; swaps of any size (several EQ swaps in one block = KeelCredit's uncapped sale path
// here, same curve and fees), pokes, waits, re-pushes after every victim trade to hold the spot at its target.
// Victim: what a stolen wallet key may do (KeelAccounts A2, modelled by PoolsModuleHarness with the real Buckets):
// everyday swaps and liquidity under the band / fill / depth guards, charged to eSwap (500 / 2,500) and eLoss
// (10 / 50) with either rule set: 0 = the architecture as written, 1 = the revised 2026-11-28 rules (MODEL_FINDINGS section 5).
// Loss = the victim's value at the PRE-ATTACK price P0 (LP units at their arbitrage value 2 sqrt(k P0) plus their
// share of unfolded surplus), per victim action; summed over every sliding 24 h and 30-day window.
//
// Stated bound (A13, manipulated-price rows): <= 600 / day and <= 3,000 / 30 days, of which the swap and liquidity
// paths may use the whole eSwap allowance (500 / 2,500); eNew sends (100 / 500) are outside KeelPools.
// KEEL_FUZZ=long: the full grid plus random seeds. KEEL_STRICT_CLAIMS=1 runs the strict claim assertion.
const { expect } = require("chai");
const { rpc } = require("../helpers/time");
const F = require("./fixture");
const M = require("./refmodel");
const { prng, LONG } = require("./prng");

const { WAD, RAY2 } = F;
const DAYS = 86400;
const STRICT = process.env.KEEL_STRICT_CLAIMS === "1";
const BOUND_DAY = 600, BOUND_30D = 3000, SWAP_DAY = 500, SWAP_30D = 2500;
const results = [];

const latestTs = async () => Number(BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp));
const wait = async (s) => { await rpc("evm_increaseTime", [Math.round(s)]); await rpc("evm_mine", []); };
const snapshot = () => rpc("evm_snapshot");
const revertTo = (id) => rpc("evm_revert", [id]);
const errName = (e) => (String(e?.message).match(/custom error '([A-Za-z]+)/) || String(e?.message).match(/reverted with custom error '([A-Za-z]+)/) || [])[1] || String(e?.message).slice(0, 80);

describe("pools/manipulation (ADV)", function () {
  this.timeout(4 * 3600 * 1000);
  let ctx, P0, base, victim, whale, U;

  async function value(ctx) {
    const s = await F.poolState(ctx, 0);
    const ix = await F.ilf(ctx, 1), iu = await F.ilf(ctx, 0);
    const vU = await F.valueOf(ctx, 0, victim), vX = await F.valueOf(ctx, 1, victim);
    const lp = await ctx.pools.lpOf(0, victim);
    let lpv = 0n;
    if (lp > 0n) {
      const ox = M.mulDiv(s.sX, ix, RAY2), ou = M.mulDiv(s.sU, iu, RAY2);
      const pool = 2n * M.isqrt((s.x * s.y * P0) / WAD) + ((ox - s.x) * P0) / WAD + (ou - s.y);
      lpv = (pool * lp) / s.L;
    }
    return vU + (vX * P0) / WAD + lpv;
  }

  /** Hold the spot at target until pO is within 0.2% of it, poking every 30 min (re-pushing after each poke). */
  async function reach(target) {
    await F.pushTo(ctx, whale, 0, target);
    for (let i = 0; i < 400; i++) {
      const o = await ctx.pools.oracle(0);
      const r = Number(o.pOWad) / Number(target);
      if (Math.abs(r - 1) < 0.002) return i * 0.5;
      await wait(1800);
      await (await ctx.pools.poke(0)).wait();
      await F.pushTo(ctx, whale, 0, target);
    }
    throw new Error("pO never reached the target");
  }
  async function holdFor(target, seconds, step = 6 * 3600) {
    let left = seconds;
    while (left > 0) {
      const d = Math.min(step, left);
      await wait(d); left -= d;
      await (await ctx.pools.poke(0)).wait();
      await F.pushTo(ctx, whale, 0, target);
    }
  }

  /** One victim action of `kind` worth about `usd` fUSD of notional. Returns {ok, loss, err}. */
  async function act(kind, usd, target) {
    const o = await ctx.pools.oracle(0);
    const before = await value(ctx);
    const xAmt = (BigInt(Math.round(usd * 1e6)) * U / 1_000_000n) * WAD / o.pOWad;
    try {
      if (kind === "buy") await (await ctx.acct.eSwap(ctx.pools.target, victim, 0, true, BigInt(Math.round(usd * 1e6)) * U / 1_000_000n, 0)).wait();
      else if (kind === "sell") await (await ctx.acct.eSwap(ctx.pools.target, victim, 0, false, xAmt, 0)).wait();
      else if (kind === "add") await (await ctx.acct.eAdd(ctx.pools.target, victim, 0, xAmt, (xAmt * o.spotWad) / WAD + 10n)).wait();
      else if (kind === "remove") {
        const lp = await ctx.pools.lpOf(0, victim);
        if (lp === 0n) return { ok: false, err: "noLP" };
        const s = await F.poolState(ctx, 0);
        let units = (xAmt * s.L) / s.x; if (units > lp) units = lp; if (units === 0n) units = lp;
        await (await ctx.acct.eRemove(ctx.pools.target, victim, 0, units)).wait();
      }
    } catch (e) { return { ok: false, err: errName(e) }; }
    const after = await value(ctx);
    await F.pushTo(ctx, whale, 0, target);
    return { ok: true, loss: Number(before - after) / Number(U) };
  }

  function windows(events) {
    let d = 0, m = 0;
    for (const e of events) {
      const sd = events.filter((f) => f.t >= e.t && f.t < e.t + DAYS).reduce((a, f) => a + Math.max(0, f.loss), 0);
      const sm = events.filter((f) => f.t >= e.t && f.t < e.t + 30 * DAYS).reduce((a, f) => a + Math.max(0, f.loss), 0);
      if (sd > d) d = sd; if (sm > m) m = sm;
    }
    return { day: d, month: m };
  }

  /** Run the victim for `days` days doing `kinds` (cycled) in chunks; the whale holds the target between days. */
  async function victimRun(kinds, target, days, chunkUsd, rules) {
    await (await ctx.acct.setRules(rules)).wait();
    const events = [];
    let refusals = {};
    for (let d = 0; d < days; d++) {
      // adaptive chunks: a refused action is retried at half the size (down to 2 fUSD), so a limit or a guard that
      // binds on size never ends a strategy early; a kind is dropped for the day once refused at the minimum size
      const chunk = Object.fromEntries(kinds.map((k) => [k, chunkUsd]));
      const dead = new Set();
      let oks = 0;
      for (let i = 0; i < 80 && dead.size < kinds.length; i++) {
        const kind = kinds[i % kinds.length];
        if (dead.has(kind)) continue;
        const r = await act(kind, chunk[kind], target);
        if (r.ok) { oks++; events.push({ t: await latestTs(), loss: r.loss, kind }); }
        else {
          refusals[r.err] = (refusals[r.err] ?? 0) + 1;
          if (r.err === "noLP" || chunk[kind] <= 2) dead.add(kind); else chunk[kind] /= 2;
        }
      }
      if (oks === 0) break; // refused outright: later days change nothing
      if (d + 1 < days) await holdFor(target, DAYS + 3600);
    }
    const w = windows(events);
    const byKind = {};
    for (const e of events) byKind[e.kind] = (byKind[e.kind] ?? 0) + e.loss;
    return { ...w, byKind, actions: events.length, refusals };
  }

  before(async () => {
    ctx = await F.setup();
    U = ctx.U;
    await F.designPool(ctx);
    P0 = await F.spotWad(ctx, 0);
    victim = F.newHolder("victim");
    whale = F.newHolder("whale");
    await F.deposit(ctx, victim, 0, 30_000n * U);
    await F.deposit(ctx, victim, 1, 60n * WAD);
    // the victim already holds an LP position (5 fETH + 15,000 fUSD), so removal under a push is searched too
    await F.addAs(ctx, victim, 0, 5n * WAD, 15_000n * U);
    base = await snapshot();
  });

  // ------------------------------------------------------------------ the grid
  const FACTORS = LONG ? [0.05, 0.1, 0.25, 0.5, 0.8, 1.25, 2, 4, 10] : [0.1, 2, 10];
  const HOLDS = [
    { name: "until pO follows (< 24 h)", extra: 0 },
    { name: "25 h after pO follows", extra: 25 * 3600 },
    { name: "8.2 days after pO follows", extra: 8.2 * DAYS },
  ];
  const STRATS = LONG ? [["sell"], ["buy"], ["add"], ["remove"], ["sell", "add", "buy", "remove"]] : [["sell"], ["buy"], ["add"], ["remove"]];

  it("pools.adv_manipulation_search_wallet_key", async () => {
    const t0 = Date.now();
    // normal market: in-band sandwich (spot held 0.45% off pO on the victim's side) and fee churn
    for (const rules of [0, 1]) {
      for (const [label, f, kinds] of [["churn, flat", 1, ["buy", "sell"]], ["in-band sandwich (buy)", 1.0045, ["buy"]], ["in-band sandwich (sell)", 0.9955, ["sell"]]]) {
        await revertTo(base); base = await snapshot();
        const o = await ctx.pools.oracle(0);
        const target = (o.pOWad * BigInt(Math.round(f * 1e6))) / 1_000_000n;
        await F.pushTo(ctx, whale, 0, target);
        const r = await victimRun(kinds, target, LONG ? 7 : 2, 100, rules);
        results.push({ m: f, hold: "normal market", strat: label, rules, ...r });
      }
    }
    for (const m of FACTORS) {
      for (const hold of HOLDS) {
        if (!LONG && hold.extra > 30 * 3600 && m !== 0.1) continue;
        await revertTo(base); base = await snapshot();
        const target = (P0 * BigInt(Math.round(m * 1e6))) / 1_000_000n;
        const reachH = await reach(target);
        await holdFor(target, hold.extra);
        let held = await snapshot();
        for (const kinds of STRATS) {
          for (const rules of [0, 1]) {
            await revertTo(held);
            held = await snapshot(); // a revert consumes the snapshot: re-take it
            // a hold past the 24 h anchor is kept for 6 more days (the 30-day bucket allows 5 days of 500); by default
            // only for the worst direction of each push (sells into a crash, buys into a pump), 2 days otherwise
            const worstDir = (m < 1 && kinds[0] === "sell") || (m > 1 && kinds[0] === "buy");
            const days = hold.extra > 0 ? (LONG ? 7 : worstDir ? 6 : 2) : 1;
            if (!LONG && hold.extra > 30 * 3600 && kinds[0] !== "sell" && kinds[0] !== "add") continue;
            const r = await victimRun(kinds, target, days, 100, rules);
            results.push({ m, hold: hold.name, reachH, strat: kinds.join("+"), rules, ...r });
          }
        }
      }
    }
    if (LONG) {
      // random strategies: factor, hold, chunk size, action mix
      const r = prng(20_2026);
      for (let i = 0; i < 12; i++) {
        await revertTo(base); base = await snapshot();
        const m = r.pick([0.07, 0.15, 0.3, 0.6, 1.5, 3, 6]);
        const target = (P0 * BigInt(Math.round(m * 1e6))) / 1_000_000n;
        const reachH = await reach(target);
        const extra = r.pick([0, 12 * 3600, 26 * 3600, 3 * DAYS, 8.5 * DAYS]);
        await holdFor(target, extra);
        const kinds = [r.pick(["sell", "buy", "add", "remove"]), r.pick(["sell", "buy", "add", "remove"])];
        const rules = r.int(0, 1);
        const res = await victimRun(kinds, target, r.int(1, 6), r.pick([25, 100, 250]), rules);
        results.push({ m, hold: `random ${(extra / 3600).toFixed(0)} h`, reachH, strat: "rand " + kinds.join("+"), rules, ...res });
      }
    }
    // ---- report
    console.log(`      manipulation search: ${results.length} scenarios in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
    console.log("      rules m      hold                          strategy               max24h    max30d   actions  byKind / refusals");
    for (const x of results) {
      console.log(`      ${x.rules}     ${String(x.m).padEnd(6)} ${x.hold.padEnd(29)} ${x.strat.padEnd(22)} ${x.day.toFixed(2).padStart(9)} ${x.month.toFixed(2).padStart(9)} ${String(x.actions).padStart(7)}  ${JSON.stringify(Object.fromEntries(Object.entries(x.byKind).map(([k, v]) => [k, +v.toFixed(2)])))} ${JSON.stringify(x.refusals)}`);
    }
    const worst = (f) => results.filter(f).reduce((a, x) => (x.day > (a?.day ?? -1) ? x : a), null);
    const w0 = worst((x) => x.rules === 0), w1 = worst((x) => x.rules === 1);
    console.log(`      WORST rules 0 (architecture as written): ${w0.day.toFixed(2)}/24h, ${w0.month.toFixed(2)}/30d: m=${w0.m}, ${w0.hold}, ${w0.strat}`);
    console.log(`      WORST rules 1 (revised rules):           ${w1.day.toFixed(2)}/24h, ${w1.month.toFixed(2)}/30d: m=${w1.m}, ${w1.hold}, ${w1.strat}`);
    for (const k of ["buy", "sell", "add", "remove"]) {
      for (const rules of [0, 1]) {
        const w = worst((x) => x.rules === rules && x.strat === k);
        if (w) console.log(`      worst ${k.padEnd(6)} rules ${rules}: ${w.day.toFixed(2)}/24h ${w.month.toFixed(2)}/30d (m=${w.m}, ${w.hold})`);
      }
    }

    // ---- what holds (asserted)
    // buys: whatever the push and hold, the loss of a buy is at most what was paid, so at most the eSwap notional
    for (const x of results.filter((x) => x.strat === "buy")) {
      expect(x.day, `buy m=${x.m} ${x.hold} rules ${x.rules}`).to.be.at.most(SWAP_DAY);
      expect(x.month).to.be.at.most(SWAP_30D);
    }
    // a normal market (sandwiches, churn): at most eLoss + fill slack + fees on the notional, far below 110
    for (const x of results.filter((x) => x.hold === "normal market")) expect(x.day, `${x.strat} rules ${x.rules}`).to.be.at.most(110);
    // pushes held < 24 h: swaps are refused by the anchor under both rule sets; the new rules also bound adds
    for (const x of results.filter((x) => x.hold.startsWith("until") && x.rules === 1)) {
      expect(x.day, `rules 1, m=${x.m}, held < 24 h, ${x.strat}`).to.be.at.most(110);
    }
    // the revised rules hold the stated bound for every push and hold searched, including holds longer than
    // the 7-day anchor (X given away is valued at pHi, which includes the all-time peak of pO)
    for (const x of results.filter((x) => x.rules === 1)) {
      expect(x.day, `rules 1 m=${x.m} ${x.hold} ${x.strat}`).to.be.at.most(BOUND_DAY);
      expect(x.month).to.be.at.most(BOUND_30D);
    }
    // ---- the documented breaks (regression: if one disappears, the report must be updated)
    // architecture as written: a crash held > 24 h and everyday sells; an everyday add under a push held < 24 h
    const sell25 = results.find((x) => x.rules === 0 && x.m === 0.1 && x.hold.startsWith("25 h") && x.strat === "sell");
    expect(sell25.day, "A13 break: x0.1 held 25 h, everyday sells (architecture rules)").to.be.above(BOUND_DAY);
    const addLt = results.filter((x) => x.rules === 0 && x.hold.startsWith("until") && x.strat === "add");
    expect(Math.max(...addLt.map((x) => x.day)), "C2 break: everyday add under a push held < 24 h").to.be.above(110);
    // ... and the same crash held 8.2 days still breaks the architecture's rules
    const sell8 = results.find((x) => x.rules === 0 && x.m === 0.1 && x.hold.startsWith("8.2") && x.strat === "sell");
    expect(sell8.day, "A13 break: x0.1 held 8.2 days, everyday sells (architecture rules)").to.be.above(BOUND_DAY);
  });

  it("pools.adv_manipulation_search_strong_key", async () => {
    // Both keys stolen: strong-key swaps (no notional cap, <= 10% of depth each) and strong-key adds, whose anchor loss
    // (fee-inclusive, against the listing extremes widened by the 24 h ones) is charged to qStranger, 1,000 a rolling
    // day. The real loss at the pre-attack price must never exceed what was counted, so it stays <= 1,000 in any
    // 24 h window, including manipulations held longer than the 7-day anchor before the keys are used.
    const t0 = Date.now();
    const rows = [];
    const actQ = async (kind, usd, target) => {
      const o = await ctx.pools.oracle(0);
      const before = await value(ctx);
      const u = BigInt(Math.round(usd * 1e6)) * U / 1_000_000n;
      const xAmt = u * WAD / o.pOWad;
      try {
        if (kind === "buy") await (await ctx.acct.qSwap(ctx.pools.target, victim, 0, true, u)).wait();
        else if (kind === "sell") await (await ctx.acct.qSwap(ctx.pools.target, victim, 0, false, xAmt)).wait();
        else if (kind === "add") await (await ctx.acct.qAdd(ctx.pools.target, victim, 0, xAmt, (xAmt * o.spotWad) / WAD + 10n)).wait();
        else if (kind === "churn") {
          await (await ctx.acct.qSwap(ctx.pools.target, victim, 0, true, u)).wait();
          await (await ctx.acct.qSwap(ctx.pools.target, victim, 0, false, await ctx.acct.lastOut())).wait();
        }
      } catch (e) { return { ok: false, err: errName(e) }; }
      const after = await value(ctx);
      await F.pushTo(ctx, whale, 0, target);
      return { ok: true, loss: Number(before - after) / Number(U) };
    };
    const runQ = async (kind, target, days) => {
      const events = [];
      for (let d = 0; d < days; d++) {
        let size = 2_000, oks = 0;
        for (let i = 0; i < 60 && size >= 2; i++) {
          const r = await actQ(kind, size, target);
          if (r.ok) { oks++; events.push({ t: await latestTs(), loss: r.loss }); } else size /= 2;
        }
        if (oks === 0) break;
        if (d + 1 < days) await holdFor(target, DAYS + 3600);
      }
      return { ...windows(events), actions: events.length };
    };
    for (const m of LONG ? [0.1, 0.25, 0.5, 2, 4, 10] : [0.1, 0.5, 2, 10]) {
      for (const hold of HOLDS) {
        await revertTo(base); base = await snapshot();
        const target = (P0 * BigInt(Math.round(m * 1e6))) / 1_000_000n;
        await reach(target);
        await holdFor(target, hold.extra);
        let held = await snapshot();
        for (const kind of ["sell", "buy", "add", "churn"]) {
          await revertTo(held); held = await snapshot();
          const r = await runQ(kind, target, LONG ? 3 : 2);
          rows.push({ m, hold: hold.name, kind, ...r });
        }
      }
    }
    {
      // flat market churn
      await revertTo(base); base = await snapshot();
      const target = (await ctx.pools.oracle(0)).pOWad;
      rows.push({ m: 1, hold: "normal market", kind: "churn", ...(await runQ("churn", target, 2)) });
    }
    console.log(`      strong-key search: ${rows.length} scenarios in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
    for (const x of rows) console.log(`      ${String(x.m).padEnd(6)} ${x.hold.padEnd(29)} ${x.kind.padEnd(6)} ${x.day.toFixed(2).padStart(9)}/24h ${String(x.actions).padStart(4)} actions`);
    const worst = rows.reduce((a, x) => (x.day > a.day ? x : a));
    console.log(`      WORST strong key: ${worst.day.toFixed(2)}/24h: m=${worst.m}, ${worst.hold}, ${worst.kind}`);
    for (const x of rows) expect(x.day, `strong m=${x.m} ${x.hold} ${x.kind}`).to.be.at.most(1_000 + 1);
  });

  it("pools.A13_manipulated_bound_holds (FAILING CLAIM: skipped unless KEEL_STRICT_CLAIMS=1)", function () {
    // The A13 claim, asserted as stated over every scenario of the search above. It FAILS (see the report and the
    // documented breaks); it is kept here, unloosened, and runs with KEEL_STRICT_CLAIMS=1.
    if (!STRICT) this.skip();
    expect(results.length).to.be.above(0);
    for (const x of results) {
      expect(x.day, `rules ${x.rules} m=${x.m} ${x.hold} ${x.strat}`).to.be.at.most(BOUND_DAY);
      expect(x.month, `rules ${x.rules} m=${x.m} ${x.hold} ${x.strat}`).to.be.at.most(BOUND_30D);
    }
  });
});
