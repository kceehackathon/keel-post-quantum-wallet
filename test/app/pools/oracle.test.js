"use strict";
// P20 oracle (A8.1, I15): records before trade, speed limit, 25 hourly anchor buckets at their exact boundary,
// k6h / kMin24, warm-up, long gaps, first-trade and empty-pool behaviour, adversarial timing fuzz.
const { expect } = require("chai");
const { rpc } = require("../helpers/time");
const F = require("./fixture");
const { prng, fuzzN } = require("./prng");

const { MODE, WAD } = F;
const LN11 = 95_310_179_804_324_860n; // floor(ln 1.1 * 1e18), the contract's constant
const TICK = 1e-4;

const setNext = async (t) => rpc("evm_setNextBlockTimestamp", ["0x" + BigInt(t).toString(16)]);
const latestTs = async () => Number(BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).timestamp));
async function pokeAt(ctx, p, t) {
  await setNext(t);
  const rc = await (await ctx.pools.poke(p)).wait();
  const st = await ctx.pools.oracleExt(p, { blockTag: rc.blockNumber });
  const o = await ctx.pools.oracle(p, { blockTag: rc.blockNumber });
  return { t, lnPO: st.lnPO, o, block: rc.blockNumber };
}
const lnOf = (wad) => Math.log(Number(wad)) - Math.log(1e18);

/** Expected anchor from a record of pokes {t, lnPO} (lnPO as a JS float in real-price log). */
function expectAnchor(records, now) {
  const h = Math.floor(now / 3600);
  const live = records.filter((r) => Math.floor(r.t / 3600) >= h - 24 && r.t <= now);
  return { lo: Math.min(...live.map((r) => r.ln)), hi: Math.max(...live.map((r) => r.ln)) };
}

