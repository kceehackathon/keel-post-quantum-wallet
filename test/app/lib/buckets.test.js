"use strict";
// P01 Buckets: rolling day (25 hourly buckets) and 30-day (31 daily buckets) limits, ARCHITECTURE 6.3 / D10.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { makeRng, SEED, ok } = require("./prng");

const H = 3600;
const D = 86400;
const DAY_WIN = 86400; // a "24 h window" is any closed interval [s, s + 86,400]
const MONTH_WIN = 30 * 86400;
const MAX_SUM = (1n << 84n) - 1n;
const F = 10n ** 18n; // one fUSD at 18 decimals
// KEEL_FUZZ_WINDOW_ONLY=1 skips the charge-by-charge rule comparison so that only the independent window check
// judges (used for the mutation check: a deliberately broken expiry must be caught by the window check alone).
const WINDOW_ONLY = process.env.KEEL_FUZZ_WINDOW_ONLY === "1";
const T0 = 1_800_000_000 - (1_800_000_000 % D); // a day boundary (and an hour boundary)

const rpc = (m, p = []) => network.provider.send(m, p);

// ------------------------------------------------------------------ independent checks

/**
 * Max total of accepted charges over every closed window of length `win`. The maximum is reached by a window that
 * ends at a charge time (slide any window right until its end meets its last charge) or starts at one; both
 * families are checked.
 */
function maxWindowSum(acc, win) {
  let best = 0n, at = null;
  for (let i = 0; i < acc.length; i++) {
    let endSum = 0n, startSum = 0n;
    const t = acc[i].t;
    for (let j = 0; j < acc.length; j++) {
      if (acc[j].t >= t - win && acc[j].t <= t) endSum += acc[j].a;
      if (acc[j].t >= t && acc[j].t <= t + win) startSum += acc[j].a;
    }
    if (endSum > best) { best = endSum; at = [t - win, t]; }
    if (startSum > best) { best = startSum; at = [t, t + win]; }
  }
  return { best, at };
}

/** The A6.3 rule as written: accept iff the charges in hours [h-24, h] (and days [d-30, d]) plus a fit. */
function modelAccepts(seq, dayLimit, monthLimit, withMonth) {
  const effD = dayLimit > MAX_SUM ? MAX_SUM : dayLimit;
  const effM = monthLimit > MAX_SUM ? MAX_SUM : monthLimit;
  const acc = [];
  return seq.map(({ t, a }) => {
    if (a === 0n) return true;
    const h = Math.floor(t / H), d = Math.floor(t / D);
    let hs = 0n, ms = 0n;
    for (const c of acc) {
      if (Math.floor(c.t / H) >= h - 24) hs += c.a;
      if (Math.floor(c.t / D) >= d - 30) ms += c.a;
    }
    const ok = hs + a <= effD && (!withMonth || ms + a <= effM);
    if (ok) acc.push({ t, a });
    return ok;
  });
}

// ------------------------------------------------------------------ generators

