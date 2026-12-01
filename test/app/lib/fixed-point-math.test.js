"use strict";
// P01 FixedPointMath: lnWad / expWad (Solady port) against an independent 70-digit BigInt reference (refmath.js),
// powBpsTime (the oracle's 1.1^(dt/1800)), sqrt and mulDiv wrappers.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const R = require("./refmath");
const { makeRng, SEED, ok } = require("./prng");

const WAD = 10n ** 18n;
const INT_MAX = (1n << 255n) - 1n;
const EXP_MIN_ZERO = -41446531673892822313n; // expWad returns 0 at or below
const EXP_MAX = 135305999368893231588n; // largest accepted expWad input
const TOL = 10n ** 12n; // 1e-12 as a divisor
const BATCH = 1500;

/** call `fn` on `xs` in batches */
async function batched(fn, xs) {
  const out = [];
  for (let i = 0; i < xs.length; i += BATCH) out.push(...(await fn(xs.slice(i, i + BATCH))));
  return out.map((v) => BigInt(v));
}

/** random positive int256, log-uniform over the bit length */
const randPos = (rng, minBits = 1, maxBits = 255) => rng.bits(rng.int(minBits, maxBits));

/** random Wad price log-uniform in [1e-12, 1e30] Wad, i.e. raw [1e6, 1e48] */
function randPrice(rng) {
  const dec = rng.int(6, 47);
  const mant = rng.below(9n * 10n ** BigInt(dec)) + 10n ** BigInt(dec); // [10^dec, 10^(dec+1))
  return mant;
}

