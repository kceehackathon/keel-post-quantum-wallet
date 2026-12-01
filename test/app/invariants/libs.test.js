"use strict";
// Property tests of the pure libraries (FixedPointMath, RiskLib, Buckets, OracleLib). (BrakeBudget was deleted with PriceBrake.)
// Foundry / Halmos are NOT installed here (`forge --version`: command not found; no such package in node_modules) and
// nothing was downloaded, so the symbolic / bounded checks are replaced by exhaustive edge grids plus seeded random
// sequences in Hardhat. Each property is stated next to its test. "Never in the attacker's favour" means: a value the
// protocol pays out or credits is rounded down, a value it charges is rounded up.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const R = require("./rng");

const MAXU = 2n ** 256n - 1n;
const WAD = 10n ** 18n;
const SEED = Number(process.env.KEEL_FUZZ_SEED ?? 0x4b454c31);
const N = Number(process.env.KEEL_LIB_CASES ?? 400);
const isqrt = (n) => { if (n < 2n) return n; let x = BigInt("0x1" + "0".repeat(Math.ceil(n.toString(16).length / 2))); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) { while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; } x = y; } };
const ceil = (a, b) => (a + b - 1n) / b;
const EDGES = [0n, 1n, 2n, 3n, 999n, 1000n, 1001n, 10n ** 6n, 10n ** 18n, 10n ** 18n + 1n, 2n ** 64n, 2n ** 112n - 1n, 2n ** 112n, 2n ** 128n - 1n, 2n ** 128n, 2n ** 255n, MAXU - 1n, MAXU];