/** One adversarial charge sequence: times hug hour/day boundaries and 24 h / 30 d offsets of earlier charges. */
function genSequence(rng, { n, limit, month }) {
  const seq = [];
  let t = T0 + rng.int(0, 3 * D);
  const win = month ? MONTH_WIN : DAY_WIN;
  const unit = month ? D : H;
  for (let i = 0; i < n; i++) {
    const kind = rng.int(0, 11);
    let nt = t;
    switch (kind) {
      case 0: nt = t; break; // same second
      case 1: nt = t + rng.int(1, 600); break;
      case 2: nt = (Math.floor(t / unit) + 1) * unit + rng.pick([-1, 0, 0, 1]); break; // next bucket boundary
      case 3: nt = (Math.floor(t / unit) + rng.int(1, month ? 32 : 26)) * unit - 1; break; // end of a later bucket
      case 4: nt = (Math.floor(t / unit) + rng.int(1, month ? 32 : 26)) * unit; break; // start of a later bucket
      case 5: case 6: { // exactly one window after an earlier charge, +-1 s
        if (seq.length) nt = rng.pick(seq).t + win + rng.pick([-1, 0, 0, 1]);
        break;
      }
      case 7: nt = t + rng.pick(month
        ? [29 * D + 23 * H, 30 * D - 1, 30 * D, 30 * D + 1, 31 * D - 1, 31 * D]
        : [23 * H + 1, 24 * H - 1, 24 * H, 24 * H + 1, 25 * H - 1, 25 * H]); break;
      case 8: nt = t + rng.int(1, (month ? 40 : 30) * unit); break;
      case 9: nt = t + rng.int(1, 3 * unit); break;
      case 10: { // the hour/day in which an earlier charge's window starts
        if (seq.length) nt = Math.floor((rng.pick(seq).t + win) / unit) * unit + rng.pick([0, 1, unit - 1]);
        break;
      }
      default: nt = t + rng.int(0, 120);
    }
    if (nt < t) nt = t; // block.timestamp never goes back
    t = nt;
    const ak = rng.int(0, 9);
    let a;
    if (ak <= 2) a = limit; // a whole limit in one go: the clearest 2x attempt
    else if (ak === 3) a = limit - 1n;
    else if (ak === 4) a = 1n;
    else if (ak === 5) a = limit / 2n + BigInt(rng.int(0, 3));
    else if (ak === 6) a = limit + 1n; // always refused
    else if (ak === 7) a = 0n;
    else a = rng.below(limit) + 1n;
    seq.push({ t, a });
  }
  return seq;
}

