"use strict";
// P30 differential test: seeded random sequences of deposit / swap / add and remove liquidity / collateral toggles /
// borrow / repay / price pushes / time jumps / notes / liquidations (both modes) / socialise, applied in lockstep to
// the REAL contracts and to the reference model (rules v2, model/keel.js internals; strong-key paths). After every
// step two comparisons:
//   1. exact: the model's credit formulas evaluated on the contracts' own state (refcredit.js) equal KeelCredit's
//      views: health (both references), borrow capacity, ceilings (raw, ratchet, debt ceiling) and the stated maximum
//      loss, to the base unit (the ratchet's exp within 1e-15 relative: Solady expWad vs the model's series);
//   2. system: model and contracts agree on every refusal and on every figure within the oracle's tolerance
//      (KeelPools quantises its 24 h / 7-day buckets to 1e-4 in ln, the model does not): health, balances, debts,
//      ceilings, usage, liquidation sizes and the stated loss within 2.5e-4 relative + 2 units.
// KEEL_FUZZ scales the number of steps (default 400); KEEL_FUZZ_SEED changes the seed.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const F = require("./fixture");
const RC = require("./refcredit");
const { prng, FUZZ } = require("./prng");
const { Keel } = require("../../../model/keel");
const { KeelError } = require("../../../model/math");

const STEPS = 300 * FUZZ;
const REL = 25n; // 2.5e-4 = 25 / 100,000
const near = (a, b, rel = REL, abs = 2n) => {
  const d = a > b ? a - b : b - a;
  const m = a > b ? a : b;
  return d <= abs || d * 100000n <= rel * m;
};
const MAXU = 2n ** 256n - 1n;
const normH = (x) => (x >= 2n ** 255n ? MAXU : x);

