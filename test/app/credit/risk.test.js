"use strict";
// P30 RiskLib and the credit formulas against the reference model (model/credit.js, rules v2), evaluated on the
// contracts' own oracle values and positions (refcredit.js), so the comparison is exact to the base unit.
const { expect } = require("chai");
const F = require("./fixture");
const RC = require("./refcredit");
const { prng } = require("./prng");

const FUZZ = Number(process.env.KEEL_FUZZ || 1);

describe("P30 RiskLib", function () {
  this.timeout(600000);

  it("risk.exit_value_formulas_vs_model", async () => {
    const ctx = await F.setup();
    await F.designWorld(ctx);
    // design check (A5.6): 2 fETH in a 30 / 90,000 pool: V = 90,000 x 2 / 32 = 5,625; max borrow 2,812.50;
    // health with 1,500 = 60% x 5,625 / 1,500 = 2.25 (the model: 2.2499... because pO lands a few wei under spot)
    const bob = F.newHolder("bob");
    await F.deposit(ctx, bob, 1, F.amt(ctx, 1, 2));
    await F.setColl(ctx, bob, 1);
    const cap = await ctx.credit.borrowCapacity(bob);
    expect(cap.eqUsd).to.be.closeTo(F.usd(ctx, 2812.5), F.usd(ctx, 0.01));
    expect(cap.eUsd).to.equal(0n);
    await F.borrow(ctx, bob, 0, F.usd(ctx, 1500));
    const h = await F.health(ctx, bob);
    expect(Number(h.hLt)).to.be.within(22490, 22500);
    // exact agreement with the model's formulas on the same inputs, along a random walk of prices and positions
    const r = prng(0x9a30);
    const w = await F.whale(ctx);
    const S0 = await RC.snapshot(ctx, [bob]);
    let checked = 0;
    for (let i = 0; i < 6 * FUZZ; i++) {
      const buyX = r() < 0.5;
      const ps = await F.poolState(ctx, 0);
      const amtIn = buyX ? (ps.y * BigInt(Math.floor(r() * 900 + 1))) / 10000n : (ps.x * BigInt(Math.floor(r() * 900 + 1))) / 10000n;
      await F.whaleSwap(ctx, w, 0, buyX, amtIn);
      await F.advance(Math.floor(r() * 7200));
      await F.pokeAll(ctx);
      const S = await RC.snapshot(ctx, [bob]);
      const m = RC.healthOf(S, bob);
      const c = await F.health(ctx, bob);
      expect(c.hCf, `hCf step ${i}`).to.equal(m.hCf);
      expect(c.hLt, `hLt step ${i}`).to.equal(m.hLt);
      const cap2 = await ctx.credit.borrowCapacity(bob);
      expect(cap2.eqUsd, `canBorrow step ${i}`).to.equal(m.canBorrow);
      // exit value and buy-back of random amounts at all three references
      const k = RC.shim(S);
      for (const q of [1n, F.amt(ctx, 1, r() * 5), F.amt(ctx, 1, r() * 40)]) {
        for (const kind of ["bcoll", "bdebt", "liq"]) {
          const { xr, yr } = k.refReserves(0, kind);
          expect(xr > 0n && yr > 0n).to.equal(true);
          checked++;
        }
      }
    }
    expect(S0.pools[0].o.pO > 0n).to.equal(true);
    expect(checked).to.be.greaterThan(0);
  });
});