describe("app/lib/Buckets (P01)", function () {
  let B, snap, keyN = 1n;
  const nextKey = () => keyN++;
  before(async () => {
    snap = await rpc("evm_snapshot");
    B = await (await ethers.getContractFactory("BucketsHarness")).deploy();
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  const run = (key, seq, dayLimit, monthLimit, withMonth, which = 1) =>
    B.runSequence.staticCall({ key, dayLimit, monthLimit, withMonth, which }, seq.map((c) => c.t), seq.map((c) => c.a));

  it("buckets.day_limit_enforced", async () => {
    const L = 100n * F;
    for (const withMonth of [false, true]) {
      const k = nextKey();
      const t = T0 + 5 * H + 17;
      const charge = (a, at = t, which = 1) => withMonth
        ? B.chargeBoth(k, a, L, 5n * L, which, at) : B.chargeDay(k, a, L, which, at);
      const left = async (at = t) => withMonth ? (await B.remainingBoth(k, L, 5n * L, at))[0] : await B.remainingDay(k, L, at);
      expect(await left()).to.equal(L);
      await charge(60n * F);
      expect(await left()).to.equal(40n * F);
      await charge(40n * F, t + 1800);
      expect(await left(t + 1800)).to.equal(0n);
      await expect(charge(1n, t + 1801)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(1);
      await expect(charge(1n, t + 1801, 3)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(3);
      await charge(0n, t + 1802); // zero is a no-op even when full
      expect(await left(t + 1802)).to.equal(0n);
      // Still full 23 h later; still full at 24 h after the first charge (window is closed); free 25 h later.
      expect(await left(t + 23 * H)).to.equal(0n);
      expect(await left(t + 24 * H)).to.equal(0n);
      const [ds] = await B.usedAt(k, t + 24 * H);
      expect(ds).to.equal(L);
    }
    // A single charge above the limit, and absurd amounts, are refused without overflow; state unchanged.
    const k = nextKey();
    await expect(B.chargeDay(k, L + 1n, L, 2, T0)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(2);
    await expect(B.chargeDay(k, ethers.MaxUint256, L, 2, T0)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(2);
    await expect(B.chargeBoth(k, ethers.MaxUint256, ethers.MaxUint256, ethers.MaxUint256, 2, T0)).to.be.revertedWithCustomError(B, "LimitExceeded");
    expect(await B.remainingDay(k, L, T0)).to.equal(L);
    // Exactly the limit is accepted.
    await B.chargeDay(k, L, L, 2, T0);
    expect(await B.remainingDay(k, L, T0)).to.equal(0n);
    // A lowered limit below what was already used: remaining 0, every charge refused.
    expect(await B.remainingDay(k, L / 2n, T0 + 1)).to.equal(0n);
    await expect(B.chargeDay(k, 1, L / 2n, 2, T0 + 1)).to.be.revertedWithCustomError(B, "LimitExceeded");
    // Month limit binds before the day limit when smaller.
    const k2 = nextKey();
    await B.chargeBoth(k2, 30n, 100n, 50n, 4, T0);
    await expect(B.chargeBoth(k2, 21n, 100n, 50n, 4, T0)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(4);
    expect([...(await B.remainingBoth(k2, 100n, 50n, T0))]).to.deep.equal([70n, 20n]);
    // Limits above MAX_SUM act as MAX_SUM (can only refuse more).
    const k3 = nextKey();
    await B.chargeDay(k3, MAX_SUM, ethers.MaxUint256, 8, T0);
    await expect(B.chargeDay(k3, 1, ethers.MaxUint256, 8, T0)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(8);
    expect(await B.remainingDay(k3, ethers.MaxUint256, T0 + 25 * H)).to.equal(MAX_SUM);
    // remaining() is exactly what charge() accepts.
    const rng = makeRng(SEED + 10);
    const k4 = nextKey();
    let t = T0;
    for (let i = 0; i < 40; i++) {
      t += rng.int(0, 5 * H);
      const r = BigInt(await B.remainingDay(k4, L, t));
      if (r < L) await expect(B.chargeDay(k4, r + 1n, L, 1, t)).to.be.revertedWithCustomError(B, "LimitExceeded");
      const a = r === 0n ? 0n : rng.below(r) + 1n;
      await B.chargeDay(k4, a, L, 1, t);
      expect(await B.remainingDay(k4, L, t)).to.equal(r - a);
    }
  });

  it("buckets.old_buckets_expire_exactly", async () => {
    const L = 1000n;
    // One charge in hour h0 counts through the last second of hour h0 + 24 and is free at the start of h0 + 25.
    for (const off of [0, 1, 1234, H - 1]) {
      const k = nextKey();
      const t = T0 + 7 * H + off;
      const h0 = Math.floor(t / H);
      await B.chargeDay(k, L, L, 1, t);
      expect(await B.remainingDay(k, L, t + DAY_WIN)).to.equal(0n); // 24 h later: still inside the window
      expect(await B.remainingDay(k, L, (h0 + 25) * H - 1)).to.equal(0n);
      expect(await B.remainingDay(k, L, (h0 + 25) * H)).to.equal(L);
      // The views agree with charges at the same instants.
      await expect(B.chargeDay(k, 1, L, 1, (h0 + 25) * H - 1)).to.be.revertedWithCustomError(B, "LimitExceeded");
      await B.chargeDay(k, L, L, 1, (h0 + 25) * H);
    }
    // Several hours: each expires on its own boundary; a gap of exactly 24 h expires one lane only.
    {
      const k = nextKey();
      const h0 = Math.floor((T0 + 3 * H) / H);
      const amts = [100n, 200n, 50n, 300n, 7n];
      for (let i = 0; i < amts.length; i++) await B.chargeDay(k, amts[i], L, 1, (h0 + i) * H + 5);
      const total = amts.reduce((s, a) => s + a, 0n);
      expect(await B.remainingDay(k, L, (h0 + 24) * H + 3599)).to.equal(L - total);
      for (let i = 0; i < amts.length; i++) {
        const after = amts.slice(i + 1).reduce((s, a) => s + a, 0n);
        expect(await B.remainingDay(k, L, (h0 + 25 + i) * H)).to.equal(L - after);
        expect(await B.remainingDay(k, L, (h0 + 25 + i) * H - 1)).to.equal(L - after - amts[i]);
      }
      // Writing at hour h0 + 24 (gap 20 h from the last write): lanes h0..h0+4 still live.
      await B.chargeDay(k, 1, L, 1, (h0 + 24) * H);
      expect((await B.usedAt(k, (h0 + 24) * H))[0]).to.equal(total + 1n);
      // Advance by exactly one hour per write and check the running sum against a direct recount.
      let live = [...amts.map((a, i) => ({ h: h0 + i, a })), { h: h0 + 24, a: 1n }];
      for (let h = h0 + 25; h < h0 + 60; h++) {
        await B.chargeDay(k, 2, L, 1, h * H + 1);
        live.push({ h, a: 2n });
        live = live.filter((c) => c.h >= h - 24);
        expect((await B.usedAt(k, h * H + 1))[0]).to.equal(live.reduce((s, c) => s + c.a, 0n));
      }
      // A gap of 25 h or more clears everything.
      expect((await B.usedAt(k, (h0 + 59 + 25) * H))[0]).to.equal(0n);
      expect((await B.usedAt(k, (h0 + 59 + 24) * H))[0]).to.equal(2n);
    }
    // Days: a charge on day d0 counts through the last second of day d0 + 30 and is free at the start of d0 + 31.
    for (const off of [0, 1, 50_000, D - 1]) {
      const k = nextKey();
      const t = T0 + 2 * D + off;
      const d0 = Math.floor(t / D);
      await B.chargeBoth(k, 500n, 500n, 500n, 1, t);
      expect((await B.remainingBoth(k, 500n, 500n, t + MONTH_WIN))[1]).to.equal(0n);
      expect((await B.remainingBoth(k, 500n, 500n, (d0 + 31) * D - 1))[1]).to.equal(0n);
      expect((await B.remainingBoth(k, 500n, 500n, (d0 + 31) * D))[1]).to.equal(500n);
      await expect(B.chargeBoth(k, 1, 500n, 500n, 1, (d0 + 31) * D - 1)).to.be.revertedWithCustomError(B, "LimitExceeded");
      await B.chargeBoth(k, 500n, 500n, 500n, 1, (d0 + 31) * D);
    }
  });

  it("buckets.no_sliding_window_exceeds_limit", async function () {
    // (ADV) Random search for a 24 h window holding more than the day limit. 2,400 sequences of 30-110 charges
    // with times hugging hour boundaries and "24 h after an earlier charge +-1 s", amounts mostly whole limits.
    // Every closed 24 h window over the accepted charges is checked; the result is also compared, charge by charge,
    // with the A6.3 rule computed in JS (so the contract is neither looser nor stricter than the rule).
    this.timeout(1_200_000);
    const rng = makeRng(SEED + 20);
    const SEQS = Number(process.env.KEEL_FUZZ_SEQS || 2400);
    const limits = () => rng.pick([1n, 7n, 100n, 1000n, 100n * F, 25_000n * F, MAX_SUM, BigInt(rng.int(2, 1_000_000))]);
    let charges = 0, accepted = 0, tight = 0, boundaryHits = 0;
    let worst = 0;
    for (let s = 0; s < SEQS; s++) {
      const L = limits();
      const withMonth = rng.chance(0.3);
      const M = withMonth ? L * 5n : 0n;
      const seq = genSequence(rng, { n: rng.int(30, 110), limit: L, month: false });
      const res = await run(nextKey(), seq, L, M, withMonth);
      const acc = seq.filter((c, i) => res[i] && c.a > 0n);
      charges += seq.length;
      accepted += acc.length;
      boundaryHits += seq.filter((c) => c.t % H === 0 || c.t % H === H - 1).length;
      const { best, at } = maxWindowSum(acc, DAY_WIN);
      ok(best <= L, () => `seed ${SEED} seq ${s}: window [${at}] holds ${best} > limit ${L}`);
      if (best === L) tight++;
      const r = Number((best * 1000n) / L) / 1000;
      if (r > worst) worst = r;
      if (WINDOW_ONLY) continue;
      const model = modelAccepts(seq, L, M, withMonth);
      for (let i = 0; i < seq.length; i++) {
        ok(res[i] === model[i], () => `seed ${SEED} seq ${s} charge ${i} (t ${seq[i].t}, a ${seq[i].a}) contract ${res[i]} vs rule ${model[i]}`);
      }
    }
    console.log(`      seed ${SEED}: ${SEQS} sequences, ${charges} charges (${boundaryHits} on an hour boundary +-0/-1 s), ${accepted} accepted; ` +
      `max window/limit = ${worst}; ${tight} sequences reached the limit exactly in some window`);
    expect(tight).to.be.greaterThan(SEQS / 2); // the search really pushes windows up to the limit
  });

  it("buckets.month_limit_31_days", async function () {
    // (ADV) The same search over 30-day windows: daily buckets, day boundaries, "30 days after a charge +-1 s".
    // Every closed 30-day window must hold <= the 30-day limit, and every 24 h window <= the day limit.
    this.timeout(1_200_000);
    const rng = makeRng(SEED + 30);
    const SEQS = Number(process.env.KEEL_FUZZ_SEQS_MONTH || 1000);
    let charges = 0, tight = 0;
    for (let s = 0; s < SEQS; s++) {
      const L = rng.pick([100n, 1000n, 500n * F, BigInt(rng.int(2, 100_000))]);
      // Day limit = month limit stresses the 30-day ring alone; 5x is the production ratio (D11).
      const dayL = rng.chance(0.5) ? L : L / 5n + 1n;
      const seq = genSequence(rng, { n: rng.int(30, 90), limit: rng.chance(0.5) ? dayL : L, month: true });
      const res = await run(nextKey(), seq, dayL, L, true, 4);
      const acc = seq.filter((c, i) => res[i] && c.a > 0n);
      charges += seq.length;
      const m = maxWindowSum(acc, MONTH_WIN);
      ok(m.best <= L, () => `seed ${SEED} seq ${s}: 30-day window [${m.at}] holds ${m.best} > ${L}`);
      const d = maxWindowSum(acc, DAY_WIN);
      ok(d.best <= dayL, () => `seed ${SEED} seq ${s}: 24 h window [${d.at}] holds ${d.best} > ${dayL}`);
      if (m.best === L) tight++;
      if (WINDOW_ONLY) continue;
      const model = modelAccepts(seq, dayL, L, true);
      for (let i = 0; i < seq.length; i++) ok(res[i] === model[i], () => `seed ${SEED} seq ${s} charge ${i}`);
    }
    console.log(`      seed ${SEED}: ${SEQS} sequences, ${charges} charges; ${tight} reached the 30-day limit exactly`);
    expect(tight).to.be.greaterThan(SEQS / 4);
    // Directed: a whole 30-day limit at the last second of day d, then again at the first second of day d + 30
    // (30 days + 1 s later: inside one 30-day-and-a-bit span, and the classic 2x of a 30-bucket ring). Refused
    // until the start of day d + 31.
    const k = nextKey();
    const L = 500n;
    const d = Math.floor(T0 / D) + 3;
    await B.chargeBoth(k, L, L, L, 4, d * D + D - 1);
    await expect(B.chargeBoth(k, L, L, L, 4, (d + 30) * D)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(4);
    await expect(B.chargeBoth(k, 1, L, L, 4, (d + 31) * D - 1)).to.be.revertedWithCustomError(B, "LimitExceeded").withArgs(4);
    await B.chargeBoth(k, L, L, L, 4, (d + 31) * D);
  });

  it("buckets.charge_gas_le_25k", async () => {
    // Gas of the library call inside a transaction (cold storage, as in a real KeelPolicy call), measured with
    // gasleft() around Buckets.charge. Steady state = the account already used its ring before.
    const L = 1000n * F;
    const k = nextKey();
    const gasOf = async (tx) => {
      const rc = await (await tx).wait();
      const ev = rc.logs.map((l) => B.interface.parseLog(l)).find((e) => e && e.name === "ChargeGas");
      return Number(ev.args.gasUsed);
    };
    const at = async (t) => rpc("evm_setNextBlockTimestamp", [t]);
    const base = Math.floor((await ethers.provider.getBlock("latest")).timestamp / D) * D + 10 * D;
    const g = {};
    await at(base + 10);
    g.firstEver = await gasOf(B.chargeMeasured(k, F, L, 5n * L, 3)); // zero -> non-zero slots
    await at(base + 20);
    g.sameHour = await gasOf(B.chargeMeasured(k, F, L, 5n * L, 3));
    await at(base + H + 5);
    g.nextHourMaybeFreshSlot = await gasOf(B.chargeMeasured(k, F, L, 5n * L, 3));
    await at(base + H + 6);
    g.sameHourAgain = await gasOf(B.chargeMeasured(k, F, L, 5n * L, 3));
    await at(base + D + 5);
    g.nextDayFreshDaySlot = await gasOf(B.chargeMeasured(k, F, L, 5n * L, 3)); // may write a never-used slot
    // Warm the whole ring once (every lane written), then measure rollovers that land in used slots.
    const kw = nextKey();
    const bw = base + 2 * D;
    for (let i = 0; i < 31; i++) await B.chargeBoth(kw, 1, L, 5n * L, 3, bw + i * D); // every day lane
    const hw = bw + 31 * D;
    for (let i = 0; i < 25; i++) await B.chargeBoth(kw, 1, L, 5n * L, 3, hw + i * H); // every hour lane
    await at(hw + 25 * H + 7);
    g.nextHourWarmRing = await gasOf(B.chargeMeasured(kw, F, L, 5n * L, 3));
    await at(hw + 25 * H + 9);
    g.sameHourWarmRing = await gasOf(B.chargeMeasured(kw, F, L, 5n * L, 3));
    const nextDayT = (Math.floor((hw + 25 * H + 9) / D) + 1) * D + 11;
    // 23:30, after 22 quiet hours: walks the 22 live hourly lanes written above (an expiry walk, reported)
    await at(nextDayT - 11 - 1800);
    g.walk22LiveHours = await gasOf(B.chargeMeasured(kw, F, L, 5n * L, 3));
    // 00:00:11 the next day: next hour and next day, both lanes in already-written slots
    await at(nextDayT);
    g.nextDayWarmRing = await gasOf(B.chargeMeasured(kw, F, L, 5n * L, 3));
    // Day-only rings (buckets 6, 7, 8).
    const k2 = nextKey();
    await at(nextDayT + 10);
    g.dayOnlyFirst = await gasOf(B.chargeDayMeasured(k2, F, L, 8));
    await at(nextDayT + 20);
    g.dayOnlySameHour = await gasOf(B.chargeDayMeasured(k2, F, L, 8));
    // Worst cases: (a) 25 live hourly lanes and a jump of exactly 24 h (24 lanes walked, 1 day lane);
    // (b) 31 live daily lanes and a jump of exactly 30 days (30 day lanes walked; the hour ring resets).
    const k3 = nextKey();
    const b3 = nextDayT + 5 * D - ((nextDayT + 5 * D) % D);
    for (let i = 0; i < 25; i++) await B.chargeBoth(k3, 1, L, 5n * L, 3, b3 + i * H);
    await at(b3 + 24 * H + 24 * H);
    g.worstHourWalk = await gasOf(B.chargeMeasured(k3, 1, L, 5n * L, 3));
    const k4 = nextKey();
    const b4 = b3 + 10 * D;
    for (let i = 0; i < 31; i++) await B.chargeBoth(k4, 1, L, 5n * L, 3, b4 + i * D);
    await at(b4 + 30 * D + 30 * D);
    g.worstDayWalk = await gasOf(B.chargeMeasured(k4, 1, L, 5n * L, 3));
    console.log("      Buckets.charge gas (library call):", JSON.stringify(g));
    for (const key of ["sameHour", "sameHourAgain", "nextHourWarmRing", "sameHourWarmRing", "nextDayWarmRing", "dayOnlySameHour"]) {
      expect(g[key], key).to.be.at.most(25_000);
    }
    // Bounded, reported, not under 25k: first use of a ring or of a never-written slot (zero -> non-zero, a
    // one-time 17.1k per slot over the ring's life) and the full expiry walks.
    for (const key of ["firstEver", "walk22LiveHours", "nextHourMaybeFreshSlot", "nextDayFreshDaySlot", "dayOnlyFirst", "worstHourWalk", "worstDayWalk"]) {
      expect(g[key], key).to.be.at.most(80_000);
    }
  });
});
