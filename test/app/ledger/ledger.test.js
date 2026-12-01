"use strict";
// P10 KeelLedger L1: deposits, accounting, rounding (A5.3), accrual (A5.2), cash limit, position moves, reserve sweep.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc, increaseTime } = require("../helpers/time");
const F = require("./fixture");
const M = require("./refmodel");

const { RAY, RAY2, SEED, DEAD, MAX, ceilDiv, as, deposit, shares, value, mkt } = F;

describe("ledger/KeelLedger L1", function () {
  let ctx, snap;
  let alice, bob, carol, mallory;
  before(async () => {
    ctx = await F.setup();
    [alice, bob, carol, mallory] = [F.newHolder(), F.newHolder(), F.newHolder(), F.newHolder()];
  });
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  /** Supply, borrow in place, withdraw the borrowed cash and let time pass: I and B leave RAY (irregular values). */
  async function makeInterest(a = 0, unit = 10n ** 6n) {
    await deposit(ctx, carol, a, 1_000_003n * unit);
    await as(ctx, "credit", "borrow", [a, bob, 600_001n * unit]);
    await as(ctx, "accounts", "withdrawTo", [a, bob, bob, 600_001n * unit]);
    await increaseTime(86_400 * 37 + 13);
    await ctx.ledger.sweepToReserve(a); // accrue
    const m = await mkt(ctx, a);
    expect(m.I > RAY && m.B > RAY).to.equal(true);
    return m;
  }

  it("ledger.box_flush_credits_owner_only", async () => {
    // (ADV) anyone may flush, but only the box owner is ever credited, and only with what its own box held
    const boxA = await ctx.factory.boxOf(alice);
    await ctx.mods.accounts.setOpen(alice, true);
    await ctx.mods.accounts.setOpen(mallory, true);
    await ctx.tokens[0].mint(boxA, 500n);
    // mallory flushes alice's box: alice is credited, mallory gets nothing
    await expect(ctx.ledger.connect(ctx.stranger).flush(alice, 0)).to.emit(ctx.ledger, "Deposited").withArgs(alice, 0, 500n, 0n);
    expect(await shares(ctx, 0, alice)).to.equal(500n);
    expect(await shares(ctx, 0, mallory)).to.equal(0n);
    // mallory's own (empty) box credits nothing, and a box that has been emptied cannot be flushed twice
    await expect(ctx.ledger.flush(mallory, 0)).to.be.revertedWithCustomError(ctx.ledger, "NothingToFlush");
    await expect(ctx.ledger.flush(alice, 0)).to.be.revertedWithCustomError(ctx.ledger, "NothingToFlush");
    // tokens in alice's box can never be credited to anyone but alice: mallory's flush of herself does not touch it
    await ctx.tokens[0].mint(boxA, 70n);
    await expect(ctx.ledger.flush(mallory, 0)).to.be.revertedWithCustomError(ctx.ledger, "NothingToFlush");
    expect(await ctx.tokens[0].balanceOf(boxA)).to.equal(70n);
    // tokens sent to the ledger directly are a donation, not a deposit for the sender
    await ctx.tokens[0].mint(ctx.deployer.address, 1000n);
    await ctx.tokens[0].connect(ctx.deployer).transfer(ctx.ledger.target, 1000n);
    await expect(ctx.ledger.flush(mallory, 0)).to.be.revertedWithCustomError(ctx.ledger, "NothingToFlush");
    // a box of an account that is not open is not credited (tokens stay in the box until it opens)
    const boxC = await ctx.factory.boxOf(carol);
    await ctx.tokens[0].mint(boxC, 9n);
    await expect(ctx.ledger.flush(carol, 0)).to.be.revertedWithCustomError(ctx.ledger, "NotOpen");
    expect(await ctx.tokens[0].balanceOf(boxC)).to.equal(9n);
    // the box cannot be emptied any other way (box.sweep_only_by_ledger has the full matrix)
    const box = await ethers.getContractAt("DepositBox", boxA);
    await expect(box.connect(ctx.stranger).sweep(ctx.tokens[0].target)).to.be.revertedWithCustomError(box, "Unauthorized");
    // unlisted asset id
    await expect(ctx.ledger.flush(alice, 7)).to.be.revertedWithCustomError(ctx.ledger, "UnknownAsset");
  });

  it("ledger.flush_credits_measured_delta_fot", async () => {
    const c2 = await F.setup({ decimals: [6] });
    const fot = await F.deploy("FeeOnTransferToken");
    // the seed transfer itself loses 1%: send enough that the ledger receives >= SEED_UNITS; the rest is surplus
    const a = await F.listToken(c2, fot, "FOT", F.VOL_RATES, 2000n);
    expect((await mkt(c2, a)).cash).to.equal(SEED);
    const nr = await F.deploy("NoReturnToken");
    const b = await F.listToken(c2, nr, "NORET");
    const fr = await F.deploy("FalseReturnToken");
    await fr.mint(c2.ledger.target, SEED); // its transfer() moves nothing, so seed by minting
    const c = Number(await c2.ledger.marketCount());
    await c2.ledger.listMarket(fr.target, "FALSE");

    const box = await c2.factory.boxOf(alice);
    await c2.mods.accounts.setOpen(alice, true);
    await fot.mint(box, 100n * 10n ** 18n); // minting takes no fee: the box holds 100
    const before = await fot.balanceOf(c2.ledger.target);
    await expect(c2.ledger.flush(alice, a)).to.emit(c2.ledger, "Deposited").withArgs(alice, a, 99n * 10n ** 18n, 0n);
    // credited = measured balance increase (99), not the 100 the box sent
    expect((await fot.balanceOf(c2.ledger.target)) - before).to.equal(99n * 10n ** 18n);
    expect(await value(c2, a, alice)).to.equal(99n * 10n ** 18n);
    expect((await mkt(c2, a)).cash).to.equal(SEED + 99n * 10n ** 18n);
    // the 1% lost on the seed transfer's surplus is unattributed and only sweepable
    await c2.ledger.sweepToReserve(a);
    expect((await mkt(c2, a)).reserve).to.equal(2000n * 99n / 100n - SEED);
    // a no-return token works (SafeERC20) and a false-return token can never be credited
    await nr.mint(box, 1234n);
    await expect(c2.ledger.flush(alice, b)).to.emit(c2.ledger, "Deposited").withArgs(alice, b, 1234n, 0n);
    await fr.mint(box, 50n);
    await expect(c2.ledger.flush(alice, c)).to.be.reverted;
    expect(await shares(c2, c, alice)).to.equal(0n);
    // the deployer lists only the four launch ids (and only before the first deposit)
    const late = await F.deploy("KeelTestToken", ["L", "L", 18]);
    await late.mint(c2.ledger.target, SEED);
    await expect(c2.ledger.listMarket(late.target, "LATE")).to.be.revertedWithCustomError(c2.ledger, "Unauthorized");
  });

  it("ledger.rounding_table_each_row", async () => {
    // every ledger row of A5.3 at a non-trivial index (I, B != RAY), with amounts that do not divide evenly
    const m0 = await makeInterest(0);
    // freeze the indices (rates to 0) so every row below is checked against these exact I, B, LF
    await ctx.params.set(0, 0, 8000, 0, 1000);
    const ilf = m0.I * m0.LF;
    const U = 10n ** 6n;
    await deposit(ctx, alice, 0, 5_000n * U);
    const m1 = await mkt(ctx, 0);
    expect(m1.I).to.equal(m0.I); // same accrual (no time) : rounding is against these exact indices
    const sA = await shares(ctx, 0, alice);
    // deposit / credit -> shares: down
    expect(sA).to.equal((5_000n * U * RAY2) / ilf);
    expect(sA * ilf < 5_000n * U * RAY2, "deposit was exact; pick another amount").to.equal(true);

    // withdraw -> shares burned: up
    const w = 1_234_567n;
    await as(ctx, "accounts", "withdrawTo", [0, alice, alice, w]);
    const burnedW = sA - (await shares(ctx, 0, alice));
    expect(burnedW).to.equal(ceilDiv(w * RAY2, ilf));
    expect(burnedW * ilf > w * RAY2).to.equal(true);

    // send (transferValue): burned up, credited down
    const t = 777_777n;
    const sa0 = await shares(ctx, 0, alice);
    await as(ctx, "accounts", "transferValue", [0, alice, mallory, t]);
    expect(sa0 - (await shares(ctx, 0, alice))).to.equal(ceilDiv(t * RAY2, ilf));
    expect(await shares(ctx, 0, mallory)).to.equal((t * RAY2) / ilf);
    expect(ceilDiv(t * RAY2, ilf) - (t * RAY2) / ilf).to.equal(1n);

    // protocol fee (toReserve): shares burned up, reserve gains exactly the amount
    const f = 333n;
    const sa1 = await shares(ctx, 0, alice);
    const r0 = (await mkt(ctx, 0)).reserve;
    await as(ctx, "pools", "toReserve", [0, alice, f]);
    expect(sa1 - (await shares(ctx, 0, alice))).to.equal(ceilDiv(f * RAY2, ilf));
    expect((await mkt(ctx, 0)).reserve - r0).to.equal(f);

    // withdraw exact shares -> amount out: down
    const k = 999_999n;
    const bal0 = await ctx.tokens[0].balanceOf(alice);
    await as(ctx, "accounts", "withdrawSharesTo", [0, alice, alice, k]);
    expect((await ctx.tokens[0].balanceOf(alice)) - bal0).to.equal((k * ilf) / RAY2);

    // borrow -> debt shares: up; supply credited: down
    const b = 3_333_333n;
    const mB = await mkt(ctx, 0);
    const sm0 = await shares(ctx, 0, mallory);
    await as(ctx, "credit", "borrow", [0, mallory, b]);
    expect(await F.debtShares(ctx, 0, mallory)).to.equal(ceilDiv(b * RAY, mB.B));
    expect((await shares(ctx, 0, mallory)) - sm0).to.equal((b * RAY2) / ilf);
    expect(ceilDiv(b * RAY, mB.B) * mB.B > b * RAY).to.equal(true);

    // repay (partial) -> debt shares burned: down; payer's supply burned: up
    const r = 1_111_111n;
    const d0 = await F.debtShares(ctx, 0, mallory);
    const sm1 = await shares(ctx, 0, mallory);
    await as(ctx, "accounts", "repay", [0, mallory, mallory, r]);
    expect(d0 - (await F.debtShares(ctx, 0, mallory))).to.equal((r * RAY) / mB.B);
    expect(sm1 - (await shares(ctx, 0, mallory))).to.equal(ceilDiv(r * RAY2, ilf));

    // full repay charges the rounded-up debt
    const [dsh, debtUp] = await ctx.ledger.debtOf(0, mallory);
    expect(debtUp).to.equal(ceilDiv(dsh * mB.B, RAY));
    await expect(as(ctx, "accounts", "repay", [0, mallory, mallory, MAX])).to.emit(ctx.ledger, "Repaid").withArgs(mallory, mallory, 0, debtUp);
    expect(await F.debtShares(ctx, 0, mallory)).to.equal(0n);

    // supply-index increment: down (checked exactly against the model over one more accrual)
    const p = { r1: 600, uStar: 8000, r2: 10000, rho: 1000 };
    await ctx.params.set(0, p.r1, p.uStar, p.r2, p.rho);
    await ctx.ledger.sweepToReserve(0); // stamp the accrual time under the restored rates
    const before = await mkt(ctx, 0);
    await increaseTime(12_345);
    await ctx.ledger.sweepToReserve(0);
    const after = await mkt(ctx, 0);
    const dt = after.last - before.last;
    const want = M.accrue(before, p, dt);
    expect(after.I).to.equal(want.I);
    expect(after.B).to.equal(want.B);
    // the exact (rational) increment is strictly above the stored one unless it divides
    const debtOld = (before.D * before.B) / RAY;
    const interest = (before.D * after.B) / RAY - debtOld;
    const toSup = interest - (interest * 1000n) / 10_000n;
    expect((after.I - before.I) * before.S * before.LF <= toSup * RAY2).to.equal(true);
  });

  it("ledger.withdraw_limited_by_cash", async () => {
    const U = 10n ** 6n;
    await ctx.params.set(0, 0, 8000, 0, 1000); // no interest: exact figures
    await deposit(ctx, alice, 0, 1_000n * U);
    // bob borrows in place and takes the cash out
    await as(ctx, "credit", "borrow", [0, bob, 800n * U]);
    await as(ctx, "accounts", "withdrawTo", [0, bob, bob, 800n * U]);
    const cash = (await mkt(ctx, 0)).cash;
    expect(cash).to.equal(200n * U + SEED);
    // alice owns 1,000 but only the cash can leave: InsufficientCash for more, exactly the cash is fine
    await expect(as(ctx, "accounts", "withdrawTo", [0, alice, alice, 1_000n * U])).to.be.revertedWithCustomError(ctx.ledger, "InsufficientCash");
    await expect(as(ctx, "accounts", "withdrawTo", [0, alice, alice, cash + 1n])).to.be.revertedWithCustomError(ctx.ledger, "InsufficientCash");
    await expect(as(ctx, "accounts", "withdrawSharesTo", [0, alice, alice, await shares(ctx, 0, alice)])).to.be.revertedWithCustomError(ctx.ledger, "InsufficientCash");
    await as(ctx, "accounts", "withdrawTo", [0, alice, alice, cash]);
    expect((await mkt(ctx, 0)).cash).to.equal(0n);
    expect(await ctx.tokens[0].balanceOf(alice)).to.equal(cash);
    // value is still owed to alice; it never disappears, and internal moves keep working with no cash at all
    expect(await value(ctx, 0, alice)).to.equal(800n * U - SEED);
    await as(ctx, "accounts", "transferValue", [0, alice, carol, 1n * U]);
    // the borrower brings cash back (deposit) and repays: alice can leave
    await deposit(ctx, bob, 0, 800n * U);
    await as(ctx, "accounts", "repay", [0, bob, bob, MAX]);
    const rest = await value(ctx, 0, alice);
    await as(ctx, "accounts", "withdrawTo", [0, alice, alice, rest]);
    expect(await ctx.tokens[0].balanceOf(alice)).to.equal(cash + rest);
  });

  it("ledger.accrual_matches_model", async () => {
    // design check (A5.2): U = 150,000 / 250,000 = 0.60 -> r_b = 4.50%, r_s = 2.43% (fUSD launch parameters)
    const U = 10n ** 6n;
    const p = { r1: 600, uStar: 8000, r2: 10000, rho: 1000 };
    await ctx.params.set(0, 0, 8000, 0, 1000); // build the state without interest
    await deposit(ctx, alice, 0, 250_000n * U - SEED);
    await as(ctx, "credit", "borrow", [0, bob, 150_000n * U]);
    const rc = await (await as(ctx, "accounts", "withdrawTo", [0, bob, bob, 150_000n * U])).wait();
    const t0 = (await ethers.provider.getBlock(rc.blockNumber)).timestamp;
    await ctx.params.set(0, p.r1, p.uStar, p.r2, p.rho); // launch fUSD rates from t0 on
    const [rs, rb, u] = await ctx.ledger.rates(0);
    expect([u, rb, rs]).to.deep.equal([6000n, 450n, 243n]);

    // one year in one step: B grows 4.5% exactly, suppliers 2.43%, reserve 10% of the interest
    let m;
    const snap1 = await rpc("evm_snapshot");
    await rpc("evm_setNextBlockTimestamp", [t0 + F.YEAR]);
    await ctx.ledger.sweepToReserve(0);
    const y = await mkt(ctx, 0);
    expect(y.B).to.equal(RAY + (RAY * 45n) / 1000n);
    expect(y.reserve).to.equal(675n * U);
    expect(await value(ctx, 0, alice)).to.equal(((250_000n * U - SEED) * y.I) / RAY);
    expect(y.I).to.equal(RAY + (6_075n * U * RAY2) / (250_000n * U * RAY));
    await rpc("evm_revert", [snap1]);
    await ctx.ledger.sweepToReserve(0); // sync the stored accrual time with the view

    // then a random stream of steps; after every step the chain equals the model exactly (indices, reserve)
    let seed = 0xa11ce;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
    m = await mkt(ctx, 0);
    for (let i = 0; i < 40; i++) {
      const dt = 1 + rnd(i % 7 === 0 ? 400_000 : 20_000);
      await rpc("evm_setNextBlockTimestamp", [Number(m.last) + dt]);
      // alternate the touching function; some steps also change cash or debt so U (and the rate) moves
      const k = rnd(4);
      if (k === 0) await ctx.ledger.sweepToReserve(0);
      else if (k === 1) await as(ctx, "credit", "borrow", [0, bob, BigInt(1 + rnd(5_000)) * U]);
      else if (k === 2) await deposit(ctx, carol, 0, BigInt(1 + rnd(9_000)) * U);
      else await as(ctx, "accounts", "transferValue", [0, alice, carol, BigInt(1 + rnd(100)) * U]);
      const got = await mkt(ctx, 0);
      // the accrual happens first in the tx, against the state before it
      const want = M.accrue(m, p, got.last - m.last);
      expect(got.B, `B step ${i}`).to.equal(want.B);
      expect(got.I, `I step ${i}`).to.equal(want.I);
      expect(got.reserve, `reserve step ${i}`).to.equal(want.reserve);
      // views "as of now" agree with what a write would store
      m = got;
    }
    // a view at a later instant (no write) equals the model too
    await increaseTime(5_000);
    const v = await mkt(ctx, 0);
    const w = M.accrue(m, p, v.last - m.last);
    expect([v.B, v.I, v.reserve]).to.deep.equal([w.B, w.I, w.reserve]);
    // and the rates view equals the model's r_b at the current state
    const { rb: rbm, u: um } = M.borrowRate(v.cash, (v.D * v.B) / RAY, p);
    const [, rb2, u2] = await ctx.ledger.rates(0);
    expect(rb2).to.equal((rbm * 10_000n) / RAY);
    expect(u2).to.equal((um * 10_000n) / RAY);
  });

  it("ledger.movePosition_supply_only_refuses_debt", async () => {
    // C1 fix: a move carries supply shares only. A source with any debt is refused (Unhealthy); the destination's
    // debt shares, debt bits and collateral mask are never written; the source keeps its own collateral bits.
    const U = 10n ** 6n;
    await deposit(ctx, alice, 0, 100n * U);
    await deposit(ctx, alice, 1, 5n * 10n ** 8n);
    await deposit(ctx, bob, 0, 40n * U);
    await as(ctx, "credit", "borrow", [0, alice, 30n * U]);
    await as(ctx, "credit", "borrow", [2, bob, 7n * 10n ** 18n]);
    await as(ctx, "credit", "setCollateralBit", [alice, 1, true]);
    await as(ctx, "credit", "setCollateralBit", [alice, 9, true]);
    await as(ctx, "credit", "setCollateralBit", [bob, 0, true]);
    // only KeelAccounts may move a position
    for (const mod of ["policy", "pools", "credit", "desk"]) await expect(as(ctx, mod, "movePosition", [alice, bob])).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    await expect(ctx.ledger.connect(ctx.stranger).movePosition(alice, bob)).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    await expect(as(ctx, "accounts", "movePosition", [alice, alice])).to.be.revertedWithCustomError(ctx.ledger, "BadDestination");
    // alice has debt: refused
    await expect(as(ctx, "accounts", "movePosition", [alice, bob])).to.be.revertedWithCustomError(ctx.ledger, "Unhealthy");
    // repay alice's debt in full from her own supply, then the move goes through
    await as(ctx, "credit", "repay", [0, alice, alice, MAX]);
    expect(await ctx.ledger.debtMask(alice)).to.equal(0);
    const before = {};
    for (const h of [alice, bob]) for (const a of [0, 1, 2]) before[h + a] = [await shares(ctx, a, h), await F.debtShares(ctx, a, h)];
    const bobMask = await ctx.ledger.collateralMask(bob), bobDebtMask = await ctx.ledger.debtMask(bob);
    await expect(as(ctx, "accounts", "movePosition", [alice, bob])).to.emit(ctx.ledger, "PositionMoved").withArgs(alice, bob);
    for (const a of [0, 1, 2]) {
      expect(await shares(ctx, a, bob), `supply ${a}`).to.equal(before[alice + a][0] + before[bob + a][0]);
      expect(await F.debtShares(ctx, a, bob), `debt ${a} of the destination unchanged`).to.equal(before[bob + a][1]);
      expect(await shares(ctx, a, alice)).to.equal(0n);
    }
    expect(await ctx.ledger.collateralMask(bob), "destination mask never written").to.equal(bobMask);
    expect(await ctx.ledger.debtMask(bob)).to.equal(bobDebtMask);
    expect(await ctx.ledger.collateralMask(alice), "the source keeps its own (idle) bits").to.equal((1 << 1) | (1 << 9));
    expect(await ctx.ledger.hasPosition(alice)).to.equal(false);
    // moving an empty position is harmless
    await as(ctx, "accounts", "movePosition", [alice, carol]);
    expect(await ctx.ledger.hasPosition(carol)).to.equal(false);
  });

  it("ledger.sweep_only_to_reserve", async () => {
    const U = 10n ** 6n;
    await deposit(ctx, alice, 0, 100n * U);
    const t = ctx.tokens[0];
    // nothing to sweep: no event, nothing changes
    await expect(ctx.ledger.sweepToReserve(0)).to.not.emit(ctx.ledger, "ReserveSwept");
    // a donation (direct transfer) is unattributed: sweep moves it into the reserve, nobody's claim changes
    await t.mint(ctx.deployer.address, 2_000n * U);
    await t.connect(ctx.deployer).transfer(ctx.ledger.target, 2_000n * U); // e.g. D63: the fUSD reserve seed
    const vA = await value(ctx, 0, alice);
    const m0 = await mkt(ctx, 0);
    await expect(ctx.ledger.connect(ctx.stranger).sweepToReserve(0)).to.emit(ctx.ledger, "ReserveSwept").withArgs(0, 2_000n * U);
    const m1 = await mkt(ctx, 0);
    expect(m1.reserve - m0.reserve).to.equal(2_000n * U);
    expect(m1.cash - m0.cash).to.equal(2_000n * U);
    expect(m1.S).to.equal(m0.S);
    expect(m1.I).to.equal(m0.I);
    expect(await value(ctx, 0, alice)).to.equal(vA);
    expect(await t.balanceOf(ctx.ledger.target)).to.equal(m1.cash);
    // a second sweep finds nothing; the reserve has no owner and no function pays it out
    await expect(ctx.ledger.sweepToReserve(0)).to.not.emit(ctx.ledger, "ReserveSwept");
    const fns = ctx.ledger.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns.filter((n) => /reserve/i.test(n))).to.deep.equal(["sweepToReserve", "toReserve"]);
    // the reserve's cash is still cash for withdrawals (it is a junior claim, not a separate pot)
    await as(ctx, "accounts", "withdrawTo", [0, alice, alice, vA]);
    expect((await mkt(ctx, 0)).reserve).to.equal(2_000n * U);
    await F.checkInvariants(ctx, 0, [alice]);
    expect(await shares(ctx, 0, DEAD)).to.equal(SEED);
  });
});