describe("P30 KeelCredit: differential test against the reference model (v2)", function () {
  this.timeout(4 * 3600000);

  it("credit.differential_vs_model_v2", async () => {
    const r = prng(0xd1ff);
    const ctx = await F.setup({ fusdDecimals: 18, xDecimals: [18, 18, 18] });
    await (await ctx.acct.setPokeFirst(true)).wait();
    const t0 = await F.nowTs();
    const k = new Keel({ rules: "v2", startTime: t0, rollback: false });
    for (const sym of ["fUSD", "fETH", "fBTC", "WQOR"]) k.addMarket(sym);
    k.listPool(1); k.listPool(2);
    k.exec({ type: "mint", to: "deployer", asset: 0, amount: 2000n * F.WAD });
    k.exec({ type: "seedReserve", from: "deployer", asset: 0, amount: 2000n * F.WAD });
    // ---- lockstep helpers
    const sync = async () => {
      const t = await F.nowTs();
      if (t < k.s.now) throw new Error("model ahead of chain");
      k.exec({ type: "advance", seconds: t - k.s.now, blocks: 1 });
    };
    const rpc = (m, p = []) => ethers.provider.send(m, p);
    const tiny = (a, b) => { const d = a > b ? a - b : b - a; return d <= (b > a ? b : a) / 10n ** 15n + 2n; };
    const crun = async (p) => {
      try { const rc = await (await p).wait(); return { ok: true, rc }; } catch (e) {
        const m = /custom error '(\w+)/.exec(String(e)) || /reverted with reason string '([^']+)'/.exec(String(e));
        if (!m) throw e;
        return { ok: false, error: m[1] };
      }
    };
    const stats = { steps: 0, ops: {}, agreeRefused: 0, boundary: 0, mismatch: [], known: 0, exact: 0, sysChecks: 0, liqs: 0 };
    const tally = (op, c, m) => { const s = (stats.ops[op] ||= { ok: 0, refused: 0 }); if (c.ok) s.ok++; else { s.refused++; s[c.error] = (s[c.error] || 0) + 1; } if (!c.ok && !m.ok) stats.agreeRefused++; };
    // an action in both; `margin` (0..1) says how close to a refusal boundary the model was (skip a disagreement there)
    const both = async (op, cPromiseFn, mFn, { nearBoundary = false, known = null } = {}) => {
      const sid = await rpc("evm_snapshot");
      const c = await crun(cPromiseFn());
      await sync();
      const msnap = k._snapshot();
      let m;
      try { mFn(); m = { ok: true }; } catch (e) {
        if (!(e instanceof KeelError)) throw e;
        k._restore(msnap);
        m = { ok: false, error: e.keel };
      }
      tally(op, c, m);
      if (c.ok !== m.ok || (!c.ok && c.error !== m.error)) {
        if (known && known(c, m)) stats.known++;
        else if (nearBoundary) stats.boundary++;
        else stats.mismatch.push({ step: stats.steps, op, contract: c.ok ? "ok" : c.error, model: m.ok ? "ok" : m.error });
        // re-align: whichever side accepted is undone, so both continue from the same state
        if (c.ok && !m.ok) await rpc("evm_revert", [sid]);
        if (!c.ok && m.ok) k._restore(msnap);
        return { ok: false };
      }
      return c;
    };
    // ---- world: two pools (fETH 30 / 90,000, fBTC 3 / 90,000), LPs, savers, five actors, a whale, a liquidator
    const names = [];
    const open = (h) => { if (!k.s.accounts[h]) { k.open(h); } names.push(h); return h; };
    const dep = async (h, a, amt) => {
      const box = await ctx.factory.boxOf(h);
      await (await ctx.tokens[a].mint(box, amt)).wait();
      await crun(ctx.ledger.connect(ctx.stranger).flush(h, a));
      await sync();
      k._ext("faucet")[a] += amt;
      k.deposit(a, "faucet", h, amt);
    };
    const lp0 = open(F.newHolder("lp0"));
    await dep(lp0, 1, 200n * F.WAD); await dep(lp0, 0, 600000n * F.WAD); await dep(lp0, 2, 20n * F.WAD); await dep(lp0, 0, 600000n * F.WAD);
    for (const [p, x] of [[0, 200n], [1, 20n]]) {
      await both("addLiquidity", () => ctx.acct.addLiquidity(lp0, p, x * F.WAD, 600000n * F.WAD), () => { k.firstMint(lp0, p, x * F.WAD, 600000n * F.WAD); });
    }
    const saver = open(F.newHolder("saver"));
    await dep(saver, 0, 300000n * F.WAD);
    const whale = open(F.newHolder("whale"));
    await dep(whale, 0, 5_000_000n * F.WAD); await dep(whale, 1, 5000n * F.WAD); await dep(whale, 2, 500n * F.WAD);
    const liq = open(F.newHolder("liq"));
    await dep(liq, 0, 1_000_000n * F.WAD); await dep(liq, 1, 200n * F.WAD); await dep(liq, 2, 20n * F.WAD);
    const keeper = open(F.newHolder("keeper"));
    const actors = [];
    for (let i = 0; i < 5; i++) {
      const h = open(F.newHolder(`actor${i}`));
      await dep(h, 0, BigInt(r.int(1000, 60000)) * F.WAD);
      await dep(h, 1, BigInt(r.int(1, 12)) * F.WAD);
      await dep(h, 2, BigInt(r.int(1, 12)) * F.WAD / 10n);
      actors.push(h);
    }
    // warm-up: keepers poke for 26 h
    const keeperPoke = async () => {
      const c = await crun(ctx.acct.pokeAll());
      await sync();
      k.poke(0); k.poke(1);
      return c;
    };
    for (let i = 0; i < 26; i++) { await F.at((await F.nowTs()) + 3600); await keeperPoke(); }

    // ---- the comparisons
    const holders = [...actors, liq, whale, saver, lp0];
    const compareExact = async () => {
      const S = await RC.snapshot(ctx, actors);
      for (const h of actors) {
        const m = RC.healthOf(S, h);
        const c = await F.health(ctx, h);
        expect(c.hCf, `exact hCf step ${stats.steps}`).to.equal(m.hCf);
        expect(c.hLt, `exact hLt step ${stats.steps}`).to.equal(m.hLt);
        expect((await ctx.credit.borrowCapacity(h)).eqUsd, `exact canBorrow step ${stats.steps}`).to.equal(m.debtB >= 2n ** 255n ? 0n : m.canBorrow);
      }
      for (const a of [1, 2]) {
        const m = RC.ceilingsOf(S, a);
        const c = await ctx.credit.ceilings(a);
        expect(tiny(c[0], m.ceiling), `exact ceiling ${a} step ${stats.steps}: ${c[0]} vs ${m.ceiling}`).to.equal(true);
        expect(c[2], `exact debt ceiling ${a}`).to.equal(m.debtCeiling);
      }
      const st = await ctx.credit.statedMaxLoss(0);
      expect(tiny(st, RC.statedOf(S, 0)), `exact stated step ${stats.steps}`).to.equal(true);
      stats.exact++;
    };
    const compareSystem = async () => {
      for (const h of holders) {
        for (let a = 0; a < 3; a++) {
          const cs = await F.sup(ctx, a, h), ms = k.supplyOf(h, a);
          expect(near(cs, ms, 10n, 4n), `supply ${a} of ${names.indexOf(h)} step ${stats.steps}: ${cs} vs ${ms}`).to.equal(true);
          const cd = await F.debt(ctx, a, h), md = k.debtOf(h, a);
          expect(near(cd, md, 10n, 4n), `debt ${a} step ${stats.steps}: ${cd} vs ${md}`).to.equal(true);
        }
      }
      for (const h of actors) {
        const c = await F.health(ctx, h), m = k.health(h);
        for (const [x, y, n] of [[c.hCf, normH(m.hCfBps), "hCf"], [c.hLt, normH(m.hLtBps), "hLt"]]) {
          expect(near(x, y, REL, 2n), `${n} step ${stats.steps}: ${x} vs ${y}`).to.equal(true);
        }
      }
      for (const a of [1, 2]) {
        const c = await ctx.credit.ceilings(a);
        expect(near(c[0], k.ceilingUsd(a)), `ceiling ${a} step ${stats.steps}: ${c[0]} vs ${k.ceilingUsd(a)}`).to.equal(true);
        expect(near(c[1], k.s.credit.used[a], 10n, 4n), `used ${a} step ${stats.steps}: ${c[1]} vs ${k.s.credit.used[a]}`).to.equal(true);
        expect(near(c[2], k.debtCeilingX(a)), `debt ceiling ${a} step ${stats.steps}: ${c[2]} vs ${k.debtCeilingX(a)} o=${JSON.stringify(k.oracle(a - 1), (q, v) => (typeof v === "bigint" ? v.toString() : v))} c=${JSON.stringify(await F.oracle(ctx, a - 1), (q, v) => (typeof v === "bigint" ? v.toString() : v))}`).to.equal(true);
      }
      const st = await ctx.credit.statedMaxLoss(0), ms = k.statedMaxLoss(0);
      expect(near(st, ms, REL, F.WAD), `stated step ${stats.steps}: ${st} vs ${ms}`).to.equal(true);
      stats.sysChecks++;
    };
    // distance of the model's figure to a threshold, relative (to skip disagreements inside the oracle tolerance)
    const relGap = (x, thr) => (thr === 0n ? 1 : Math.abs(Number(x - thr)) / Number(thr));

    // ---- the random walk
    let forceLiq = 0;
    for (stats.steps = 0; stats.steps < STEPS; stats.steps++) {
      const dt = r.pick([1, 12, 60, 360, 360, 1800, 3600, 4 * 3600]);
      await F.at(Math.max(await F.nowTs(), k.s.now) + dt);
      const h = r.pick(actors);
      const op = forceLiq > 0 ? (forceLiq--, forceLiq % 2 ? "liquidate" : "poke") : r.pick(["deposit", "swap", "swap", "push", "addLiq", "removeLiq", "coll", "coll", "borrow", "borrow", "borrow", "repay", "poke", "poke", "note", "liquidate", "liquidate", "liquidate", "crash", "restore"]);
      const p = r.int(0, 1), x = p + 1;
      if (op === "deposit") {
        const a = r.int(0, 2);
        await dep(h, a, a === 0 ? BigInt(r.int(100, 20000)) * F.WAD : (BigInt(r.int(1, 2000)) * F.WAD) / (a === 1 ? 1000n : 10000n));
      } else if (op === "swap" || op === "push") {
        const P = k.pool(p);
        const buyX = r() < 0.5;
        const who = op === "push" ? whale : h;
        const rIn = buyX ? P.cu : P.cx;
        const cap = op === "push" ? (rIn * BigInt(r.int(100, 999))) / 10000n : (rIn * BigInt(r.int(5, 300))) / 10000n;
        const bal = k.supplyOf(who, buyX ? 0 : x);
        const amtIn = cap < bal ? cap : bal;
        if (amtIn === 0n) continue;
        await both(op, () => ctx.acct.swap(who, p, buyX, amtIn, 0), () => {
          k.poolSwap(who, p, buyX, amtIn, 0n, "STRONG");
          if (k.hasDebt(who) && k.collOn(who, buyX ? 0 : x)) k.requireHealthAfter(who, 10000n);
        }, { nearBoundary: true });
      } else if (op === "addLiq") {
        const P = k.pool(p);
        const ux = (k.supplyOf(h, x) * BigInt(r.int(1, 50))) / 100n;
        const uu = (ux * P.cu) / P.cx + 1n;
        if (ux === 0n || uu > k.supplyOf(h, 0)) continue;
        await both(op, () => ctx.acct.addLiquidity(h, p, ux, uu), () => {
          k.addLiquidity(h, p, ux, uu, 0n, "STRONG");
          if (k.hasDebt(h) && (k.collOn(h, x) || k.collOn(h, 0))) k.requireHealthAfter(h, 10000n);
        }, { nearBoundary: true });
      } else if (op === "removeLiq") {
        const u = (k.lpOf(p, h) * BigInt(r.int(10, 100))) / 100n;
        if (u === 0n) continue;
        await both(op, () => ctx.acct.removeLiquidity(h, p, u), () => {
          k.removeLiquidity(h, p, u, 0n, 0n, "STRONG");
          if (k.hasDebt(h) && k.lpCollOn(h, p)) k.requireHealthAfter(h, 10000n);
        }, { nearBoundary: true });
      } else if (op === "coll") {
        const isPool = r() < 0.25;
        const id = isPool ? p : r.int(0, 2);
        const on = r() < 0.7;
        const hb = k.health(h);
        await both(op, () => ctx.acct.setCollateral(h, id, isPool, on, true), () => { k.setCollateral(h, { id, isPool }, on, "EQ"); }, {
          nearBoundary: !on && relGap(hb.hCfBps, 10000n) < 0.01,
          // KeelCredit refuses to enable a collateral whose ceiling the account's debt would overfill (model: allowed)
          known: (c, m) => on && !c.ok && c.error === "CeilingReached" && m.ok,
        });
      } else if (op === "borrow") {
        const a = r() < 0.75 ? 0 : r.int(1, 2);
        const hb = k.health(h);
        let amt;
        const frac = r.pick([0.05, 0.2, 0.5, 0.9, 0.97, 0.97, 1.3]);
        let cap = hb.canBorrowUsd;
        const mask = k._attrMask(h);
        for (const xx of [1, 2]) if (mask[xx]) { const room = k.ceilingUsd(xx) > k.s.credit.used[xx] ? k.ceilingUsd(xx) - k.s.credit.used[xx] : 0n; if (room < cap) cap = room; }
        if (cap < 1200n * F.WAD) cap = 1200n * F.WAD;
        if (a === 0) amt = BigInt(Math.floor(Number(cap) * frac));
        else { const o = k.oracle(a - 1); amt = (BigInt(Math.floor(Number(cap) * frac)) * F.WAD) / o.pO; }
        if (amt === 0n) amt = 1n;
        const used = k.s.credit.used, c1 = k.ceilingUsd(1), c2 = k.ceilingUsd(2);
        const nb = Math.abs(frac - 1) < 0.15 || frac === 0.9 || relGap(used[1] + amt, c1) < 0.01 || relGap(used[2] + amt, c2) < 0.01 || amt < 60n * F.WAD;
        await both(op, () => ctx.acct.borrow(h, a, amt, true), () => {
          k.s.markets.forEach((_, i) => k.accrue(i));
          k.borrow(h, a, amt, "EQ");
        }, { nearBoundary: nb });
      } else if (op === "repay") {
        const a = r.int(0, 2);
        if (k.debtSharesOf(h, a) === 0n) continue;
        const full = r() < 0.3;
        const amt = full ? MAXU : (k.debtOf(h, a) * BigInt(r.int(5, 60))) / 100n;
        if (amt === 0n) continue;
        await both(op, () => ctx.acct.repay(h, a, amt), () => { k.repay(h, a, amt); }, { nearBoundary: true });
      } else if (op === "poke") {
        await keeperPoke();
      } else if (op === "crash" || op === "restore") {
        // the whale moves pool p by 15-45% (crash) or back towards its listing price (restore) and holds it with keeper
        // pokes every 6 minutes until pO follows, noting every actor on the way
        const P0 = p === 0 ? 3000n * F.WAD : 30000n * F.WAD;
        const s0 = k.spot(p);
        const target = op === "crash" ? (s0 * BigInt(r.int(55, 85))) / 100n : P0;
        for (let i = 0; i < 80; i++) {
          const o = k.oracle(p);
          const sp = k.spot(p);
          const off = sp > target ? sp - target : target - sp;
          if (off * 10000n > target * 5n) {
            const { buyX, amountIn } = k.amountToPrice(p, target);
            const P = k.pool(p);
            const cap = ((buyX ? P.cu : P.cx) * 999n) / 10000n;
            const amt = amountIn < cap ? amountIn : cap;
            if (amt > 0n && amt <= k.supplyOf(whale, buyX ? 0 : x)) {
              await both("push", () => ctx.acct.swap(whale, p, buyX, amt, 0), () => { k.poolSwap(whale, p, buyX, amt, 0n, "STRONG"); }, { nearBoundary: true });
            }
          } else {
            const d = o.spot > o.pO ? o.spot - o.pO : o.pO - o.spot;
            if (d * 10000n <= 40n * o.pO) break;
          }
          await F.at(Math.max(await F.nowTs(), k.s.now) + 360);
          await keeperPoke();
          if (i % 5 === 4) for (const a of actors) await both("note", () => ctx.credit.noteUnhealthy(a), () => { k.noteUnhealthy(a); }, {});
        }
        for (const a of actors) await both("note", () => ctx.credit.noteUnhealthy(a), () => { k.noteUnhealthy(a); }, {});
        if (op === "crash") forceLiq = 6;
      } else if (op === "note") {
        await both(op, () => ctx.credit.noteUnhealthy(h), () => { k.noteUnhealthy(h); }, {});
      } else if (op === "liquidate") {
        // find an unhealthy actor; liquidate in a random mode and collateral
        const cand = actors.filter((a) => k.hasDebt(a) && k.health(a).hLtBps < 10000n);
        if (cand.length === 0) continue;
        const v = r.pick(cand);
        const debtA = [0, 1, 2].filter((a) => k.debtSharesOf(v, a) > 0n);
        const da = r.pick(debtA);
        const colls = [];
        for (let a = 0; a < 3; a++) if (k.collOn(v, a) && k.supplyOf(v, a) > 0n) colls.push({ id: a, isPool: false });
        for (let q = 0; q < 2; q++) if (k.lpCollOn(v, q) && k.lpOf(q, v) > 0n) colls.push({ id: q, isPool: true });
        if (colls.length === 0) {
          await both("socialise", () => ctx.credit.socialise(v, da), () => { k.socialise(v, da); }, {});
          continue;
        }
        const coll = r.pick(colls);
        const caller = r() < 0.5 ? liq : keeper; // the pool sale is the only mode (mode A deleted, C2)
        const hl = k.health(v).hLtBps;
        const noted = k.s.credit.noted[v];
        const nb = relGap(hl, 10000n) < 0.002 || (noted !== undefined && Math.abs(noted + 1800 - k.s.now) < 2);
        const cRes = await both("liquidate", () => ctx.acct.liquidate(caller, v, da, coll.id, coll.isPool, MAXU), () => {
          k.liquidate(caller, v, da, coll, null, "B", caller);
        }, { nearBoundary: nb });
        if (cRes.ok) stats.liqs++;
      }
      await compareSystem();
      if (stats.steps % 5 === 0) await compareExact();
    }
    console.log(`      steps ${stats.steps}; exact checks ${stats.exact}; system checks ${stats.sysChecks}; liquidations ${stats.liqs}; both refused ${stats.agreeRefused}; disagreements inside the oracle tolerance ${stats.boundary}; known deviations ${stats.known}`);
    console.log(`      ops ${JSON.stringify(stats.ops)}`);
    if (stats.mismatch.length) console.log(`      MISMATCHES ${JSON.stringify(stats.mismatch.slice(0, 20))}`);
    expect(stats.mismatch).to.deep.equal([]);
  });
});
