"use strict";
// P20 LP accounting (ADV): first-LP inflation and donations, round trips never gain (decimals 6/8/18 against 6
// and 18), LP value never falls on a swap except by the price move, pro-rata fairness, and the reserves really are
// ledger supply shares that earn the lenders' interest.
const { expect } = require("chai");
const { rpc } = require("../helpers/time");
const F = require("./fixture");
const M = require("./refmodel");
const { prng, fuzzN } = require("./prng");

const { WAD, RAY2, DEAD } = F;
const wait = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };

describe("pools/lp (ADV)", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  it("pools.lp_first_lp_inflation_and_donation_fail", async () => {
    const ctx = await F.setup();
    const att = F.newHolder("att");
    const vic = F.newHolder("vic");
    await F.deposit(ctx, att, 1, 10n ** 24n); await F.deposit(ctx, att, 0, 10n ** 18n);
    await F.deposit(ctx, vic, 1, 100n * WAD); await F.deposit(ctx, vic, 0, 300_000n * ctx.U);
    // 1) the attacker mints the smallest first position: sqrt(x u) must exceed the 1,000 units burned to DEAD
    const x0 = 1_000_000_000_000n, u0 = 3_000n; // spot 3e-9 real = 3,000 fUSD per fETH
    await F.addAs(ctx, att, 0, x0, u0);
    const L0 = (await F.poolState(ctx, 0)).L;
    expect(await ctx.pools.lpOf(0, DEAD)).to.equal(1000n);
    // 2) a "donation": a module crediting the pool holder directly (no user path can do this; ClaimDesk or a bug
    //    could). KeelPools tracks its own share counts, so the donation is inert: it is never priced or paid out.
    const holder = await ctx.pools.poolHolder(0);
    const donate = 50_000n * ctx.U;
    await F.deposit(ctx, att, 0, donate);
    await F.asL(ctx, "misc", "moveShares", [0, att, holder, await ctx.ledger.toShares(0, donate, false)]);
    // 3) the attacker also inflates the unit value with wash trades (fees grow k): costs it fees, mostly to DEAD
    await rpc("evm_increaseTime", [1801]);
    for (let i = 0; i < 5; i++) {
      await F.swapAs(ctx, att, 0, true, 250n);
      await F.swapAs(ctx, att, 0, false, 7n * 10n ** 10n);
    }
    // 4) the price is walked back to pO (any trader does this; adds need spot within 0.5% of pO), then the victim
    //    deposits 10 fETH + 30,000 fUSD at the pool price and withdraws everything
    await F.pushTo(ctx, att, 0, (await ctx.pools.oracle(0)).pOWad);
    const sx0 = await F.sharesOf(ctx, 1, vic), su0 = await F.sharesOf(ctx, 0, vic);
    const s = await F.poolState(ctx, 0);
    const maxU = (10n * WAD * s.y) / s.x + 1n;
    const add = await F.addAs(ctx, vic, 0, 10n * WAD, maxU);
    expect(add.out > 0n).to.equal(true);
    await F.removeAs(ctx, vic, 0, await ctx.pools.lpOf(0, vic));
    const sx1 = await F.sharesOf(ctx, 1, vic), su1 = await F.sharesOf(ctx, 0, vic);
    // the victim loses at most a few base units of rounding, never a material amount
    const lossX = sx0 - sx1, lossU = su0 - su1;
    expect(lossX >= 0n && lossU >= 0n).to.equal(true);
    expect(lossU <= 10n, `victim lost ${lossU} fUSD units`).to.equal(true);
    expect(lossX * s.y / s.x <= 10n, `victim lost ${lossX} fETH units`).to.equal(true);
    // the donation stayed unowned: the pool's tracked shares never include it, the ledger holder has it extra
    const st = await F.poolState(ctx, 0);
    const [ledgerShU] = await ctx.ledger.supplyOf(0, holder);
    expect(ledgerShU - st.sU).to.equal(await ctx.ledger.toShares(0, donate, false));
    expect(L0 > 1000n).to.equal(true);
  });

  it("pools.lp_round_trip_never_gains_fuzz", async () => {
    // ADV, seeded: add then remove everything, in the same block or later, never returns more shares than paid on
    // either side, for X decimals 6, 8, 18 against fUSD decimals 6 and 18, with interest accrual and folds between.
    const r = prng(808);
    for (const fusdDecimals of [6, 18]) {
      const ctx = await F.setup({ fusdDecimals, xDecimals: [18, 8, 6] });
      const units = [10n ** 18n, 10n ** 8n, 10n ** 6n];
      const U = ctx.U;
      await F.seedPool(ctx, 0, 1_000n * units[0], 3_000_000n * U);
      await F.seedPool(ctx, 1, 100n * units[1], 9_000_000n * U);
      await F.seedPool(ctx, 2, 5_000_000n * units[2], 500_000n * U);
      await wait(1801);
      const b = F.newHolder("b");
      await F.deposit(ctx, b, 0, 50_000_000n * U);
      await F.asL(ctx, "credit", "borrow", [0, b, 30_000_000n * U]);
      for (let i = 0; i < fuzzN(24, 8); i++) {
        const p = r.int(0, 2);
        const who = F.newHolder("rt");
        const s = await F.poolState(ctx, p);
        const ax = r.big(1n, s.x / 5n, true), au = r.big(1n, s.y / 5n, true);
        await F.deposit(ctx, who, p + 1, ax); await F.deposit(ctx, who, 0, au);
        const sx0 = await F.sharesOf(ctx, p + 1, who), su0 = await F.sharesOf(ctx, 0, who);
        try { await F.addAs(ctx, who, p, ax, au); } catch (e) { if (/BadAmount/.test(e.message)) continue; throw e; }
        if (r.next() < 0.5) { await wait(r.int(1, 90 * 86400)); if (r.next() < 0.5) await (await ctx.pools.fold(p)).wait(); }
        // other LPs come and go in between
        if (r.next() < 0.3) { const o = F.newHolder("o"); await F.deposit(ctx, o, p + 1, s.x / 10n); await F.deposit(ctx, o, 0, s.y / 10n); await F.addAs(ctx, o, p, s.x / 10n, s.y / 10n); }
        await F.removeAs(ctx, who, p, await ctx.pools.lpOf(0 + p, who));
        const sx1 = await F.sharesOf(ctx, p + 1, who), su1 = await F.sharesOf(ctx, 0, who);
        // Interest while in the pool is earned as share VALUE (the same shares are worth more), never as extra
        // shares: with no swap in between, the pool's composition per unit is unchanged except by rounding in its
        // favour, so a round trip returns at most the shares paid on each side, whatever happened meanwhile.
        expect(sx1 <= sx0, `X shares gained #${i} (${fusdDecimals}): ${sx0} -> ${sx1}`).to.equal(true);
        expect(su1 <= su0, `fUSD shares gained #${i} (${fusdDecimals}): ${su0} -> ${su1}`).to.equal(true);
      }
    }
  });

  it("pools.lp_same_instant_round_trip_never_gains", async () => {
    // ADV, exact: add and remove in ONE block (no time, no interest): both share counts never rise.
    const r = prng(9001);
    for (const xDecimals of [[18, 8, 6], [6, 6, 18]]) {
      const ctx = await F.setup({ xDecimals });
      const units = xDecimals.map((d) => 10n ** BigInt(d));
      for (let p = 0; p < 3; p++) {
        // random depth and a random price between 1 and 100,000 fUSD per token (inside the supported range)
        const xt = r.big(10n ** 3n, 10n ** 6n, true);
        await F.seedPool(ctx, p, xt * units[p], xt * r.big(1n, 100_000n, true) * ctx.U);
      }
      await wait(1801);
      // interest has accrued for a while, so share values are not 1
      const b = F.newHolder("b");
      for (let a = 0; a < 4; a++) await F.deposit(ctx, b, a, 10n ** 30n);
      for (let a = 0; a < 4; a++) await F.asL(ctx, "credit", "borrow", [a, b, 5n * 10n ** 29n]);
      await wait(400 * 86400);
      for (let i = 0; i < fuzzN(30, 8); i++) {
        const p = r.int(0, 2);
        const who = F.newHolder("rt");
        const s = await F.poolState(ctx, p);
        const ax = r.big(1n, s.x * 3n, true), au = r.big(1n, s.y * 3n, true);
        await F.deposit(ctx, who, p + 1, ax); await F.deposit(ctx, who, 0, au);
        const sx0 = await F.sharesOf(ctx, p + 1, who), su0 = await F.sharesOf(ctx, 0, who);
        await rpc("evm_setAutomine", [false]);
        const t1 = await ctx.acct.addAs(ctx.pools.target, who, p, ax, au, F.MODE.STRONG, { gasLimit: 2_000_000 });
        await rpc("evm_mine", []);
        await rpc("evm_setAutomine", [true]);
        let ok = true; try { await t1.wait(); } catch { ok = false; }
        if (!ok) continue; // BadAmount on a deposit too small for one unit
        await rpc("evm_setAutomine", [false]);
        const t2 = await ctx.acct.removeAs(ctx.pools.target, who, p, await ctx.pools.lpOf(p, who), F.MODE.STRONG, { gasLimit: 2_000_000 });
        await rpc("evm_mine", []);
        await rpc("evm_setAutomine", [true]);
        await t2.wait();
        const sx1 = await F.sharesOf(ctx, p + 1, who), su1 = await F.sharesOf(ctx, 0, who);
        expect(sx1 <= sx0, `X shares rose #${i}: ${sx0} -> ${sx1}`).to.equal(true);
        expect(su1 <= su0, `fUSD shares rose #${i}: ${su0} -> ${su1}`).to.equal(true);
      }
    }
  });

  it("pools.lp_value_never_falls_on_swap_except_price_move", async () => {
    // An LP unit's value at price p is 2 sqrt(k p) / L plus its share of unfolded surplus. On a swap L is fixed and
    // k only grows (fees), and the pool's owned shares move exactly with the curve up to rounding in its favour, so
    // the only change in a unit's value is the price move (the factor sqrt(p1 / p0)): k / L^2 never falls. On an
    // add or a remove the price does not move and the owned shares per unit (sigmaX / L, sigmaU / L) never fall
    // (taken rounded up, returned rounded down); the curve's own rounding (down on growth) becomes surplus.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const t = F.newHolder("t");
    await F.deposit(ctx, t, 0, 10_000_000n * ctx.U); await F.deposit(ctx, t, 1, 5_000n * WAD);
    const r = prng(31337);
    const mm = F.newHolder("mm");
    let s0 = await F.poolState(ctx, 0);
    const kl = (s) => (s.x * s.y * 10n ** 36n) / (s.L * s.L); // k / L^2, scaled
    for (let i = 0; i < fuzzN(50, 6); i++) {
      const op = r.next();
      const kind = op < 0.6 ? "swap" : op < 0.8 ? "add" : "remove";
      if (kind === "add") {
        // an add needs spot within 0.5% of pO (D14): a trader re-centres first (a swap: k / L^2 checked below too)
        await F.pushTo(ctx, mm, 0, (await ctx.pools.oracle(0)).pOWad);
        const sm = await F.poolState(ctx, 0);
        expect(kl(sm) >= kl(s0), `k / L^2 fell on the re-centring swap #${i}`).to.equal(true);
        s0 = sm;
      }
      try {
        if (kind === "swap") await F.swapAs(ctx, t, 0, r.next() < 0.5, r.big(1n, s0.y / 12n, true));
        else if (kind === "add") await F.addAs(ctx, t, 0, r.big(1n, s0.x / 4n, true), r.big(1n, s0.y / 4n, true));
        else { const lp = await ctx.pools.lpOf(0, t); if (lp > 0n) await F.removeAs(ctx, t, 0, r.big(1n, lp, true)); }
      } catch (e) { if (!/BadAmount|OutOfBounds|TooDeep/.test(e.message)) throw e; }
      const s1 = await F.poolState(ctx, 0);
      if (kind === "swap") expect(kl(s1) >= kl(s0), `k / L^2 fell on a swap at #${i}`).to.equal(true);
      else {
        expect(s1.sX * s0.L >= s0.sX * s1.L, `X shares per unit fell on ${kind} #${i}`).to.equal(true);
        expect(s1.sU * s0.L >= s0.sU * s1.L, `fUSD shares per unit fell on ${kind} #${i}`).to.equal(true);
        // and the curve per unit falls by at most one base unit of rounding on each side
        expect((s0.x * s1.L) - (s1.x * s0.L) <= s0.L + s1.L, `curve X per unit #${i}`).to.equal(true);
      }
      s0 = s1;
    }
  });

  it("pools.lp_pro_rata_fairness", async () => {
    // Equal deposits get equal units (+/- 1); after swaps and interest every LP's withdrawal is its pro-rata share of
    // everything the pool owns (+/- 1 base unit), whoever leaves first.
    const ctx = await F.setup();
    await F.designPool(ctx);
    const [a, b, c] = [F.newHolder("a"), F.newHolder("b"), F.newHolder("c")];
    for (const h of [a, b, c]) { await F.deposit(ctx, h, 1, 10n * WAD); await F.deposit(ctx, h, 0, 30_001n * ctx.U); }
    await rpc("evm_setAutomine", [false]);
    for (const h of [a, b]) await ctx.acct.addAs(ctx.pools.target, h, 0, 10n * WAD, 30_001n * ctx.U, F.MODE.STRONG);
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const la = await ctx.pools.lpOf(0, a), lb = await ctx.pools.lpOf(0, b);
    expect(la - lb).to.be.within(-1n, 1n);
    const bor = F.newHolder("bor");
    await F.deposit(ctx, bor, 0, 1_000_000n * ctx.U); await F.deposit(ctx, bor, 1, 1_000n * WAD);
    await F.asL(ctx, "credit", "borrow", [0, bor, 800_000n * ctx.U]);
    await F.asL(ctx, "credit", "borrow", [1, bor, 500n * WAD]);
    await F.addAs(ctx, c, 0, 10n * WAD, 30_001n * ctx.U);
    for (let i = 0; i < 10; i++) { await F.swapAs(ctx, bor, 0, i % 2 === 0, i % 2 === 0 ? 2_000n * ctx.U : WAD / 2n); await wait(86400); }
    for (const h of [b, c, a]) {
      const s = await F.poolState(ctx, 0);
      const lp = await ctx.pools.lpOf(0, h);
      const sx = await F.sharesOf(ctx, 1, h), su = await F.sharesOf(ctx, 0, h);
      await F.removeAs(ctx, h, 0, lp);
      expect((await F.sharesOf(ctx, 1, h)) - sx).to.equal((s.sX * lp) / s.L);
      expect((await F.sharesOf(ctx, 0, h)) - su).to.equal((s.sU * lp) / s.L);
    }
  });

  it("pools.lp_reserves_are_ledger_shares_and_earn_interest", async () => {
    // The pool's reserves are supply shares at poolHolder(p) in the real ledger: they count in poolOwnedSupply,
    // they earn the suppliers' rate when borrowers pay interest, a fold moves that interest into the curve, and an
    // LP who leaves takes it (both from borrowers and from swap fees).
    const ctx = await F.setup();
    const lp = await F.designPool(ctx);
    const holder = await ctx.pools.poolHolder(0);
    const [, v0] = await ctx.ledger.supplyOf(0, holder);
    expect(await ctx.ledger.poolOwnedSupply(0)).to.equal(v0);
    const bor = F.newHolder("bor");
    await F.deposit(ctx, bor, 0, 200_000n * ctx.U);
    // borrow in place: debt and supply shares both rise, cash unchanged (D16): U = 174 / (290 + 174) = 37.5%,
    // r_b = 0.375 / 0.8 x 6% = 2.81%, r_s = r_b x U x 0.9 = 0.95% a year
    await F.asL(ctx, "credit", "borrow", [0, bor, 174_000n * ctx.U]);
    const [rs] = await ctx.ledger.rates(0);
    const sh0 = (await F.poolState(ctx, 0)).sU;
    await wait(365 * 86400);
    const [sh1, v1] = await ctx.ledger.supplyOf(0, holder);
    expect(sh1).to.equal(sh0); // the same shares...
    const growth = Number(v1) / Number(v0) - 1;
    // ...worth more by the supply rate (compounding at each accrual; here one accrual over the year, with the
    // rate falling as interest raises supply: close to r_s)
    expect(growth).to.be.closeTo(Number(rs) / 10_000, 0.002);
    expect(growth).to.be.above(0.009);
    const y0 = (await F.poolState(ctx, 0)).y;
    await (await ctx.pools.fold(0)).wait();
    const y1 = (await F.poolState(ctx, 0)).y;
    // fUSD surplus can only fold against an X surplus at the curve price; X earned nothing (no X borrowers), so
    // the surplus stays owned by the LPs unfolded and is paid out on removal
    expect(y1 >= y0).to.equal(true);
    const u0 = await F.valueOf(ctx, 0, lp);
    await F.removeAs(ctx, lp, 0, await ctx.pools.lpOf(0, lp));
    const got = (await F.valueOf(ctx, 0, lp)) - u0;
    expect(Number(got) / 1e6).to.be.above(90_000 * (1 + growth * 0.95));
  });
});