describe("pools/oracle", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("pools.oracle_records_before_trade", async () => {
    // ADV: a push inside a block is never priced for the time before it. The first touch of block B records the
    // price held since the previous touch (pre-trade); a push in B and an everyday swap later in B: the swap is
    // refused because pO did not move. One second later the TWAP carries the pushed price for exactly 1 s.
    const ctx = await F.setup();
    const t0 = (await latestTs()) + 10;
    await setNext(t0);
    await F.seedPool(ctx, 0, 30n * WAD, 90_000n * ctx.U);
    const born = Number((await ctx.pools.oracleExt(0)).bornAt);
    await pokeAt(ctx, 0, born + 2000);
    const attacker = F.newHolder("att");
    const victim = F.newHolder("vic");
    await F.deposit(ctx, victim, 0, 10_000n * ctx.U);
    const s = await F.poolState(ctx, 0);
    const amt = F.amountToSpot(s.x, s.y, (s.y * WAD * 10n) / s.x, true);
    await F.deposit(ctx, attacker, 0, amt + 1n);
    const p0 = (s.y * WAD) / s.x;
    const tB = born + 3000;
    await rpc("evm_setAutomine", [false]);
    await setNext(tB);
    const txPush = await F.asP(ctx, "credit", "liquidationSale", [attacker, 0, false, amt, 0]);
    const txE = await ctx.acct.eSwap(ctx.pools.target, victim, 0, true, 100n * ctx.U, 0, { gasLimit: 3_000_000 });
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const rcPush = await txPush.wait();
    let eFailed = false;
    try { await txE.wait(); } catch { eFailed = true; }
    expect(eFailed, "an everyday swap after a same-block push must be refused").to.equal(true);
    await expect(ctx.acct.eSwap.staticCall(ctx.pools.target, victim, 0, true, 100n * ctx.U, 0)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    const st = await ctx.pools.oracleExt(0, { blockTag: rcPush.blockNumber });
    expect(Math.abs(Number(st.lnPO) / 1e18 - lnOf(p0)) < 1e-12, "pO moved inside the push block").to.equal(true);
    const pp = await F.spotWad(ctx, 0);
    // one second later: the TWAP holds the pushed price for 1 s of the 3001 s since birth (the only observation
    // older than 1,800 s is the birth one); a post-trade record would have priced [t1, tB] at the pushed price
    const r = await pokeAt(ctx, 0, tB + 1);
    const expected = (3000 * lnOf(p0) + 1 * lnOf(pp)) / 3001;
    const broken = (2000 * lnOf(p0) + 1001 * lnOf(pp)) / 3001;
    const got = lnOf(r.o.twapWad);
    expect(Math.abs(got - expected) < 1e-9, `twap ${got} vs expected ${expected} (broken would be ${broken})`).to.equal(true);
  });

  it("pools.po_speed_limit_10pct_per_30min", async () => {
    // I15, ADV: a held x2 push. pO follows at the speed limit and never faster: between consecutive pokes
    // (lnPO' - lnPO) * 1800 <= ln(1.1) * dt exactly (integers), so after 3.6 h pO is just under x2.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const att = F.newHolder("att");
    const p0 = await F.spotWad(ctx, 0);
    let prev = await pokeAt(ctx, 0, (await latestTs()) + 1);
    await F.pushTo(ctx, att, 0, p0 * 2n);
    let t = prev.t;
    const start = prev;
    for (let i = 0; i < 26; i++) {
      t += 500;
      const cur = await pokeAt(ctx, 0, t);
      const d = cur.lnPO - prev.lnPO;
      const dt = BigInt(cur.t - prev.t);
      expect((d < 0n ? -d : d) * 1800n <= LN11 * dt, `step ${i}: moved ${d} in ${dt}s`).to.equal(true);
      // the reported Wad values obey the same bound up to their integer floor (1 unit)
      const ratio = Number(cur.o.pOWad) / Number(prev.o.pOWad);
      expect(ratio <= Math.pow(1.1, Number(dt) / 1800) * (1 + 1e-12) + 1 / Number(prev.o.pOWad)).to.equal(true);
      prev = cur;
    }
    const hours = (prev.t - start.t) / 3600;
    const moved = Number(prev.lnPO - start.lnPO) / 1e18;
    expect(moved <= Math.log(1.1) * (prev.t - start.t) / 1800 + 1e-12).to.equal(true);
    expect(hours).to.be.closeTo(3.61, 0.01);
    expect(Math.exp(moved)).to.be.within(1.95, 2.0);
  });

  it("pools.oracle_speed_limit_fuzz_adversarial_timing", async () => {
    // ADV fuzz: pushes up and down of any size, same-block sequences (several pushes and pokes in one block),
    // one-second-apart sequences, long gaps. Over EVERY pair of observed pokes i < j, |lnPO_j - lnPO_i| * 1800 <=
    // ln(1.1) * (t_j - t_i); and low24 <= pO <= high24, kMin24 <= kNow at every poke.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const att = F.newHolder("att");
    const r = prng(4242);
    const recs = [];
    let t = await latestTs();
    for (let i = 0; i < fuzzN(45, 6); i++) {
      const kind = r.next();
      const target = (await F.spotWad(ctx, 0)) * BigInt(Math.round(r.pick([0.2, 0.5, 0.9, 1.05, 1.5, 3, 8]) * 1000)) / 1000n;
      if (kind < 0.35) {
        // same block: push, poke, push back partially, poke
        await rpc("evm_setAutomine", [false]);
        t += r.pick([1, 2, 600]);
        await setNext(t);
        const s = await F.poolState(ctx, 0);
        const cur = (s.y * WAD) / s.x;
        const buyX = target > cur;
        const amt = F.amountToSpot(s.x, s.y, target, buyX);
        const a = buyX ? 0 : 1;
        const box = await ctx.factory.boxOf(att);
        await ctx.tokens[a].mint(box, amt + 10n);
        await ctx.ledger.flush(att, a);
        await F.asP(ctx, "credit", "liquidationSale", [att, 0, !buyX, amt, 0]);
        await ctx.pools.poke(0);
        await rpc("evm_mine", []);
        await rpc("evm_setAutomine", [true]);
      } else {
        t += r.pick([1, 1, 1, 30, 360, 1800, 7200, 3 * 86400]);
        await setNext(t);
        await F.pushTo(ctx, att, 0, target);
        t = await latestTs();
      }
      t += r.pick([1, 0, 5]);
      if (t <= (await latestTs())) t = (await latestTs()) + 1;
      const rec = await pokeAt(ctx, 0, t);
      recs.push(rec);
      expect(rec.o.low24Wad <= rec.o.pOWad && rec.o.pOWad <= rec.o.high24Wad, `anchor order #${i}`).to.equal(true);
      expect(rec.o.kMin24 <= rec.o.kNow, `kMin24 #${i}`).to.equal(true);
    }
    for (let i = 0; i < recs.length; i++) {
      for (let j = i + 1; j < recs.length; j++) {
        const d = recs[j].lnPO - recs[i].lnPO;
        const dt = BigInt(recs[j].t - recs[i].t);
        expect((d < 0n ? -d : d) * 1800n <= LN11 * dt, `pokes ${i}..${j}: |dln| ${d} over ${dt}s`).to.equal(true);
      }
    }
  });

  it("pools.anchor_25_buckets_low_high", async () => {
    // low24 / high24 = min / max of pO over the buckets stamped in [h - 24, h] plus the current value, widened by at
    // most one 1e-4 tick. A pO swing is pushed and released; pokes every 20 minutes for 30 hours; each poke's view
    // is compared with a model of the buckets built from the pokes themselves.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const att = F.newHolder("att");
    const p0 = await F.spotWad(ctx, 0);
    let t = await latestTs();
    const recs = [];
    const plan = [[0, 1.5], [3, 1.0], [6, 0.7], [9, 1.0]]; // hour offsets: push targets
    for (let step = 0; step < 90; step++) {
      t += 1200;
      const hourOff = step / 3;
      const pl = plan.find((x) => Math.abs(x[0] - hourOff) < 1e-9);
      if (pl) {
        await setNext(t);
        await F.pushTo(ctx, att, 0, (p0 * BigInt(Math.round(pl[1] * 1000))) / 1000n);
        // the push's own first touch poked too: it is a bucket record like any other
        const pt = await latestTs();
        recs.push({ t: pt, ln: Number((await ctx.pools.oracleExt(0)).lnPO) / 1e18 });
        t = pt + 1;
      }
      const rec = await pokeAt(ctx, 0, t);
      recs.push({ t: rec.t, ln: Number(rec.lnPO) / 1e18 });
      const e = expectAnchor(recs, rec.t);
      const lo = lnOf(rec.o.low24Wad), hi = lnOf(rec.o.high24Wad);
      expect(lo <= e.lo + 1e-12 && lo >= e.lo - TICK - 1e-9, `low24 at step ${step}: ${lo} vs ${e.lo}`).to.equal(true);
      expect(hi >= e.hi - 1e-12 && hi <= e.hi + TICK + 1e-9, `high24 at step ${step}: ${hi} vs ${e.hi}`).to.equal(true);
    }
  });

  it("pools.anchor_boundary_24h_exactly_25_buckets", async () => {
    // ADV boundary: a high pO recorded at the LAST second of hour h0 is still in high24 exactly 24 h later (the last
    // second of hour h0 + 24: 25 live buckets), and gone one second after that, at the first second of hour h0 + 25
    // (24 h + 1 s after it was recorded). A stamp >= h - 24 therefore covers every instant of the last 24 h.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const att = F.newHolder("att");
    const p0 = await F.spotWad(ctx, 0);
    // raise pO for a while, then drop the spot back so pO falls again
    let t = await latestTs();
    await F.pushTo(ctx, att, 0, (p0 * 13n) / 10n);
    t = await latestTs();
    const h0 = Math.floor(t / 3600) + 2;
    const tHigh = h0 * 3600 + 3599;
    // the poke at tHigh records the maximum pO, and the push is released IN THE SAME BLOCK (after the poke), so
    // no later bucket holds a value that close to the maximum (the next poke is 30 min later: pO lower by ~9%)
    const s = await F.poolState(ctx, 0);
    const amt = F.amountToSpot(s.x, s.y, p0, false);
    await F.deposit(ctx, att, 1, amt + 10n);
    await rpc("evm_setAutomine", [false]);
    await setNext(tHigh);
    const tx1 = await ctx.pools.poke(0);
    const tx2 = await F.asP(ctx, "credit", "liquidationSale", [att, 0, true, amt, 0]);
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const rcHigh = await tx1.wait(); await tx2.wait();
    const high = { lnPO: (await ctx.pools.oracleExt(0, { blockTag: rcHigh.blockNumber })).lnPO };
    // pO falls back over the next hours (pokes every 30 min keep it moving)
    let tt = tHigh;
    for (let i = 0; i < 6; i++) { tt += 1800; await pokeAt(ctx, 0, tt); }
    const highLn = Number(high.lnPO) / 1e18;
    const check = async (at, present) => {
      const r = await pokeAt(ctx, 0, at);
      const hi = lnOf(r.o.high24Wad);
      if (present) expect(hi >= highLn - 1e-12, `high missing at +${at - tHigh}s`).to.equal(true);
      else expect(hi < highLn - 1e-3, `high still present at +${at - tHigh}s`).to.equal(true);
    };
    await check(tHigh + 86_400 - 1, true); // 24 h later minus 1 s
    await check(tHigh + 86_400, true); // exactly 24 h later = the last second of hour h0 + 24
    await check(tHigh + 86_401, false); // first second of hour h0 + 25: the bucket of h0 is stale
    // the 7-day anchor still has it
    const ext = await ctx.pools.oracleExt(0);
    expect(lnOf(ext.high7dWad) >= highLn - 1e-12).to.equal(true);
  });

  it("pools.k6h_and_kmin24", async () => {
    const ctx = await F.setup();
    const lp = await F.designPool(ctx);
    let t = await latestTs();
    for (let i = 0; i < 40; i++) { t += 600; await pokeAt(ctx, 0, t); } // > 6 h of history at k0
    const k0 = (await pokeAt(ctx, 0, t += 600)).o.kNow;
    // the LP removes half: x and y halve, k falls to k0 / 4
    await setNext(t += 60);
    await F.removeAs(ctx, lp, 0, (await ctx.pools.lpOf(0, lp)) / 2n);
    const tRemove = t;
    const after = await ctx.pools.oracle(0);
    expect(after.kNow * 4n).to.be.closeTo(k0, k0 / 10n ** 9n);
    // kMin24 includes the drop at once (the removal recorded the lower depth in the bucket)
    expect(Number(after.kMin24) / Number(after.kNow)).to.be.within(1 - 2e-4, 1);
    // k6h is a 6-hour geometric mean: about k0/2 after 3 h, k0/4 after 6.5 h
    let r;
    for (let i = 0; i < 18; i++) r = await pokeAt(ctx, 0, t += 600);
    const ratio3h = Number(r.o.k6h) / Number(k0);
    expect(Math.log(ratio3h)).to.be.closeTo(Math.log(0.5), 0.05);
    for (let i = 0; i < 21; i++) r = await pokeAt(ctx, 0, t += 600);
    expect(Number(r.o.k6h) / Number(r.o.kNow)).to.be.closeTo(1, 1e-9);
    // the LP adds the depth back: kMin24 stays at the low until the buckets of the drop expire (25 buckets)
    const h = F.newHolder("h");
    await F.deposit(ctx, h, 1, 30n * WAD); await F.deposit(ctx, h, 0, 90_000n * ctx.U);
    await setNext(t += 60);
    await F.addAs(ctx, h, 0, 15n * WAD, 45_000n * ctx.U);
    const lowK = after.kNow;
    r = await pokeAt(ctx, 0, t += 60);
    expect(r.o.kMin24 <= lowK).to.equal(true);
    r = await pokeAt(ctx, 0, (Math.floor(tRemove / 3600) + 24) * 3600 + 3599);
    expect(r.o.kMin24 <= lowK, "kMin24 forgot the drop within 24 h").to.equal(true);
    // the last bucket holding the low k is the hour of the re-add (its poke saw the pre-add depth)
    const hLast = Math.floor((t - 60) / 3600);
    r = await pokeAt(ctx, 0, (hLast + 25) * 3600 + 1);
    expect(r.o.kMin24 > lowK * 3n, "kMin24 should have recovered after 25 buckets").to.equal(true);
    // the 7-day trailing minimum still remembers it
    const ext = await ctx.pools.oracleExt(0);
    expect(ext.kMin7d <= lowK).to.equal(true);
  });

  it("pools.warmup_30min", async () => {
    // ADV: a pool younger than 30 minutes refuses everyday swaps and everyday liquidity (pO is only the first LP's
    // spot); strong-key swaps work at once.
    const ctx = await F.setup();
    const v = F.newHolder("v");
    await F.deposit(ctx, v, 0, 10_000n * ctx.U); await F.deposit(ctx, v, 1, 10n * WAD);
    const lp = await F.seedPool(ctx, 0, 30n * WAD, 90_000n * ctx.U);
    const t0 = Number((await ctx.pools.oracleExt(0)).bornAt);
    await setNext(t0 + 1796);
    await expect(ctx.acct.eSwap(ctx.pools.target, v, 0, true, 100n * ctx.U, 0)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    await setNext(t0 + 1797);
    await expect(F.removeAs(ctx, lp, 0, 1000n, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    await setNext(t0 + 1798);
    await expect(F.addAs(ctx, v, 0, WAD, 3_000n * ctx.U, MODE.EVERYDAY)).to.be.revertedWithCustomError(ctx.pools, "PriceProtection");
    await setNext(t0 + 1799);
    await F.swapAs(ctx, v, 0, true, 100n * ctx.U, MODE.STRONG); // strong key: no warm-up
    await setNext(t0 + 1800); // exactly 30 minutes old: warm
    await ctx.acct.eSwap(ctx.pools.target, v, 0, false, 10n ** 16n, 0);
  });

  it("pools.oracle_long_gap_first_trade_empty_pool", async () => {
    const ctx = await F.setup();
    // empty pool: views are zero, poke is a no-op, swaps NoLiquidity, unlisted pool reverts
    const o = await ctx.pools.oracle(0);
    expect(o.pOWad).to.equal(0n);
    await (await ctx.pools.poke(0)).wait();
    expect((await ctx.pools.oracleExt(0)).lastTs).to.equal(0n);
    await expect(ctx.pools.poke(5)).to.be.revertedWithCustomError(ctx.pools, "NoLiquidity");
    await expect(ctx.pools.oracle(5)).to.be.revertedWithCustomError(ctx.pools, "NoLiquidity");
    await expect(ctx.pools.poolOf(0)).to.be.revertedWithCustomError(ctx.pools, "NoLiquidity");
    // first liquidity: pO = spot, TWAP = spot, anchors = spot (one tick wide)
    await F.seedPool(ctx, 0, 30n * WAD, 90_000n * ctx.U);
    const s = await ctx.pools.oracle(0);
    expect(s.pOWad).to.be.closeTo(s.spotWad, s.spotWad / 10n ** 12n);
    expect(s.twapWad).to.be.closeTo(s.spotWad, s.spotWad / 10n ** 12n);
    expect(Number(s.high24Wad) / Number(s.low24Wad)).to.be.within(1, 1 + 2.1e-4);
    // a long gap with no trades at a pushed price: the view and a poke agree; pO catches up at most 1.1 per 30 min
    const att = F.newHolder("att");
    await F.pushTo(ctx, att, 0, s.spotWad * 3n);
    const t1 = await latestTs();
    const before = await ctx.pools.oracleExt(0);
    const tGap = t1 + 3 * 86400;
    await setNext(tGap);
    await rpc("evm_mine", []);
    const v = await ctx.pools.oracle(0);
    const vs = await ctx.pools.oracleExt(0);
    const r = await pokeAt(ctx, 0, tGap + 1);
    expect(Math.abs(Number(r.lnPO - vs.lnPO))).to.be.lessThan(1e14); // view at tGap vs poke 1 s later
    expect(r.o.pOWad).to.be.closeTo(v.pOWad, v.pOWad / 1000n);
    // after 3 days the TWAP is the held price and pO has caught up (the limit allows far more than x3)
    // (the window still holds the few seconds at the old price before the push: ~1e-5 here)
    expect(Number(r.o.pOWad) / Number(r.o.spotWad)).to.be.closeTo(1, 1e-4);
    const moved = Number(r.lnPO - before.lnPO) / 1e18;
    expect(moved <= Math.log(1.1) * (r.t - Number(before.lastTs)) / 1800).to.equal(true);
    // with no poke for 3 days every hourly bucket is stale: low24 = high24 = the current pO
    expect(Number(r.o.high24Wad) / Number(r.o.low24Wad)).to.be.within(1, 1 + 2.1e-4);
    // the 7-day anchor still holds the earlier, lower price
    const ext = await ctx.pools.oracleExt(0);
    expect(ext.low7dWad * 2n < r.o.pOWad).to.equal(true);
  });

  it("pools.oracle_view_equals_poke", async () => {
    // oracle() is a pure function of storage and the timestamp: the view at time t equals the state a poke at t
    // writes, across random histories (so KeelCredit can read health without poking).
    const ctx = await F.setup();
    await F.designPool(ctx);
    const att = F.newHolder("att");
    const r = prng(99);
    let t = await latestTs();
    for (let i = 0; i < fuzzN(20, 5); i++) {
      if (r.next() < 0.5) { await setNext(t += r.int(1, 4000)); await F.pushTo(ctx, att, 0, (await F.spotWad(ctx, 0)) * BigInt(r.int(70, 140)) / 100n); t = await latestTs(); }
      t += r.int(1, 20000);
      // the view in an empty block at t ...
      const s1 = await rpc("evm_snapshot");
      await setNext(t);
      await rpc("evm_mine", []);
      const v = await ctx.pools.oracle(0);
      const ve = await ctx.pools.oracleExt(0);
      const vs = await ctx.pools.oracleExt(0);
      await rpc("evm_revert", [s1]);
      // ... equals the state a poke at t writes
      const pk = await pokeAt(ctx, 0, t);
      const pe = await ctx.pools.oracleExt(0, { blockTag: pk.block });
      expect(pk.lnPO, `lnPO #${i}`).to.equal(vs.lnPO);
      for (const f of ["spotWad", "twapWad", "pOWad", "low24Wad", "high24Wad", "kNow", "k6h", "kMin24"]) {
        expect(pk.o[f], `${f} #${i}`).to.equal(v[f]);
      }
      for (const f of ["low7dWad", "high7dWad", "kMin7d", "peakWad", "floorWad", "pHiWad", "pLoWad"]) expect(pe[f], `${f} #${i}`).to.equal(ve[f]);
    }
  });
});