describe("app/lib/FixedPointMath (P01)", function () {
  let M;
  const stats = {};
  before(async () => {
    M = await (await ethers.getContractFactory("FixedPointMathHarness")).deploy();
  });
  after(() => {
    // Measured accuracy, printed for the record.
    console.log("      FixedPointMath measured:", JSON.stringify(stats));
  });

  /** ln check: |out - ref| <= 1e-12 * max(|ref|, 1) (in Wad), and track the error in wei */
  function checkLn(xs, outs, label) {
    let maxWei = 0, maxOverWei = 0, over = 0, under = 0;
    for (let i = 0; i < xs.length; i++) {
      const ref = R.lnWadScaled(xs[i]);
      const got = R.wadToScaled(outs[i]);
      const err = got - ref;
      const mag = R.abs(ref) > R.S ? R.abs(ref) : R.S;
      ok(R.abs(err) * TOL <= mag, () => `${label} seed ${SEED} i ${i} x ${xs[i]} got ${outs[i]} err(wei)=${Number(err / 10n ** 40n) / 1e12}`);
      const wei = Number((R.abs(err) * 1000n) / R.S_PER_WAD) / 1000;
      if (wei > maxWei) maxWei = wei;
      if (err > 0n && wei > maxOverWei) maxOverWei = wei;
      if (err > 0n) over++; else if (err < 0n) under++;
    }
    return { maxWei, maxOverWei, over, under };
  }

  it("math.lnWad_matches_reference_1e-12", async () => {
    const rng = makeRng(SEED + 1);
    const xs = [1n, 2n, 3n, 10n, WAD - 1n, WAD, WAD + 1n, 2n * WAD, 10n ** 6n, 10n ** 48n, INT_MAX, INT_MAX - 1n];
    for (let k = 0n; k < 255n; k++) xs.push(1n << k, (1n << k) + 1n);
    for (let k = 0n; k <= 76n; k++) xs.push(10n ** k);
    for (let i = 0; i < 6000; i++) xs.push(randPos(rng));
    for (let i = 0; i < 3000; i++) xs.push(WAD + rng.below(2n * WAD) - WAD / 2n); // around 1, where ln ~ 0
    const outs = await batched((b) => M.lnBatch(b), xs);
    const s = checkLn(xs, outs, "lnWad");
    stats.lnWad = { cases: xs.length, ...s };
    // Much tighter than the 1e-12 claim: the port is within ~1 wei (it mostly rounds down). powBpsTime subtracts
    // LN_GUARD = 1 wei from ln(base) and relies on the over-estimate being below 1 wei.
    expect(s.maxWei).to.be.lessThan(2);
    expect(s.maxOverWei).to.be.lessThan(1);
    // Domain: x <= 0 refused.
    await expect(M.lnWad(0)).to.be.revertedWithCustomError(M, "LnWadUndefined");
    await expect(M.lnWad(-1)).to.be.revertedWithCustomError(M, "LnWadUndefined");
    await expect(M.lnWad(-INT_MAX - 1n)).to.be.revertedWithCustomError(M, "LnWadUndefined");
  });

  it("math.expWad_matches_reference_1e-12", async () => {
    const rng = makeRng(SEED + 2);
    const ys = [0n, 1n, -1n, WAD, -WAD, EXP_MAX, EXP_MAX - 1n, EXP_MIN_ZERO + 1n, EXP_MIN_ZERO + 2n, EXP_MIN_ZERO, EXP_MIN_ZERO - 1n];
    const span = EXP_MAX - EXP_MIN_ZERO;
    for (let i = 0; i < 6000; i++) ys.push(EXP_MIN_ZERO + rng.below(span));
    for (let i = 0; i < 2000; i++) ys.push(rng.below(4n * WAD) - 2n * WAD); // around 0
    for (let i = 0; i < 1000; i++) ys.push(rng.bits(rng.int(1, 60)) * (rng.chance(0.5) ? 1n : -1n)); // tiny exponents
    const outs = await batched((b) => M.expBatch(b), ys);
    let maxRel = 0, over = 0, under = 0;
    for (let i = 0; i < ys.length; i++) {
      const ref = R.expWadScaled(ys[i]); // exp(y) * S
      const got = R.wadToScaled(outs[i]);
      const err = got - ref;
      // |err| <= 1e-12 * ref + 1 wei (the result is an integer number of wei)
      const good = R.abs(err) * TOL <= ref + TOL * R.S_PER_WAD;
      ok(good, () => `expWad seed ${SEED} i ${i} y ${ys[i]} got ${outs[i]}`);
      if (ref >= R.S) {
        const rel = R.relErr(got, ref);
        if (rel > maxRel) maxRel = rel;
      }
      if (err > 0n) over++; else if (err < 0n) under++;
    }
    stats.expWad = { cases: ys.length, maxRelForResultsAbove1: maxRel, over, under };
    expect(outs[ys.indexOf(0n)]).to.equal(WAD);
    expect(await M.expWad(EXP_MIN_ZERO)).to.equal(0n);
    await expect(M.expWad(EXP_MAX + 1n)).to.be.revertedWithCustomError(M, "ExpOverflow");
    await expect(M.expWad(INT_MAX)).to.be.revertedWithCustomError(M, "ExpOverflow");
    expect(await M.expWad(-INT_MAX - 1n)).to.equal(0n);
  });

  it("math.ln_exp_roundtrip_fuzz", async () => {
    const rng = makeRng(SEED + 3);
    // exp(ln(x)) == x within 1e-12 relative + 1 wei, for x across [1, 2^190] (exp's output range) and prices.
    const xs = [];
    for (let i = 0; i < 5000; i++) xs.push(randPos(rng, 1, 190));
    for (let i = 0; i < 3000; i++) xs.push(randPrice(rng));
    const back = await batched((b) => M.expLnBatch(b), xs);
    let maxRel = 0;
    for (let i = 0; i < xs.length; i++) {
      const err = R.abs(back[i] - xs[i]);
      ok(err * TOL <= xs[i] + TOL, () => `exp(ln(x)) seed ${SEED} i ${i} x ${xs[i]} got ${back[i]}`);
      if (xs[i] >= 10n ** 15n) { const r = Number((err * 10n ** 30n) / xs[i]) / 1e30; if (r > maxRel) maxRel = r; }
    }
    // ln(exp(y)) == y within 1e-12 * max(1, |y|) plus the quantisation of exp's integer output (1 wei => 1/v).
    const ys = [];
    const lo = -27n * WAD - 631n * 10n ** 15n; // ln(1e-12)
    const hi = 135n * WAD;
    for (let i = 0; i < 5000; i++) ys.push(lo + rng.below(hi - lo));
    const ys2 = await batched((b) => M.lnExpBatch(b), ys);
    const vs = await batched((b) => M.expBatch(b), ys);
    for (let i = 0; i < ys.length; i++) {
      const err = R.abs(ys2[i] - ys[i]); // wei of ln
      const mag = R.abs(ys[i]) > WAD ? R.abs(ys[i]) : WAD;
      const quant = (2n * WAD * WAD) / vs[i] + 2n; // d(ln v) for 1 wei of v, x2, in wei
      ok(err * TOL <= mag + quant * TOL, () => `ln(exp(y)) seed ${SEED} i ${i} y ${ys[i]} got ${ys2[i]}`);
    }
    // Monotonicity on sorted samples (Solady states both are monotonically increasing).
    const sx = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lns = await batched((b) => M.lnBatch(b), sx);
    for (let i = 1; i < lns.length; i++) ok(lns[i] >= lns[i - 1], () => `ln monotone at ${sx[i]}`);
    const sy = [...ys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const exs = await batched((b) => M.expBatch(b), sy);
    for (let i = 1; i < exs.length; i++) ok(exs[i] >= exs[i - 1], () => `exp monotone at ${sy[i]}`);
    stats.roundtrip = { expLnCases: xs.length, lnExpCases: ys.length, maxRelExpLn_x_ge_1e15: maxRel };
  });

  it("math.extreme_prices_1e-12_to_1e30", async () => {
    // R10: prices are clamped to [1e-12, 1e30] Wad on listing. Over that range (and at its ends) ln, exp(ln),
    // the TWAP form exp((ln p * dt) / dt), sqrt of k * p and the speed-limit products must be accurate and never
    // overflow.
    const rng = makeRng(SEED + 4);
    const P_MIN = 10n ** 6n, P_MAX = 10n ** 48n;
    let ps = [P_MIN, P_MIN + 1n, P_MAX, P_MAX - 1n, WAD];
    for (let k = 6n; k <= 48n; k++) ps.push(10n ** k, 10n ** k - 1n, 10n ** k + 1n, 3n * 10n ** (k - 1n));
    for (let i = 0; i < 4000; i++) ps.push(randPrice(rng));
    ps = ps.filter((p) => p >= P_MIN && p <= P_MAX);
    const lns = await batched((b) => M.lnBatch(b), ps);
    checkLn(ps, lns, "ln(price)");
    const back = await batched((b) => M.expLnBatch(b), ps);
    for (let i = 0; i < ps.length; i++) {
      ok(R.abs(back[i] - ps[i]) * TOL <= ps[i] + TOL, () => `exp(ln p) rel 1e-12 + 1 wei at p ${ps[i]} got ${back[i]}`);
    }
    // Note: the +1 wei matters only at the bottom of the range: a 1e-12 Wad price is the integer 1e6, so its
    // resolution is 1e-6 relative (exp(ln(1e6)) = 999,999). Reported in P01.
    // ln range for the cumulative accumulators: |ln p| <= ln(1e30) ~ 69.1 Wad.
    const lnMax = lns.reduce((m, v) => (v > m ? v : m), -INT_MAX);
    const lnMin = lns.reduce((m, v) => (v < m ? v : m), INT_MAX);
    expect(lnMax < 70n * WAD && lnMin > -28n * WAD).to.equal(true);
    // TWAP form: cum += ln p * dt over two different prices, then exp(cum / T) is their geometric mean.
    for (let i = 0; i < 200; i++) {
      const p1 = randPrice(rng), p2 = randPrice(rng);
      const d1 = BigInt(rng.int(1, 1_000_000)), d2 = BigInt(rng.int(1, 1_000_000));
      const [l1, l2] = (await M.lnBatch([p1, p2])).map(BigInt);
      const avg = (l1 * d1 + l2 * d2) / (d1 + d2); // Solidity sdiv truncates toward zero, as BigInt does
      const tw = BigInt(await M.expWad(avg));
      const refScaled = R.expScaled((R.lnWadScaled(p1) * d1 + R.lnWadScaled(p2) * d2) / (d1 + d2));
      ok(R.abs(R.wadToScaled(tw) - refScaled) * TOL <= refScaled + TOL * R.S_PER_WAD, () => `twap ${p1} ${p2}`);
    }
    // Speed limit at the extremes: pO * f and pO / f with f up to the saturation value stay in uint256.
    const fMax = BigInt(await M.powBpsTime(1000, 10n ** 12n, 1800));
    expect(fMax).to.equal(10n ** 36n);
    expect(BigInt(await M.mulDiv(P_MAX, fMax, WAD))).to.equal(P_MAX * fMax / WAD);
    expect(BigInt(await M.mulDivUp(P_MIN, WAD, fMax))).to.equal(1n); // ceil(1e6 * 1e18 / 1e36) = 1
    // A8.2 depth sides sqrt(k * p / 1e18) and sqrt(k * 1e18 / p): with mulDiv's 512-bit intermediate the only
    // overflow left is a result above 2^256, i.e. a depth side above 2^128 base units. Check both ends of the price
    // range with depths up to that size (k up to 2^256 / p).
    const cases = [
      [(1n << 200n) - 1n, P_MIN], [(1n << 120n) - 1n, P_MAX], [(1n << 255n), P_MIN], [10n ** 47n, P_MAX], [1n, P_MIN], [1n, P_MAX],
    ];
    for (const [k, p] of cases) {
      for (const [num, den] of [[p, WAD], [WAD, p]]) {
        if ((k * num) / den >= 1n << 256n) continue; // the side itself exceeds 2^128: out of scope
        const kp = BigInt(await M.mulDiv(k, num, den));
        const sq = BigInt(await M.sqrt(kp));
        expect(sq * sq <= kp && (sq + 1n) * (sq + 1n) > kp, `sqrt side k ${k} p ${p}`).to.equal(true);
      }
    }
  });

  it("math.sqrt_is_floor", async () => {
    const rng = makeRng(SEED + 5);
    const MAX = (1n << 256n) - 1n;
    const xs = [0n, 1n, 2n, 3n, 4n, 5n, 8n, 9n, 10n, 15n, 16n, 17n, MAX, MAX - 1n, 1n << 255n, (1n << 128n) - 1n, 1n << 128n];
    for (let i = 0; i < 3000; i++) {
      const r = rng.bits(rng.int(1, 128));
      xs.push(r * r, r * r - 1n, r * r + 1n, (r + 1n) * (r + 1n) - 1n);
    }
    for (let i = 0; i < 3000; i++) xs.push(rng.bits(rng.int(1, 256)));
    const inRange = xs.filter((x) => x <= MAX);
    const rs = [];
    for (let i = 0; i < inRange.length; i += BATCH) rs.push(...(await M.sqrtBatch(inRange.slice(i, i + BATCH))).map(BigInt));
    for (let i = 0; i < inRange.length; i++) {
      const r = rs[i], x = inRange[i];
      ok(r * r <= x && (r + 1n) * (r + 1n) > x, () => `sqrt(${x}) = ${r}`);
    }
    expect(await M.sqrt(MAX)).to.equal((1n << 128n) - 1n);
    stats.sqrt = { cases: inRange.length };
  });

  it("math.mulDiv_floor_and_mulDivUp_ceil", async () => {
    const rng = makeRng(SEED + 6);
    for (let i = 0; i < 300; i++) {
      const x = rng.bits(rng.int(1, 256)), y = rng.bits(rng.int(1, 256)), d = rng.bits(rng.int(1, 256));
      const q = (x * y) / d;
      if (q >= 1n << 256n) {
        await expect(M.mulDiv(x, y, d)).to.be.reverted;
        continue;
      }
      expect(BigInt(await M.mulDiv(x, y, d))).to.equal(q);
      const up = (x * y) % d === 0n ? q : q + 1n;
      if (up < 1n << 256n) expect(BigInt(await M.mulDivUp(x, y, d))).to.equal(up);
    }
    await expect(M.mulDiv(1, 1, 0)).to.be.reverted;
    expect(await M.mulDivUp(1, 1, 3)).to.equal(1n);
    expect(await M.mulDiv(1, 1, 3)).to.equal(0n);
  });

  it("math.pow_1_1_per_30min_table", async () => {
    // f = 1.1^(dt/1800): SPEED_LIMIT_BPS = 1,000 per TWAP_WINDOW = 1,800 s. Rounds down, within 1e-12.
    const dts = [1n, 2n, 60n, 360n, 450n, 900n, 1799n, 1800n, 1801n, 2700n, 3600n, 5400n, 7200n, 10_800n, 21_600n,
      43_200n, 86_400n, 172_800n, 604_800n, 700_000n];
    const exact = { 1800n: 11n * 10n ** 17n, 3600n: 121n * 10n ** 16n, 5400n: 1331n * 10n ** 15n, 7200n: 14641n * 10n ** 14n };
    const rows = [];
    for (const dt of dts) {
      const f = BigInt(await M.powBpsTime(1000, dt, 1800));
      const ref = R.powBpsTimeScaled(1000n, dt, 1800n);
      const got = R.wadToScaled(f);
      ok(got <= ref, () => `rounds down at dt ${dt}: ${f}`);
      ok((ref - got) * TOL <= ref, () => `within 1e-12 at dt ${dt}: ${f}`);
      if (exact[dt] !== undefined) {
        ok(f <= exact[dt] && (exact[dt] - f) * TOL <= exact[dt], () => `table ${dt}`);
      }
      rows.push(`${dt}s=${(Number(f / 10n ** 6n) / 1e12).toFixed(12)}`);
    }
    // Exact identities and edges.
    expect(await M.powBpsTime(1000, 0, 1800)).to.equal(WAD);
    expect(await M.powBpsTime(0, 123456, 1800)).to.equal(WAD);
    expect(await M.powBpsTime(1000, 10n ** 9n, 1800)).to.equal(10n ** 36n); // saturates
    expect(await M.powBpsTime(1000, (1n << 256n) - 1n, 1800)).to.equal(10n ** 36n); // no overflow
    expect(await M.powBpsTime(1000, (1n << 256n) - 1n, 1)).to.equal(10n ** 36n);
    await expect(M.powBpsTime(1000, 1, 0)).to.be.revertedWithCustomError(M, "OutOfBounds");
    // Monotone in dt.
    let prev = 0n;
    for (let dt = 0n; dt <= 4000n; dt += 37n) {
      const f = BigInt(await M.powBpsTime(1000, dt, 1800));
      expect(f >= prev).to.equal(true);
      prev = f;
    }
    // General parameters: never above the exact value, within 1e-11 unless saturated.
    const rng = makeRng(SEED + 7);
    const rates = [], ts = [], periods = [];
    for (let i = 0; i < 1500; i++) {
      rates.push(BigInt(rng.pick([1, 10, 100, 1000, 5000, 10000, rng.int(1, 100000)])));
      ts.push(BigInt(rng.int(0, 2_000_000)));
      periods.push(BigInt(rng.pick([1, 60, 1800, 3600, 86400, rng.int(1, 100000)])));
    }
    const fs = (await M.powBatch(rates, ts, periods)).map(BigInt);
    for (let i = 0; i < fs.length; i++) {
      const ref = R.powBpsTimeScaled(rates[i], ts[i], periods[i]);
      const got = R.wadToScaled(fs[i]);
      ok(got <= ref, () => `pow(${rates[i]}, ${ts[i]}, ${periods[i]}) = ${fs[i]} above exact`);
      if (fs[i] !== 10n ** 36n) ok((ref - got) * 10n ** 11n <= ref, () => `pow(${rates[i]}, ${ts[i]}, ${periods[i]}) precision`);
      else expect(ref >= R.wadToScaled(10n ** 36n)).to.equal(true);
    }
    stats.pow = { table: rows.join(" "), gas: Number(await M.powGas(1000, 3600, 1800)) };
    const [gLn, gExp] = await M.lnExpGas(3n * WAD);
    stats.gas = { lnWad: Number(gLn), expWad: Number(gExp) };
  });
});