describe("invariants: library properties (Hardhat stand-in for Foundry / Halmos, which are not installed)", function () {
  this.timeout(0);
  let L, FM, B;
  before(async () => {
    L = await (await ethers.getContractFactory("LibProps")).deploy();
    FM = await (await ethers.getContractFactory("FixedPointMathHarness")).deploy();
    B = await (await ethers.getContractFactory("BucketsHarness")).deploy();
  });

  it("libs.mulDiv_floor_mulDivUp_ceil_exact_or_revert_over_edge_grid", async () => {
    // mulDiv(x, y, d) == floor(x*y/d) and mulDivUp == ceil(x*y/d) whenever the result fits 256 bits and d > 0;
    // otherwise the call reverts (never a wrapped value)
    let n = 0;
    for (const x of EDGES) for (const y of EDGES) for (const d of [1n, 2n, 3n, 10n ** 18n, 2n ** 128n, MAXU]) {
      const q = (x * y) / d, qu = ceil(x * y, d);
      const fits = q <= MAXU, fitsU = qu <= MAXU;
      let a, b;
      try { a = await FM.mulDiv(x, y, d); } catch (_) { a = null; }
      try { b = await FM.mulDivUp(x, y, d); } catch (_) { b = null; }
      expect(a, `mulDiv(${x},${y},${d})`).to.equal(fits ? q : null);
      expect(b, `mulDivUp(${x},${y},${d})`).to.equal(fitsU ? qu : null);
      n++;
    }
    let z0; try { z0 = await FM.mulDiv(5n, 5n, 0n); } catch (_) { z0 = null; }
    expect(z0, "division by zero reverts").to.equal(null);
    console.log(`      ${n} edge triples exact`);
  });

  it("libs.sqrt_is_floor_and_monotone", async () => {
    const r = R.makeRng(SEED);
    const xs = [...EDGES];
    for (let i = 0; i < N; i++) xs.push(r.below(2n ** BigInt(r.int(1, 256))));
    xs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let prev = -1n;
    for (const x of xs) {
      const s = await FM.sqrt(x);
      expect(s).to.equal(isqrt(x));
      expect(s >= prev).to.equal(true);
      prev = s;
    }
  });

  it("libs.ln_exp_pow_monotone", async () => {
    // lnWad non-decreasing in x, expWad non-decreasing in x, powBpsTime non-decreasing in dt and in the rate
    const r = R.makeRng(SEED + 1);
    const xs = [];
    for (let i = 0; i < N; i++) xs.push(r.below(10n ** BigInt(r.int(1, 38))) + 1n);
    xs.sort((a, b) => (a < b ? -1 : 1));
    const ln = await FM.lnBatch(xs);
    for (let i = 1; i < ln.length; i++) expect(ln[i] >= ln[i - 1], `ln not monotone at ${xs[i]}`).to.equal(true);
    const ys = [];
    for (let i = 0; i < N; i++) ys.push(BigInt(r.int(-40, 130)) * 10n ** 18n + r.below(10n ** 18n));
    ys.sort((a, b) => (a < b ? -1 : 1));
    const ex = await FM.expBatch(ys);
    for (let i = 1; i < ex.length; i++) expect(ex[i] >= ex[i - 1], `exp not monotone at ${ys[i]}`).to.equal(true);
    const dts = [0n, 1n, 1799n, 1800n, 1801n, 3600n, 86400n, 7n * 86400n, 365n * 86400n].sort((a, b) => (a < b ? -1 : 1));
    for (const rate of [0n, 1n, 1000n, 10_000n]) {
      const p = await FM.powBatch(dts.map(() => rate), dts, dts.map(() => 1800n));
      for (let i = 1; i < p.length; i++) expect(p[i] >= p[i - 1]).to.equal(true);
    }
  });

  it("libs.risk_rounding_never_favours_the_borrower", async () => {
    // exitValue = floor(yr q / (xr + q)) <= exact, buyBack = ceil(yr q / (xr - q)) >= exact (INF at q >= xr),
    // exitValue(q) <= buyBack(q), both monotone in q; lpValue = floor(yr lp (2L - lp) / L^2) <= yr; healthBps floors.
    const r = R.makeRng(SEED + 2);
    const INF = 2n ** 128n - 1n;
    for (let i = 0; i < N; i++) {
      const k = r.below(2n ** 200n) + 1n, p = r.below(10n ** 30n) + 1n;
      let xr, yr;
      try { [xr, yr] = await L.refReserves(k, p); } catch (_) { continue; }
      expect(xr).to.equal(isqrt((k * WAD) / p));
      expect(yr).to.equal(isqrt((k * p) / WAD));
      const qs = [0n, 1n, xr / 3n, xr / 2n, xr > 0n ? xr - 1n : 0n, xr, xr + 1n, r.below(xr + 2n)].sort((a, b) => (a < b ? -1 : 1));
      let pe = -1n, pb = -1n;
      for (const q of qs) {
        const e = await L.exitValue(xr, yr, q), b = await L.buyBack(xr, yr, q);
        const ex = q === 0n || yr === 0n ? 0n : (yr * q) / (xr + q);
        expect(e).to.equal(ex);
        if (q === 0n) expect(b).to.equal(0n);
        else if (q >= xr) expect(b).to.equal(INF);
        else { const c = ceil(yr * q, xr - q); expect(b).to.equal(c > INF ? INF : c); }
        expect(e <= b, "exit value above buy-back").to.equal(true);
        expect(e >= pe && b >= pb, "monotone in q").to.equal(true);
        pe = e; pb = b;
      }
      const Lt = r.below(2n ** 100n) + 1n, lp = r.below(Lt + 1n);
      const v = await L.lpValue(yr, lp, Lt);
      expect(v).to.equal(lp === 0n || yr === 0n ? 0n : (yr * lp * (2n * Lt - lp)) / (Lt * Lt));
      expect(v <= yr).to.equal(true);
    }
    expect(await L.healthBps(7n, 2n)).to.equal(3n);
    expect(await L.healthBps(7n, 0n)).to.equal(MAXU);
    expect(await L.healthBps(7n, INF)).to.equal(0n);
  });

  it("libs.ceilings_monotone_and_ratchet_bounded", async () => {
    // ceilingRaw non-decreasing in depth and in min(low7d, pO); debtCeiling non-increasing in max(high7d, pO);
    // ratchet <= raw always, == min(raw, v) at or before t, <= v * 1.25^(dt / 7 d) (+1e-12 relative), and
    // non-decreasing in time for a fixed raw and stored value
    const r = R.makeRng(SEED + 3);
    for (let i = 0; i < N / 4; i++) {
      const c = BigInt(r.int(0, 1000)), k = r.below(2n ** 200n), lo = r.below(10n ** 24n) + 1n, pO = r.below(10n ** 24n) + 1n;
      const a = await L.ceilingRaw(c, k, lo, pO), b = await L.ceilingRaw(c, k + k / 7n + 1n, lo, pO), d = await L.ceilingRaw(c, k, lo * 2n, pO * 2n);
      expect(b >= a && d >= a).to.equal(true);
      const e1 = await L.debtCeiling(c, k, lo, pO), e2 = await L.debtCeiling(c, k, lo * 2n, pO * 2n);
      expect(e2 <= e1).to.equal(true);
      const raw = r.below(10n ** 15n), v = r.below(10n ** 15n), t = BigInt(r.int(0, 2 ** 31));
      const nows = [0n, t - 1n < 0n ? 0n : t - 1n, t, t + 1n, t + 3600n, t + 86400n, t + 7n * 86400n, t + 7n * 86400n + 1n, t + 70n * 86400n, t + 10n ** 9n].sort((x, y) => (x < y ? -1 : 1));
      const out = await L.ratchetBatch(raw, v, t, nows);
      let prev = -1n;
      for (let j = 0; j < nows.length; j++) {
        expect(out[j] <= raw, "ratchet above raw").to.equal(true);
        if (nows[j] <= t) expect(out[j]).to.equal(raw < v ? raw : v);
        else {
          const dt = Number(nows[j] - t);
          const cap = Number(v) * Math.pow(1.25, dt / (7 * 86400)) * (1 + 1e-12) + 1;
          if (Number.isFinite(cap)) expect(Number(out[j]) <= cap, `ratchet grew faster than 1.25x / 7 d: ${out[j]} > ${cap}`).to.equal(true);
        }
        if (nows[j] > t) { expect(out[j] >= prev).to.equal(true); prev = out[j]; }
      }
    }
  });

  it("libs.liquidation_size_clamped_and_sale_min_below_quote", async () => {
    // liqRepay <= debtUsd, <= maxRepay, <= 25% of collUsd unless dust; discount in [2%, 10%]; saleMinOut <= quote
    const r = R.makeRng(SEED + 4);
    for (let i = 0; i < N; i++) {
      const x = { dv: r.below(10n ** 15n), cvBps: r.below(10n ** 19n), ltC: BigInt(r.int(0, 8500)), dBps: BigInt(r.int(0, 1000)), debtUsd: r.below(10n ** 15n), collUsd: r.below(10n ** 15n), maxRepay: r.chance(0.5) ? MAXU : r.below(10n ** 15n), smallDebt: 100n * 10n ** 6n, dust: r.chance(0.2) };
      let rep;
      try { rep = await L.liqRepay(x); } catch (_) { continue; }
      expect(rep <= x.debtUsd && rep <= x.maxRepay).to.equal(true);
      if (!x.dust) expect(rep <= (x.collUsd * 2500n) / 10000n).to.equal(true);
      const h = BigInt(r.int(0, 20000));
      const d = await L.discountBps(h);
      expect(d >= 200n && d <= 1000n).to.equal(true);
      const xr = r.below(10n ** 24n) + 1n, yr = r.below(10n ** 24n) + 1n, a = r.below(10n ** 23n);
      const m = await L.saleMinOut(xr, yr, true, a, 30n);
      const eff = (a * 9970n) / 10000n;
      expect(m <= (yr * eff) / (xr + eff)).to.equal(true);
    }
  });

  it("libs.buckets_any_timestamp_sequence_never_exceeds_the_cap", async () => {
    // Greedy adversary: at edge-biased times (hour / day boundaries +-1 s, 24 h / 30 d after an earlier charge
    // +-1 s, same-second floods, gaps up to years) it charges exactly what remaining() says, plus random over-asks.
    // Every half-open 24 h window [t, t + 86400) of accepted charges <= the day limit; every 30-day window <= 5x.
    const r = R.makeRng(SEED + 5);
    const SEQ = Number(process.env.KEEL_LIB_BUCKET_SEQS ?? 60);
    let accepted = 0, tight = 0;
    for (let s = 0; s < SEQ; s++) {
      const key = 10_000 + s;
      const day = BigInt(r.pick([1, 7, 100, 10 ** 6, 100 * 10 ** 6, 2 ** 40]));
      const month = day * 5n;
      let t = 1_700_000_000 + r.int(0, 86400);
      const acc = [];
      for (let i = 0; i < 80; i++) {
        const prevT = acc.length ? r.pick(acc).t : t;
        t = Math.max(t, r.pick([t, t + 1, Math.ceil(t / 3600) * 3600 - 1, Math.ceil(t / 3600) * 3600, Math.ceil(t / 86400) * 86400, prevT + 86400 - 1, prevT + 86400, prevT + 86400 + 1, prevT + 30 * 86400, prevT + 30 * 86400 + 1, t + r.int(1, 7200), t + r.int(1, 40) * 86400, t + 3 * 365 * 86400]));
        const [dl] = await B.remainingBoth(key, day, month, t);
        const ask = r.wpick([[6, dl], [2, dl + 1n], [1, 1n], [1, r.below(day + 1n)], [1, day]]);
        try { await B.chargeBoth(key, ask, day, month, 1, t); if (ask > 0n) acc.push({ t, a: ask }); } catch (_) { /* refused */ }
      }
      accepted += acc.length;
      for (const x of acc) {
        const d = acc.filter((y) => y.t >= x.t && y.t < x.t + 86400).reduce((q, y) => q + y.a, 0n);
        const m = acc.filter((y) => y.t >= x.t && y.t < x.t + 30 * 86400).reduce((q, y) => q + y.a, 0n);
        expect(d <= day, `seq ${s}: 24 h window from ${x.t} holds ${d} > ${day}`).to.equal(true);
        expect(m <= month, `seq ${s}: 30 d window from ${x.t} holds ${m} > ${month}`).to.equal(true);
        if (d === day) tight++;
      }
    }
    console.log(`      ${SEQ} sequences, ${accepted} accepted charges, ${tight} windows exactly at the day limit`);
    expect(tight).to.be.above(0);
  });

  it("libs.oracle_speed_limit_anchors_and_extremes_for_random_curves", async () => {
    // I15: between two observations dt apart, pO moves by at most x1.1^(dt/1800) (relative 1e-9 slack for the
    // fixed-point exp); low24 <= pO <= high24 (with the one-tick widening of the anchors); kMin24 <= kNow;
    // floor <= pO <= peak; low7d <= low24 and high7d >= high24 (the 7-day window contains the 24 h one).
    const r = R.makeRng(SEED + 6);
    for (let s = 0; s < 12; s++) {
      const x0 = 10n ** 18n * BigInt(r.int(1, 1000)), y0 = 10n ** 6n * BigInt(r.int(1000, 10_000_000));
      let t = 1_700_000_000;
      const steps = [];
      let x = x0, y = y0;
      for (let i = 0; i < 60; i++) {
        t += r.pick([1, 59, 60, 1799, 1800, 1801, 3599, 3600, 3601, 86400 - 1, 86400, 7 * 86400 + 1, r.int(1, 20000)]);
        const op = r.wpick([[3, 0], [1, 1], [4, 2]]);
        if (op !== 0) { const f = r.pick([0.5, 0.9, 0.99, 1.01, 1.1, 2, 3]); const k = x * y; x = BigInt(Math.max(1, Math.floor(Number(x) / Math.sqrt(f)))); y = k / x; if (op === 1) { x = (x * 11n) / 10n; y = (y * 11n) / 10n; } }
        steps.push({ op, x, y, t });
      }
      const seen = await L.runOracle.staticCall(x0, y0, 1_700_000_000, steps);
      let lastPoke = -1;
      for (let i = 0; i < seen.length; i++) {
        const v = seen[i];
        expect(v.low24 <= v.pO + 1n && v.pO <= v.high24 + 1n, `seq ${s} step ${i}: pO ${v.pO} outside [${v.low24}, ${v.high24}]`).to.equal(true);
        expect(v.kMin24 <= v.kNow).to.equal(true);
        expect(v.floor <= v.pO + 1n && v.pO <= v.peak + 1n).to.equal(true);
        expect(v.low7d <= v.low24 + 1n && v.high7d + 1n >= v.high24).to.equal(true);
        // I15 is a statement about pokes: compare stored pO after consecutive pokes (a noteK step does not poke; its view is
        // only "as if poked" and is not a state the next poke starts from)
        if (steps[i].op === 1) continue;
        if (lastPoke >= 0) {
          const a = Number(seen[lastPoke].pO), b = Number(v.pO), dt = Number(v.t - seen[lastPoke].t);
          const lim = Math.pow(1.1, dt / 1800) * (1 + 1e-9) + 2 / Math.min(a, b); // + the floor of the two Wad views
          if (Number.isFinite(lim) && a > 0) expect(b / a <= lim && a / b <= lim, `seq ${s} step ${i}: pO moved x${(b / a).toFixed(6)} in ${dt} s (limit x${lim.toFixed(6)})`).to.equal(true);
        }
        lastPoke = i;
      }
    }
  });
});
