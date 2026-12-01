"use strict";
// KeelPolicy acceptance tests (ARCHITECTURE 6.2-6.4, 9, 13; D9-D12, D21, D26-D30, D61, D66).
// KeelAccounts is the P12AccountsDriver mock: each test states which authority a call stands for.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { H, D, Dest, Auth, Kind, State, addr, deployPolicy, plainLimits } = require("./fixture");
const { makeRng, SEED } = require("../lib/prng");

const coder = ethers.AbiCoder.defaultAbiCoder();
const BIG = 10n ** 30n; // plenty of shares

async function withFunds(ctx, account, asset = 0) {
  await (await ctx.at(ctx.ledger, "mint", asset, account, BIG)).wait();
}

describe("policy: KeelPolicy", function () {
  let ctx, P, U, V; // V = the victim account
  beforeEach(async () => {
    ctx = await deployPolicy();
    P = ctx.policy;
    U = ctx.U;
    V = addr("victim");
    await withFunds(ctx, V, 0);
    await withFunds(ctx, V, 1);
  });

  // ---------------------------------------------------------------- limits and buckets

  it("policy.e_new_100_day_500_month", async () => {
    const to = addr("stranger");
    const t0 = (Math.floor(ctx.t / H) + 1) * H - 1; // hh:59:59, one second before an hour boundary
    ctx.t = t0;
    // split 100 across the hour boundary: 60 at hh:59:59, 40 at hh+1:00:00
    await ctx.acc("recordOutflow", V, to, 60n * U, Dest.NEW, Auth.E, false);
    ctx.t = t0 + 1;
    await ctx.acc("recordOutflow", V, to, 40n * U, Dest.NEW, Auth.E, false);
    // one base unit more, at any time within the next 24 h (closed window [t0, t0 + 24 h]), is refused
    for (const dt of [2, H, 12 * H, 24 * H - 1]) {
      ctx.t = t0 + dt;
      await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.NEW, Auth.E, false), `+${dt}s`).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    }
    // at t0 + 24 h exactly; E with allowHold = true is never held: still refused
    expect(ctx.t).to.equal(t0 + 24 * H);
    await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.NEW, Auth.E, true)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    // the 60 (hour h) expires at hour h+25, the 40 (hour h+1) at h+26
    expect(ctx.t).to.equal(t0 + 1 + 24 * H); // = start of hour h+25
    await ctx.acc("recordOutflow", V, to, 60n * U, Dest.NEW, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);

    // 30 days: 500 = 5 x 100. Fresh account, 100 every 25 h (the day limit allows it), the 6th is refused by the month.
    const W = addr("w");
    const s0 = ctx.t + 10 * D - ((ctx.t + 10 * D) % D) + 600; // 00:10 of some day d0
    for (let i = 0; i < 5; i++) {
      ctx.t = s0 + i * 25 * H;
      await ctx.acc("recordOutflow", W, to, 100n * U, Dest.NEW, Auth.E, false);
    }
    ctx.t = s0 + 5 * 25 * H;
    await expect(ctx.accTx("recordOutflow", W, to, 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    const al = await P.allowancesOf(W);
    expect(al.eNewMonth).to.equal(0n);
    // still refused on the last second of day d0 + 30 (window = 31 daily buckets), accepted from day d0 + 31
    const d0 = Math.floor(s0 / D);
    ctx.t = (d0 + 31) * D - 1;
    await expect(ctx.accTx("recordOutflow", W, to, 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    ctx.t = (d0 + 31) * D;
    await ctx.acc("recordOutflow", W, to, 100n * U, Dest.NEW, Auth.E, false);
  });

  it("policy.e_payee_500_day_2500_month", async () => {
    const p1 = addr("p1"), p2 = addr("p2");
    await ctx.activePayee(V, p1);
    await ctx.activePayee(V, p2);
    const t0 = ctx.t;
    // all payees together: 300 + 200 = 500
    await ctx.acc("recordOutflow", V, p1, 300n * U, Dest.SAVED_PAYEE, Auth.E, false);
    await ctx.acc("recordOutflow", V, p2, 200n * U, Dest.SAVED_PAYEE, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(2);
    ctx.t = t0 + 24 * H;
    await expect(ctx.accTx("recordOutflow", V, p2, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(2);
    // the payee bucket is separate from eNew
    await ctx.acc("recordOutflow", V, addr("s"), 100n * U, Dest.NEW, Auth.E, false);
    // month: 500 every 25 h, 6th refused
    for (let i = 1; i < 5; i++) {
      ctx.t = t0 + i * 25 * H + 10;
      await ctx.acc("recordOutflow", V, i % 2 ? p1 : p2, 500n * U, Dest.SAVED_PAYEE, Auth.E, false);
    }
    ctx.t = t0 + 5 * 25 * H + 10;
    expect((await P.allowancesOf(V)).ePayeeMonth).to.equal(0n);
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(2);
  });

  it("policy.q_stranger_1000_then_hold", async () => {
    const to = addr("new");
    // EQ instant up to 1,000 a day (not held)
    let r = await ctx.send(V, to, 0, 600n * U, 600n * U, Dest.NEW, Auth.EQ);
    expect(r.heldId).to.equal(0n);
    r = await ctx.send(V, to, 0, 400n * U, 400n * U, Dest.NEW, Auth.EQ);
    expect(r.heldId).to.equal(0n);
    expect((await P.allowancesOf(V)).qStrangerDay).to.equal(0n);
    // above it: the WHOLE send is held (D9), escrowed, counted in total at queue time
    r = await ctx.send(V, to, 0, 5n * U, 5n * U, Dest.NEW, Auth.EQ);
    expect(r.heldId).to.equal(1n);
    const it = await P.heldItem(1);
    expect(it.kind).to.equal(Kind.SEND);
    expect(it.state).to.equal(State.PENDING);
    expect(Number(it.readyAt) - Number(it.queuedAt)).to.equal(24 * H);
    expect(Number(it.expiresAt) - Number(it.readyAt)).to.equal(7 * D);
    const [, sh] = await P.escrowOf(1);
    expect(sh).to.equal(5n * U);
    expect((await ctx.ledger.sharesOf(0, P.target))).to.equal(5n * U);
    expect((await P.allowancesOf(V)).totalDay).to.equal((25_000n - 1_005n) * U);
    // without allowHold (an instant-only path) the same value is refused
    await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.NEW, Auth.EQ, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(6);

    // D12: EQ swap anchor loss uses the same allowance
    const W = addr("w");
    await withFunds(ctx, W);
    await ctx.acc("recordSwap", W, 0n, 300n * U, Auth.EQ);
    r = await ctx.send(W, to, 0, 701n * U, 701n * U, Dest.NEW, Auth.EQ);
    expect(r.heldId).to.not.equal(0n);
    r = await ctx.send(W, to, 0, 700n * U, 700n * U, Dest.NEW, Auth.EQ);
    expect(r.heldId).to.equal(0n);
    await expect(ctx.accTx("recordSwap", W, 0n, 1n, Auth.EQ)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(6);
  });

  it("policy.total_25000_counts_held_at_queue", async () => {
    const to = addr("new");
    await ctx.send(V, to, 0, 1_000n * U, 1_000n * U, Dest.NEW, Auth.EQ); // instant
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await ctx.send(V, to, 0, 4_000n * U, 4_000n * U, Dest.NEW, Auth.EQ)).heldId);
    expect(ids.every((x) => x > 0n)).to.equal(true);
    expect((await P.allowancesOf(V)).totalDay).to.equal(0n);
    // even a held send must fit the total when queued
    await expect(ctx.send(V, to, 0, 1n, 1n, Dest.NEW, Auth.EQ)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(8);
    // and every other outflow
    await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(8);
    // cancelling a held item returns the escrow but NOT the total charge (no "uncharge": cancel-and-requeue cannot
    // exceed the window)
    await ctx.acc("cancel", ids[0], Auth.EQ);
    expect((await P.allowancesOf(V)).totalDay).to.equal(0n);
    await expect(ctx.send(V, to, 0, 1n, 1n, Dest.NEW, Auth.EQ)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(8);
    // executing a matured item charges nothing again
    const it1 = await P.heldItem(ids[1]);
    ctx.t = Number(it1.readyAt) + H; // queue hour + 25 h: the queue-time charges have expired
    const content = coder.encode(["address", "uint8", "uint256", "uint8"], [to, 0, 4_000n * U, Dest.NEW]);
    await ctx.execute(ids[1], content);
    expect(await ctx.ledger.sharesOf(0, to)).to.equal(5_000n * U);
    expect((await P.allowancesOf(V)).totalDay).to.equal(25_000n * U);
  });

  it("policy.payee_usable_only_after_24h", async () => {
    const p = addr("payee");
    const r = await ctx.acc("queuePayee", V, p, ethers.id("label"));
    const h = ctx.held(r);
    const queuedAt = h.readyAt - 24 * H;
    expect(h.kind).to.equal(Kind.SAVE_PAYEE);
    const info = await P.payeeOf(V, p);
    expect(Number(info.activeAt)).to.equal(queuedAt + 24 * H);
    expect(Number(info.rampEndsAt)).to.equal(queuedAt + 24 * H + 7 * D);
    expect(info.sealedLabelRef).to.equal(ethers.id("label"));
    await expect(ctx.accTx("queuePayee", V, p, ethers.ZeroHash)).to.be.revertedWithCustomError(P, "PayeeExists");
    for (const dt of [2, H, 24 * H - 3]) {
      ctx.t = Math.max(ctx.t, queuedAt + dt);
      for (const by of [Auth.E, Auth.EQ]) {
        await expect(ctx.accTx("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, by, false), `dt ${dt} by ${by}`).to.be.revertedWithCustomError(P, "NotSavedPayee");
      }
    }
    ctx.t = queuedAt + 24 * H - 1; // the last second before activation
    await expect(ctx.accTx("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, Auth.EQ, true)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    expect(await P.isActivePayee(V, p)).to.equal(false);
    expect(ctx.t).to.equal(queuedAt + 24 * H);
    await ctx.acc("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, Auth.E, false);
    expect(await P.isActivePayee(V, p)).to.equal(true);
    await ctx.acc("recordOutflow", V, p, 1n, Dest.SAVED_PAYEE, Auth.EQ, false);
    // cancelling the activation item (any time) removes the payee
    const q = addr("q");
    const h2 = ctx.held(await ctx.acc("queuePayee", V, q, ethers.ZeroHash));
    await ctx.mineAt(h2.readyAt + 5);
    expect(await P.isActivePayee(V, q)).to.equal(true);
    await ctx.acc("cancel", h2.heldId, Auth.EQ);
    expect(await P.isActivePayee(V, q)).to.equal(false);
    await expect(ctx.accTx("recordOutflow", V, q, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    // re-saving restarts the 24 h
    const h3 = ctx.held(await ctx.acc("queuePayee", V, q, ethers.ZeroHash));
    await expect(ctx.accTx("recordOutflow", V, q, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    ctx.t = h3.readyAt;
    await ctx.acc("recordOutflow", V, q, 1n, Dest.SAVED_PAYEE, Auth.EQ, false);
    // payee checks: zero and self refused
    await expect(ctx.accTx("queuePayee", V, V, ethers.ZeroHash)).to.be.revertedWithCustomError(P, "BadDestination");
    await expect(ctx.accTx("queuePayee", V, ethers.ZeroAddress, ethers.ZeroHash)).to.be.revertedWithCustomError(P, "BadDestination");
  });

  it("policy.payee_ramp_2000_for_7d", async () => {
    const p1 = addr("p1"), p2 = addr("p2");
    const a1 = await ctx.activePayee(V, p1);
    await ctx.activePayee(V, p2);
    const t1 = ctx.t;
    await ctx.acc("recordOutflow", V, p1, 1_500n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    await ctx.acc("recordOutflow", V, p1, 500n * U, Dest.SAVED_PAYEE, Auth.EQ, true);
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.EQ, true)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(7);
    // per payee: p2 has its own 2,000
    await ctx.acc("recordOutflow", V, p2, 2_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    await expect(ctx.accTx("recordOutflow", V, p2, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(7);
    expect(await P.rampLeftOf(V, p2)).to.equal(0n);
    // rolling day inside the ramp
    ctx.t = t1 + 24 * H;
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(7);
    ctx.t = t1 + 25 * H + 5;
    await ctx.acc("recordOutflow", V, p1, 2_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    // the last second of the ramp still counts; from rampEndsAt only the daily total applies
    const rampEnd = a1.activeAt + 7 * D;
    ctx.t = rampEnd - 2;
    await ctx.acc("recordOutflow", V, p1, 2_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(7);
    expect(ctx.t).to.equal(rampEnd);
    await ctx.acc("recordOutflow", V, p1, 10_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    await ctx.acc("recordOutflow", V, p1, 10_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    // total: 25,000 rolling day (2,000 at rampEnd-2 + 20,000 + 3,000 = 25,000)
    await ctx.acc("recordOutflow", V, p1, 3_000n * U, Dest.SAVED_PAYEE, Auth.EQ, false);
    await expect(ctx.accTx("recordOutflow", V, p1, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(8);
    // E sends to a payee in the ramp are bounded by ePayee (D61), not the ramp
    const p3 = addr("p3");
    await ctx.activePayee(V, p3);
    const W = addr("w");
    const a4 = await ctx.activePayee(W, p3);
    ctx.t = a4.activeAt;
    await ctx.acc("recordOutflow", W, p3, 500n * U, Dest.SAVED_PAYEE, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", W, p3, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(2);
    expect(await P.rampLeftOf(W, p3)).to.equal(2_000n * U);
  });

  it("policy.saved_payee_assertion_checked", async () => {
    const stranger = addr("s"), pending = addr("pending"), removed = addr("removed");
    await ctx.acc("queuePayee", V, pending, ethers.ZeroHash);
    const a = await ctx.activePayee(V, removed);
    await ctx.acc("removePayee", V, removed);
    expect((await P.heldItem(a.heldId)).state).to.equal(State.CANCELLED); // its matured, unexecuted activation item
    ctx.t += 2 * D; // "pending" is now active (activation is by time); "removed" stays removed
    for (const to of [stranger, removed]) {
      for (const by of [Auth.E, Auth.EQ]) {
        for (const hold of [false, true]) {
          await expect(ctx.accTx("recordOutflow", V, to, 1n, Dest.SAVED_PAYEE, by, hold)).to.be.revertedWithCustomError(P, "NotSavedPayee");
        }
      }
    }
    // a payee of another account is not a payee of this one
    const W = addr("w");
    await expect(ctx.accTx("recordOutflow", W, pending, 1n, Dest.SAVED_PAYEE, Auth.E, false)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    // removing a pending payee cancels its activation item
    const late = addr("late");
    const h = ctx.held(await ctx.acc("queuePayee", V, late, ethers.ZeroHash));
    await ctx.acc("removePayee", V, late);
    expect((await P.heldItem(h.heldId)).state).to.equal(State.CANCELLED);
    ctx.t = h.readyAt + 1;
    await expect(ctx.accTx("recordOutflow", V, late, 1n, Dest.SAVED_PAYEE, Auth.EQ, false)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    await expect(ctx.accTx("removePayee", V, late)).to.be.revertedWithCustomError(P, "NotSavedPayee");
    // destination zero / self refused for every class
    await expect(ctx.accTx("recordOutflow", V, V, 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "BadDestination");
    await expect(ctx.accTx("recordOutflow", V, ethers.ZeroAddress, 1n, Dest.NEW, Auth.EQ, true)).to.be.revertedWithCustomError(P, "BadDestination");
    // authorities other than E / EQ cannot record an outflow
    for (const by of [Auth.NONE, Auth.QR, Auth.G, Auth.W, Auth.A, Auth.R, Auth.ANY, Auth.AGENT]) {
      await expect(ctx.accTx("recordOutflow", V, stranger, 1n, Dest.NEW, by, false)).to.be.revertedWithCustomError(P, "Unauthorized");
    }
  });

  it("policy.lower_instant_raise_48h", async () => {
    const def = ctx.limits(100, 500, 500, 250, 25_000);
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(def);
    // lower: applied now, no item
    const low = ctx.limits(10, 50, 50, 25, 2_500);
    expect((await ctx.accStatic("setLimits", V, low, false))[0]).to.equal(0n);
    const r = await ctx.acc("setLimits", V, low, false);
    expect(ctx.held(r)).to.equal(null);
    expect(ctx.events(r, "LimitsChanged").length).to.equal(1);
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(low);
    await ctx.acc("recordOutflow", V, addr("s"), 10n * U, Dest.NEW, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", V, addr("s"), 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    // a raise without the raise flag (wallet key) is refused, even one field by one unit
    const up1 = { ...low, ePayeePerDayUsd: low.ePayeePerDayUsd + 1n };
    await expect(ctx.accTx("setLimits", V, up1, false)).to.be.revertedWithCustomError(P, "BadLimits");
    // a raise is held 48 h
    const r2 = await ctx.acc("setLimits", V, def, true);
    const h = ctx.held(r2);
    expect(h.kind).to.equal(Kind.RAISE_LIMITS);
    expect(h.expiresAt).to.equal(0);
    expect(h.readyAt - (ctx.t - 1)).to.equal(48 * H);
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(low);
    ctx.t = h.readyAt - 1;
    await expect(ctx.accTx("consume", h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    ctx.t = h.readyAt;
    await ctx.acc("consume", h.heldId, h.content);
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(def);
    // the 10 charged 48 h ago has left the 25-hour window: the full raised day limit is available
    expect((await P.allowancesOf(V)).eNewDay).to.equal(100n * U);
    // raise flag set but nothing increases: applied now
    expect((await ctx.accStatic("setLimits", V, low, true))[0]).to.equal(0n);
  });

  it("policy.raise_above_hard_max_refused", async () => {
    const max = ctx.limits(500, 2_500, 5_000, 1_000_000, 250_000); // borrow limit maximum 1,000,000 (P13 A3b)
    const r = await ctx.acc("setLimits", V, max, true); // exactly at the maxima: accepted (queued)
    expect(ctx.held(r).kind).to.equal(Kind.RAISE_LIMITS);
    for (const k of Object.keys(max)) {
      const over = { ...max, [k]: max[k] + 1n };
      await expect(ctx.accTx("setLimits", V, over, true), k).to.be.revertedWithCustomError(P, "BadLimits");
      // also refused as a "lowering" of the other fields (no path stores a value above the maximum)
      const lowOver = { ...ctx.limits(0, 0, 0, 0, 0), [k]: max[k] + 1n };
      await expect(ctx.accTx("setLimits", V, lowOver, false), k + " low").to.be.revertedWithCustomError(P, "BadLimits");
    }
    await expect(ctx.accTx("setLimits", V, { ...max, dailyTotalUsd: 2n ** 127n }, true)).to.be.revertedWithCustomError(P, "BadLimits");
  });

  it("policy.e_cancel_quota_3_per_30d", async () => {
    const t0 = ctx.t;
    for (let i = 0; i < 3; i++) {
      ctx.t = t0 + i * D;
      await ctx.acc("useECancel", V);
    }
    for (const dt of [3 * D, 29 * D, 30 * D]) {
      ctx.t = t0 + dt;
      await expect(ctx.accTx("useECancel", V), `+${dt / D}d`).to.be.revertedWithCustomError(P, "CancelQuotaUsed");
    }
    // the first cancel leaves the closed 30-day window one second after 30 days
    ctx.t = t0 + 30 * D + 1;
    await ctx.acc("useECancel", V);
    await expect(ctx.accTx("useECancel", V)).to.be.revertedWithCustomError(P, "CancelQuotaUsed");
    // per account
    await ctx.acc("useECancel", addr("other"));
    // the quota gates E cancels through the driver: a 4th E cancel inside 30 days fails and the item stays pending
    const W = addr("w");
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(ctx.held(await ctx.acc("queuePayee", W, addr("p" + i), ethers.ZeroHash)).heldId);
    for (let i = 0; i < 3; i++) await ctx.at(ctx.driver, "cancelE", W, ids[i]);
    await expect(ctx.at(ctx.driver, "cancelE", W, ids[3])).to.be.revertedWithCustomError(P, "CancelQuotaUsed");
    expect((await P.heldItem(ids[3])).state).to.equal(State.PENDING);
  });

  // ---------------------------------------------------------------- held queue

  async function heldSend(account, to, amount, asset = 0) {
    // exhaust the instant allowance first so the send is held
    const left = (await P.allowancesOf(account)).qStrangerDay;
    if (left > 0n) await ctx.send(account, addr("burn"), 0, left, left, Dest.NEW, Auth.EQ);
    const { heldId, receipt } = await ctx.send(account, to, asset, amount, amount, Dest.NEW, Auth.EQ);
    expect(heldId).to.not.equal(0n);
    return { heldId, ...ctx.held(receipt) };
  }

  it("policy.held_content_hash_enforced", async () => {
    const to = addr("to");
    const h = await heldSend(V, to, 2_000n * U);
    ctx.t = h.readyAt;
    const [dTo, dAsset, dAmount, dDest] = coder.decode(["address", "uint8", "uint256", "uint8"], h.content);
    const tampered = [
      coder.encode(["address", "uint8", "uint256", "uint8"], [addr("thief"), dAsset, dAmount, dDest]),
      coder.encode(["address", "uint8", "uint256", "uint8"], [dTo, 1, dAmount, dDest]),
      coder.encode(["address", "uint8", "uint256", "uint8"], [dTo, dAsset, dAmount + 1n, dDest]),
      coder.encode(["address", "uint8", "uint256", "uint8"], [dTo, dAsset, dAmount, Dest.SAVED_PAYEE]),
      h.content + "00",
      h.content.slice(0, -2),
      "0x",
    ];
    // and every single-bit flip of the last word
    const bytes = ethers.getBytes(h.content);
    for (let bit = 0; bit < 8; bit++) {
      const b = Uint8Array.from(bytes);
      b[b.length - 1] ^= 1 << bit;
      tampered.push(ethers.hexlify(b));
    }
    for (const c of tampered) {
      await expect(ctx.accTx("consume", h.heldId, c)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    }
    await ctx.execute(h.heldId, h.content);
    expect(await ctx.ledger.sharesOf(0, to)).to.equal(2_000n * U);
    // settings items too
    const r = ctx.held(await ctx.acc("setLimits", V, ctx.limits(500, 500, 500, 250, 25_000), true));
    ctx.t = r.readyAt;
    const bad = coder.encode(["uint128", "uint128", "uint128", "uint128", "uint128"], [500n * U, 2_500n * U, 5_000n * U, 1_000n * U, 250_000n * U]);
    await expect(ctx.accTx("consume", r.heldId, bad)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await ctx.acc("consume", r.heldId, r.content);
    expect((await P.limitsOf(V)).eNewPerDayUsd).to.equal(500n * U);
  });

  it("policy.held_not_before_ready", async () => {
    const to = addr("to");
    const h = await heldSend(V, to, 2_000n * U);
    const content = h.content;
    for (const t of [h.readyAt - 24 * H + 1, h.readyAt - H, h.readyAt - 1]) {
      ctx.t = Math.max(ctx.t, t);
      await expect(ctx.execute(h.heldId, content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    }
    ctx.t = h.readyAt;
    await ctx.execute(h.heldId, content);
    // a caller cannot shorten a hold: every kind gets at least its constant
    const mins = { [Kind.SEND]: 24 * H, [Kind.WITHDRAW]: 24 * H, [Kind.SET_GUARDIANS]: 72 * H, [Kind.ADOPT_KEY_OLD]: 72 * H, [Kind.RECOVERY_LOST_KEY]: 72 * H };
    for (const [k, min] of Object.entries(mins)) {
      const r = ctx.held(await ctx.acc("queue", V, Number(k), "0x1234", 0));
      expect(r.readyAt - (ctx.t - 1), "kind " + k).to.equal(min);
    }
    const g = ctx.policy.connect(ctx.guardians);
    for (const [k, min] of [[Kind.RECOVERY_GUARDIANS, 7 * D], [Kind.RECOVERY_LOST_KEY, 72 * H], [Kind.ADOPT_KEY_GUARDIANS, 7 * D]]) {
      const rc = await (await ctx.at(g, "queue", V, k, "0x", 1)).wait();
      const e = ctx.held(rc);
      expect(e.readyAt - (ctx.t - 1), "G kind " + k).to.equal(min);
    }
    // a longer delay is kept
    const r = ctx.held(await ctx.acc("queue", V, Kind.RECOVERY_LOST_KEY, "0x", 14 * D));
    expect(r.readyAt - (ctx.t - 1)).to.equal(14 * D);
    ctx.t = r.readyAt - 1;
    await expect(ctx.accTx("consume", r.heldId, "0x")).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    ctx.t = r.readyAt;
    await ctx.acc("consume", r.heldId, "0x");
  });

  it("policy.held_no_double_execute", async () => {
    const to = addr("to");
    const h = await heldSend(V, to, 2_000n * U);
    ctx.t = h.readyAt + 10;
    await ctx.execute(h.heldId, h.content);
    await expect(ctx.execute(h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await expect(ctx.accTx("consume", h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await expect(ctx.accTx("cancel", h.heldId, Auth.EQ)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await expect(ctx.at(P, "expire", h.heldId)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    expect(await ctx.ledger.sharesOf(0, to)).to.equal(2_000n * U);
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    // cancelled items cannot be executed (or cancelled twice)
    const h2 = await heldSend(V, to, 2_000n * U);
    await ctx.acc("cancel", h2.heldId, Auth.QR);
    ctx.t = h2.readyAt;
    await expect(ctx.execute(h2.heldId, h2.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await expect(ctx.accTx("cancel", h2.heldId, Auth.EQ)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    // unknown ids
    await expect(ctx.accTx("consume", 999, "0x")).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    // escrow can be set once, in the queue block only, for a pending outflow only
    await expect(ctx.accTx("setEscrow", h.heldId, 0, 1n)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    const q = ctx.held(await ctx.acc("queue", V, Kind.SEND, "0x", 0));
    await expect(ctx.accTx("setEscrow", q.heldId, 0, 1n)).to.be.revertedWithCustomError(P, "HeldNotExecutable"); // next block
    const g = ctx.held(await ctx.acc("queue", V, Kind.SET_GUARDIANS, "0x", 0));
    await expect(ctx.accTx("setEscrow", g.heldId, 0, 1n)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    // an outflow without escrow is never executable
    ctx.t = q.readyAt;
    await expect(ctx.accTx("consume", q.heldId, "0x")).to.be.revertedWithCustomError(P, "HeldNotExecutable");
  });

  it("policy.outflow_expires_7d_escrow_returned", async () => {
    const to = addr("to");
    const before = await ctx.ledger.sharesOf(0, V);
    const h = await heldSend(V, to, 3_000n * U);
    const afterQueue = await ctx.ledger.sharesOf(0, V);
    expect(before - afterQueue).to.be.gte(3_000n * U);
    expect(h.expiresAt).to.equal(h.readyAt + 7 * D);
    // still executable on its last second? Expire is refused until then.
    ctx.t = h.expiresAt;
    await expect(ctx.at(P, "expire", h.heldId)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    ctx.t = h.expiresAt + 1;
    await expect(ctx.execute(h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    // anyone returns the escrow
    const rc = await (await ctx.at(P.connect(ctx.stranger), "expire", h.heldId)).wait();
    const ev = ctx.events(rc, "HeldCancelled")[0];
    expect(ev.args.by).to.equal(Auth.ANY);
    expect((await P.heldItem(h.heldId)).state).to.equal(State.CANCELLED);
    expect(await ctx.ledger.sharesOf(0, V)).to.equal(afterQueue + 3_000n * U);
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    expect(await P.escrowTotal(0)).to.equal(0n);
    expect([...(await P.pendingOutflowsOf(V))]).to.deep.equal([]);
    // an item executed on its last second is fine
    const h2 = await heldSend(V, to, 1_000n * U);
    ctx.t = h2.expiresAt;
    await ctx.execute(h2.heldId, h2.content);
    // ANY may cancel only expired outflows
    const h3 = await heldSend(V, to, 1_000n * U);
    await expect(ctx.accTx("cancel", h3.heldId, Auth.ANY)).to.be.revertedWithCustomError(P, "CannotCancel");
    ctx.t = h3.expiresAt + 1;
    await ctx.acc("cancel", h3.heldId, Auth.ANY);
    // settings items never expire
    const s = ctx.held(await ctx.acc("setLimits", V, ctx.limits(200, 500, 500, 250, 25_000), true));
    expect(s.expiresAt).to.equal(0);
    ctx.t = s.readyAt + 365 * D;
    await expect(ctx.at(P, "expire", s.heldId)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await ctx.acc("consume", s.heldId, s.content);
  });

  it("policy.cancel_returns_escrow", async () => {
    const to = addr("to");
    await ctx.at(ctx.ledger, "setRate", 0, 1_100_000_000_000_000_000n); // shares worth 1.1 (interest)
    const before = await ctx.ledger.sharesOf(0, V);
    const h = await heldSend(V, to, 2_200n * U);
    const [, shares] = await P.escrowOf(h.heldId);
    expect(shares).to.equal(2_000n * U);
    const mid = await ctx.ledger.sharesOf(0, V);
    const rc = await ctx.acc("cancel", h.heldId, Auth.EQ);
    const ev = ctx.events(rc, "HeldCancelled")[0];
    expect(ev.args.by).to.equal(Auth.EQ);
    expect(ev.args.account).to.equal(V);
    expect(await ctx.ledger.sharesOf(0, V)).to.equal(mid + shares);
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    expect(await ctx.ledger.sharesOf(0, to)).to.equal(0n);
    expect(before - (await ctx.ledger.sharesOf(0, V))).to.be.gt(0n); // only the instant burn left
    // a guardian cancel (D66) returns it too
    const h2 = await heldSend(V, to, 1_100n * U);
    const g = P.connect(ctx.guardians);
    await (await ctx.at(g, "cancel", h2.heldId, Auth.G)).wait();
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    // and an E cancel (after the quota)
    const h3 = await heldSend(V, to, 1_100n * U);
    await ctx.at(ctx.driver, "cancelE", V, h3.heldId);
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    expect((await P.heldItem(h3.heldId)).state).to.equal(State.CANCELLED);
  });

  it("policy.cancel_table_by_kind", async () => {
    // A6.2 rows 10-11, 18, 20, 22-25, 27 and D66: who may cancel which kind (KeelAccounts / Guardians check first;
    // the policy re-checks)
    const g = P.connect(ctx.guardians);
    const q = async (k) => {
      if (k === Kind.RECOVERY_GUARDIANS || k === Kind.ADOPT_KEY_GUARDIANS) return ctx.held(await (await ctx.at(g, "queue", V, k, "0x", 0)).wait()).heldId;
      return ctx.held(await ctx.acc("queue", V, k, "0x", 0)).heldId;
    };
    const kinds = [Kind.SEND, Kind.SET_GUARDIANS, Kind.RECOVERY_GUARDIANS, Kind.RECOVERY_LOST_KEY, Kind.ADOPT_KEY_OLD, Kind.ADOPT_KEY_GUARDIANS];
    const eOk = { [Kind.SEND]: true, [Kind.SET_GUARDIANS]: true };
    for (const k of kinds) {
      const id = await q(k);
      for (const by of [Auth.NONE, Auth.W, Auth.A, Auth.R, Auth.AGENT]) await expect(ctx.accTx("cancel", id, by)).to.be.revertedWithCustomError(P, "CannotCancel");
      await expect(ctx.accTx("cancel", id, Auth.G)).to.be.revertedWithCustomError(P, "CannotCancel"); // G only via Guardians
      await expect(ctx.at(g, "cancel", id, Auth.EQ)).to.be.revertedWithCustomError(P, "CannotCancel"); // Guardians only as G
      if (!eOk[k]) await expect(ctx.accTx("cancel", id, Auth.E), "E kind " + k).to.be.revertedWithCustomError(P, "CannotCancel");
      if (k === Kind.RECOVERY_GUARDIANS) await expect(ctx.at(g, "cancel", id, Auth.G)).to.be.revertedWithCustomError(P, "CannotCancel");
    }
    for (const k of kinds) {
      for (const by of [Auth.EQ, Auth.QR]) {
        const id = await q(k);
        await ctx.acc("cancel", id, by);
      }
      if (k !== Kind.RECOVERY_GUARDIANS) await (await ctx.at(g, "cancel", await q(k), Auth.G)).wait();
    }
  });

  // ---------------------------------------------------------------- sheet and safe account

  const SHEET = ethers.toUtf8Bytes("KEEL/SHEET/v1");
  const link = (account, pre) => ethers.keccak256(ethers.concat([SHEET, account, pre]));
  function chain(account, n) {
    const s = new Array(n + 1);
    s[n] = ethers.id("sheet seed " + account);
    for (let i = n - 1; i >= 0; i--) s[i] = link(account, s[i + 1]);
    return s; // tip = s[0]; use k presents s[k]
  }

  it("policy.sheet_8_uses_then_refused", async () => {
    const safe = addr("safe");
    const s = chain(V, 9);
    expect((await ctx.accStatic("setSafe", V, safe, s[0]))[0]).to.equal(0n);
    await ctx.acc("setSafe", V, safe, s[0]);
    expect([...(await P.sheetOf(V))]).to.deep.equal([safe, s[0], 8n]);
    for (let k = 1; k <= 8; k++) {
      expect((await ctx.accStatic("consumeSheet", V, s[k]))[0]).to.equal(safe);
      await ctx.acc("consumeSheet", V, s[k]);
      const [, tip, left] = await P.sheetOf(V);
      expect(tip).to.equal(s[k]);
      expect(left).to.equal(BigInt(8 - k));
    }
    // the 9th preimage hashes correctly but every use is spent
    expect(link(V, s[9])).to.equal((await P.sheetOf(V))[1]);
    await expect(ctx.accTx("consumeSheet", V, s[9])).to.be.revertedWithCustomError(P, "BadSheet");
  });

  it("policy.sheet_wrong_preimage_refused", async () => {
    await expect(ctx.accTx("consumeSheet", V, ethers.ZeroHash)).to.be.revertedWithCustomError(P, "NoSafeAccount");
    const safe = addr("safe");
    const s = chain(V, 3);
    await ctx.acc("setSafe", V, safe, s[0]);
    const W = addr("w");
    const sw = chain(W, 3);
    await ctx.acc("setSafe", W, addr("safeW"), sw[0]);
    for (const bad of [ethers.ZeroHash, s[0], s[2], sw[1], ethers.id("guess"), link(V, s[1])]) {
      await expect(ctx.accTx("consumeSheet", V, bad)).to.be.revertedWithCustomError(P, "BadSheet");
    }
    // V's next preimage does not open W (the account is in the hash)
    await expect(ctx.accTx("consumeSheet", W, s[1])).to.be.revertedWithCustomError(P, "BadSheet");
    await ctx.acc("consumeSheet", V, s[1]);
    // replaying the same preimage fails (the tip moved)
    await expect(ctx.accTx("consumeSheet", V, s[1])).to.be.revertedWithCustomError(P, "BadSheet");
    expect((await P.sheetOf(V))[2]).to.equal(7n);
    // bad settings
    await expect(ctx.accTx("setSafe", addr("n"), ethers.ZeroAddress, s[0])).to.be.revertedWithCustomError(P, "BadDestination");
    const N = addr("n2");
    await expect(ctx.accTx("setSafe", N, N, s[0])).to.be.revertedWithCustomError(P, "BadDestination");
    await expect(ctx.accTx("setSafe", N, safe, ethers.ZeroHash)).to.be.revertedWithCustomError(P, "BadSheet");
  });

  it("policy.safe_instant_when_unset_14d_when_set", async () => {
    const s1 = chain(V, 2), safe1 = addr("safe1"), safe2 = addr("safe2");
    const r = await ctx.acc("setSafe", V, safe1, s1[0]);
    expect(ctx.held(r)).to.equal(null);
    expect(ctx.events(r, "SafeAccountSet").length).to.equal(1);
    await ctx.acc("consumeSheet", V, s1[1]);
    // replacing waits 14 days, and the old sheet keeps working meanwhile
    const tip2 = ethers.id("tip2");
    const h = ctx.held(await ctx.acc("setSafe", V, safe2, tip2));
    expect(h.kind).to.equal(Kind.SET_SAFE);
    expect(h.readyAt - (ctx.t - 1)).to.equal(14 * D);
    expect(h.expiresAt).to.equal(0);
    expect([...(await P.sheetOf(V))]).to.deep.equal([safe1, s1[1], 7n]);
    ctx.t = h.readyAt - 1;
    await expect(ctx.accTx("consume", h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    ctx.t = h.readyAt;
    await ctx.acc("consume", h.heldId, h.content);
    expect([...(await P.sheetOf(V))]).to.deep.equal([safe2, tip2, 8n]);
    // a pending replacement is cancellable by E, EQ, QR and any guardian
    const h2 = ctx.held(await ctx.acc("setSafe", V, safe1, tip2));
    await (await ctx.at(P.connect(ctx.guardians), "cancel", h2.heldId, Auth.G)).wait();
    expect([...(await P.sheetOf(V))]).to.deep.equal([safe2, tip2, 8n]);
    // KeelAccounts cannot queue SET_SAFE / SAVE_PAYEE / RAISE_LIMITS directly (only through their functions)
    for (const k of [Kind.NONE, Kind.SET_SAFE, Kind.SAVE_PAYEE, Kind.RAISE_LIMITS]) {
      await expect(ctx.accTx("queue", V, k, "0x", 0)).to.be.revertedWithCustomError(P, "Unauthorized");
    }
  });

  it("policy.safe_instant_only_at_open", async () => {
    // (ADV) D28 overridden: instant only on the account's very first mutating call (KeelAccounts.open calls
    // setSafe first); afterwards 72 h while none is set, 14 days to replace.
    const tip = ethers.id("t");
    expect(ctx.held(await ctx.acc("setSafe", V, addr("s"), tip))).to.equal(null); // first touch: open
    expect((await P.sheetOf(V))[0]).to.not.equal(ethers.ZeroAddress);
    // every kind of earlier touch ends the open window
    const touches = [
      (a) => ctx.acc("setLimits", a, ctx.limits(100, 500, 500, 250, 25_000), false), // open() pinning the limits
      (a) => ctx.acc("recordOutflow", a, addr("x"), 1n, Dest.NEW, Auth.E, false),
      (a) => ctx.acc("recordSwap", a, 1n, 0n, Auth.E),
      (a) => ctx.acc("adjustEDebt", a, 1n, 0n),
      (a) => ctx.acc("useECancel", a),
      (a) => ctx.acc("queuePayee", a, addr("p"), ethers.ZeroHash),
      (a) => ctx.acc("queue", a, Kind.SET_GUARDIANS, "0x", 0),
      (a) => ctx.acc("setAutoRepay", a, true),
      (a) => ctx.acc("setAgent", a, addr("ag")),
    ];
    for (let i = 0; i < touches.length; i++) {
      const A = addr("acct" + i);
      await touches[i](A);
      const h = ctx.held(await ctx.acc("setSafe", A, addr("s"), tip));
      expect(h, "touch " + i).to.not.equal(null);
      expect(h.readyAt - (ctx.t - 1), "touch " + i).to.equal(72 * H);
      expect((await P.sheetOf(A))[0]).to.equal(ethers.ZeroAddress);
    }
    // the open window never comes back (clearOnMove keeps it closed)
    const B = addr("moved");
    await ctx.acc("setLimits", B, ctx.limits(100, 500, 500, 250, 25_000), false);
    await ctx.acc("clearOnMove", B);
    expect(ctx.held(await ctx.acc("setSafe", B, addr("s"), tip))).to.not.equal(null);
    // a 72 h item queued while unset cannot replace a safe account committed meanwhile before 14 days
    const C = addr("c");
    await ctx.acc("setLimits", C, ctx.limits(100, 500, 500, 250, 25_000), false);
    const first = ctx.held(await ctx.acc("setSafe", C, addr("thief"), tip));
    const second = ctx.held(await ctx.acc("setSafe", C, addr("owner"), ethers.id("o")));
    ctx.t = second.readyAt;
    await ctx.acc("consume", second.heldId, second.content);
    await expect(ctx.accTx("consume", first.heldId, first.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    ctx.t = first.readyAt - 72 * H + 14 * D;
    await ctx.acc("consume", first.heldId, first.content);
  });

  it("policy.lowering_voids_pending_raise", async () => {
    // (ADV) a pending raise must not overwrite a later lowering
    const raise = ctx.held(await ctx.acc("setLimits", V, ctx.limits(500, 2_500, 5_000, 1_000, 250_000), true));
    const low = ctx.limits(10, 10, 10, 10, 1_000);
    await ctx.acc("setLimits", V, low, false);
    ctx.t = raise.readyAt + 1;
    await expect(ctx.accTx("consume", raise.heldId, raise.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(low);
    // it stays cancellable; a raise queued AFTER the lowering applies normally
    await ctx.acc("cancel", raise.heldId, Auth.EQ);
    const raise2 = ctx.held(await ctx.acc("setLimits", V, ctx.limits(200, 500, 500, 250, 25_000), true));
    ctx.t = raise2.readyAt;
    await ctx.acc("consume", raise2.heldId, raise2.content);
    expect((await P.limitsOf(V)).eNewPerDayUsd).to.equal(200n * U);
    // even a same-value "lowering" (no field increases) voids raises queued before it
    const raise3 = ctx.held(await ctx.acc("setLimits", V, ctx.limits(300, 500, 500, 250, 25_000), true));
    await ctx.acc("setLimits", V, await P.limitsOf(V), false);
    ctx.t = raise3.readyAt;
    await expect(ctx.accTx("consume", raise3.heldId, raise3.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
  });

  // ---------------------------------------------------------------- authority

  it("policy.only_accounts_guardians_credit_mutate", async () => {
    const { stranger, guardians, credit, deployer } = ctx;
    const a = addr("a");
    const lim = ctx.limits(1, 1, 1, 1, 1);
    const args = {
      recordOutflow: [a, addr("t"), 1n, Dest.NEW, Auth.E, false],
      recordSwap: [a, 1n, 1n, Auth.E],
      adjustEDebt: [a, 1n, 0n],
      useECancel: [a],
      queuePayee: [a, addr("p"), ethers.ZeroHash],
      removePayee: [a, addr("p")],
      setLimits: [a, lim, false],
      queue: [a, Kind.SEND, "0x", 0],
      setEscrow: [1, 0, 1n],
      consume: [1, "0x"],
      cancel: [1, Auth.EQ],
      setSafe: [a, addr("s"), ethers.id("t")],
      consumeSheet: [a, ethers.ZeroHash],
      clearOnMove: [a],
      setAutoRepay: [a, true],
      setAgent: [a, addr("ag")],
    };
    // every state-changing function of the ABI is listed here, except the two open ones
    const open = new Set(["wire", "expire"]);
    const mutators = P.interface.fragments.filter((f) => f.type === "function" && !f.constant && f.stateMutability !== "view" && f.stateMutability !== "pure").map((f) => f.name);
    expect(mutators.filter((n) => !open.has(n)).sort()).to.deep.equal(Object.keys(args).sort());
    const allowed = { guardians: new Set(["queue", "cancel"]), credit: new Set(["adjustEDebt"]) };
    for (const [name, a2] of Object.entries(args)) {
      for (const who of [stranger, deployer]) {
        await expect(ctx.at(P.connect(who), name, ...a2), `${name} by stranger`).to.be.revertedWithCustomError(P, "Unauthorized");
      }
      if (!allowed.guardians.has(name)) await expect(ctx.at(P.connect(guardians), name, ...a2), `${name} by guardians`).to.be.revertedWithCustomError(P, "Unauthorized");
      if (!allowed.credit.has(name)) await expect(ctx.at(P.connect(credit), name, ...a2), `${name} by credit`).to.be.revertedWithCustomError(P, "Unauthorized");
    }
    // Guardians: only recovery-type kinds, cancel only as G
    const g = P.connect(guardians);
    for (const k of [Kind.SEND, Kind.WITHDRAW, Kind.SET_GUARDIANS, Kind.SET_SAFE, Kind.SAVE_PAYEE, Kind.RAISE_LIMITS, Kind.ADOPT_KEY_OLD, Kind.NONE]) {
      await expect(ctx.at(g, "queue", a, k, "0x", 0), "G kind " + k).to.be.revertedWithCustomError(P, "Unauthorized");
    }
    await (await ctx.at(g, "queue", a, Kind.RECOVERY_LOST_KEY, "0x", 0)).wait();
    // KeelCredit may adjust the debt stock
    await (await ctx.at(P.connect(credit), "adjustEDebt", a, 100n * U, 0n)).wait();
    expect(await P.eDebtOf(a)).to.equal(100n * U);
    // wiring: once, by the deployer
    await expect(ctx.at(P, "wire", stranger.address, stranger.address, stranger.address)).to.be.revertedWithCustomError(P, "AlreadyWired");
    await expect(ctx.at(P.connect(stranger), "wire", stranger.address, stranger.address, stranger.address)).to.be.revertedWithCustomError(P, "AlreadyWired");
    const fresh = await (await ethers.getContractFactory("KeelPolicy")).deploy(ctx.ledger.target, ctx.params.target);
    await expect(fresh.connect(stranger).wire(stranger.address, stranger.address, stranger.address)).to.be.revertedWithCustomError(P, "AlreadyWired");
    // before wiring nobody can mutate
    await expect(fresh.connect(stranger).useECancel(a)).to.be.revertedWithCustomError(P, "Unauthorized");
    await expect(fresh.connect(deployer).useECancel(a)).to.be.revertedWithCustomError(P, "Unauthorized");
  });

  // ---------------------------------------------------------------- escrow invariant

  it("policy.I17_escrow_equals_pending_sum", async () => {
    const rng = makeRng(SEED + 17);
    const accts = [addr("a"), addr("b"), addr("c")];
    for (const a of accts) { await withFunds(ctx, a, 0); await withFunds(ctx, a, 1); }
    const items = []; // {id, account, asset, content, readyAt, expiresAt}
    const check = async (step) => {
      for (const asset of [0, 1]) {
        let sum = 0n;
        for (const it of items) {
          const h = await P.heldItem(it.id);
          if (Number(h.state) !== State.PENDING) continue;
          const [a, s] = await P.escrowOf(it.id);
          if (Number(a) === asset) sum += s;
        }
        const held = await ctx.ledger.sharesOf(asset, P.target);
        expect(held, `step ${step} asset ${asset}`).to.equal(sum);
        expect(await P.escrowTotal(asset), `step ${step} total ${asset}`).to.equal(sum);
      }
    };
    await ctx.at(ctx.ledger, "setRate", 1, 3n * 10n ** 18n);
    for (let step = 0; step < 60; step++) {
      const op = rng.int(0, 9);
      const a = rng.pick(accts);
      const pend = [];
      for (const it of items) if (Number((await P.heldItem(it.id)).state) === State.PENDING) pend.push(it);
      try {
        if (op <= 3) {
          const asset = rng.int(0, 1);
          const amount = BigInt(rng.int(1, 3_000)) * U + BigInt(rng.int(0, 999));
          const { heldId, receipt } = await ctx.send(a, addr("to"), asset, amount, amount * (asset === 1 ? 3n : 1n), Dest.NEW, Auth.EQ);
          if (heldId > 0n) items.push({ id: heldId, account: a, ...ctx.held(receipt) });
        } else if (op === 4 && pend.length) {
          await ctx.acc("cancel", rng.pick(pend).id, rng.pick([Auth.E, Auth.EQ, Auth.QR]));
        } else if (op === 5 && pend.length) {
          const it = rng.pick(pend);
          ctx.t = Math.max(ctx.t, it.readyAt + rng.int(0, 7 * D));
          await ctx.execute(it.id, it.content);
        } else if (op === 6 && pend.length) {
          const it = rng.pick(pend);
          ctx.t = Math.max(ctx.t, it.expiresAt + 1);
          await ctx.at(P, "expire", it.id);
        } else if (op === 7) {
          await ctx.acc("clearOnMove", a);
          expect([...(await P.pendingOutflowsOf(a))]).to.deep.equal([]);
        } else {
          ctx.t += rng.int(1, 30 * H);
        }
      } catch (e) {
        // refusals (limits, cap) are fine; the invariant must hold either way
        if (!/LimitExceeded|HeldNotExecutable/.test(String(e.message))) throw e;
      }
      await check(step);
    }
    expect(items.length).to.be.greaterThan(5);
  });

  it("policy.value_nonfusd_at_max_spot_po_high24", async () => {
    const W = 10n ** 18n;
    // fETH (18 decimals) priced in fUSD base units (6 decimals) per wei, x 1e18: 3,000 fUSD per ETH = 3000e6 / 1e18 * 1e18
    const px = (usd) => (BigInt(Math.round(usd * 100)) * U * W) / (100n * W); // fUSD base units per 1 wei, x1e18
    const spot = px(3000), pO = px(3100), high = px(3300);
    const amount = 30_400_000_000_000_000n; // 0.0304 ETH: 91.2 at spot, 100.32 at high24
    const v = await P.outflowValueUsd(amount, spot, pO, high);
    const expected = (amount * high + W - 1n) / W; // the max of the three, rounded up
    expect(v).to.equal(expected);
    for (const perm of [[spot, pO, high], [high, spot, pO], [pO, high, spot]]) expect(await P.outflowValueUsd(amount, ...perm)).to.equal(expected);
    // rounding is up: 1 wei at a price below one base unit still counts 1
    expect(await P.outflowValueUsd(1n, 1n, 1n, 1n)).to.equal(1n);
    expect(await P.outflowValueUsd(0n, spot, pO, high)).to.equal(0n);
    // fUSD at face value (price 1e18 = one base unit per base unit)
    expect(await P.outflowValueUsd(123n * U, W, W, W)).to.equal(123n * U);
    // the send fits eNew at spot (90.9) but not at high24 (100.0000x): refused
    const atSpot = (amount * spot + W - 1n) / W;
    expect(atSpot).to.be.lt(100n * U);
    expect(v).to.be.gt(100n * U);
    await expect(ctx.accTx("recordOutflow", V, addr("s"), v, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
    // mixing assets: 50 fUSD + fETH worth 50 at the high price fills the 100 exactly
    await ctx.acc("recordOutflow", V, addr("s"), 50n * U, Dest.NEW, Auth.E, false);
    const half = await P.outflowValueUsd((50n * U * W) / high, spot, pO, high);
    expect(half).to.be.lte(50n * U);
    await ctx.acc("recordOutflow", V, addr("s"), half, Dest.NEW, Auth.E, false);
    const rest = 100n * U - 50n * U - half;
    if (rest > 0n) await ctx.acc("recordOutflow", V, addr("s"), rest, Dest.NEW, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", V, addr("s"), 1n, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
  });

  // ---------------------------------------------------------------- the rest of the interface

  it("policy.e_swap_notional_and_loss_buckets", async () => {
    // eSwap 500/day, 2,500/30 d; eLoss = 2% of eSwap = 10/day, 50/30 d (D11)
    await ctx.acc("recordSwap", V, 490n * U, 9n * U, Auth.E);
    await expect(ctx.accTx("recordSwap", V, 11n * U, 0n, Auth.E)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(3);
    await expect(ctx.accTx("recordSwap", V, 0n, 1n * U + 1n, Auth.E)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(4);
    await ctx.acc("recordSwap", V, 10n * U, 1n * U, Auth.E);
    const al = await P.allowancesOf(V);
    expect([al.eSwapDay, al.eSwapMonth, al.eLossDay, al.eLossMonth]).to.deep.equal([0n, 2_000n * U, 0n, 40n * U]);
    // the EQ notional is free, its loss counts against qStranger
    await ctx.acc("recordSwap", V, 10n ** 12n * U, 1_000n * U, Auth.EQ);
    expect((await P.allowancesOf(V)).qStrangerDay).to.equal(0n);
    // raising eSwap raises the loss allowance proportionally (D11)
    const h = ctx.held(await ctx.acc("setLimits", V, ctx.limits(100, 500, 5_000, 250, 25_000), true));
    ctx.t = h.readyAt;
    await ctx.acc("consume", h.heldId, h.content);
    const al2 = await P.allowancesOf(V);
    expect(al2.eLossDay).to.equal(100n * U);
    expect(al2.eLossMonth).to.equal(500n * U - 10n * U);
    for (const by of [Auth.NONE, Auth.QR, Auth.G, Auth.ANY]) await expect(ctx.accTx("recordSwap", V, 1n, 1n, by)).to.be.revertedWithCustomError(P, "Unauthorized");
  });

  it("policy.edebt_stock_250_repay_first", async () => {
    await ctx.acc("adjustEDebt", V, 200n * U, 0n);
    await expect(ctx.accTx("adjustEDebt", V, 50n * U + 1n, 0n)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(5);
    await ctx.acc("adjustEDebt", V, 50n * U, 0n);
    expect((await P.allowancesOf(V)).eBorrowLeft).to.equal(0n);
    // repay first, then borrow, in one call
    await ctx.acc("adjustEDebt", V, 100n * U, 100n * U);
    expect(await P.eDebtOf(V)).to.equal(250n * U);
    // decreases floor at zero
    await ctx.acc("adjustEDebt", V, 0n, 10_000n * U);
    expect(await P.eDebtOf(V)).to.equal(0n);
    await (await ctx.at(P.connect(ctx.credit), "adjustEDebt", V, 250n * U, 0n)).wait();
    expect(await P.eDebtOf(V)).to.equal(250n * U);
  });

  it("policy.clear_on_move_cancels_outflows_and_clears_payees_keeps_limits", async () => {
    const to = addr("to"), p = addr("p");
    const safe = addr("safe");
    await ctx.acc("setSafe", V, safe, ethers.id("tip")); // at open: instant
    await ctx.activePayee(V, p);
    await ctx.acc("setAgent", V, addr("agent"));
    await ctx.acc("setAutoRepay", V, true);
    await ctx.acc("setLimits", V, ctx.limits(10, 10, 10, 10, 25_000), false);
    const raise = ctx.held(await ctx.acc("setLimits", V, ctx.limits(500, 2_500, 5_000, 1_000, 250_000), true));
    const h1 = await heldSend(V, to, 2_000n * U);
    const h2 = await heldSend(V, to, 3_000n * U);
    const sharesBefore = await ctx.ledger.sharesOf(0, V);
    await ctx.acc("clearOnMove", V);
    expect((await P.heldItem(h1.heldId)).state).to.equal(State.CANCELLED);
    expect((await P.heldItem(h2.heldId)).state).to.equal(State.CANCELLED);
    expect(await ctx.ledger.sharesOf(0, V)).to.equal(sharesBefore + 5_000n * U);
    expect(await ctx.ledger.sharesOf(0, P.target)).to.equal(0n);
    expect(await P.isActivePayee(V, p)).to.equal(false);
    // limits are KEPT (a move never resets them to the defaults, which are higher here: the campaign's "limits rose
    // via sheetMove" finding)
    expect(plainLimits(await P.limitsOf(V))).to.deep.equal(ctx.limits(10, 10, 10, 10, 25_000));
    const [ar, ag] = await P.flagsOf(V);
    expect([ar, ag]).to.deep.equal([true, ethers.ZeroAddress]);
    expect((await P.sheetOf(V))[0]).to.equal(safe); // the sheet does NOT move
    // a raise queued before the move can never apply
    ctx.t = raise.readyAt;
    await expect(ctx.accTx("consume", raise.heldId, raise.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
  });

  it("policy.pending_outflows_capped", async () => {
    const to = addr("to");
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push((await heldSend(V, to, 10n * U)).heldId);
    expect((await P.pendingOutflowsOf(V)).length).to.equal(8);
    await expect(ctx.send(V, to, 0, 10n * U, 10n * U, Dest.NEW, Auth.EQ)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(8);
    await ctx.acc("cancel", ids[3], Auth.EQ);
    expect((await P.pendingOutflowsOf(V)).map(Number).sort((x, y) => x - y)).to.deep.equal(ids.filter((_, i) => i !== 3).map(Number).sort((x, y) => x - y));
    await heldSend(V, to, 10n * U);
    // clearOnMove of the full list stays cheap (the sheet's rescue path)
    const r = await ctx.acc("clearOnMove", V);
    expect(r.gasUsed).to.be.lt(600_000n);
    console.log(`      clearOnMove with 8 pending outflows: ${r.gasUsed} gas (tx)`);
  });

  it("policy.limits_snapshot_defaults_at_first_touch", async () => {
    await ctx.acc("recordOutflow", V, addr("s"), 1n, Dest.NEW, Auth.E, false); // first touch snapshots 100/...
    await (await ctx.at(ctx.params, "setDefaults", ctx.limits(500, 2_500, 5_000, 1_000, 250_000))).wait();
    expect((await P.limitsOf(V)).eNewPerDayUsd).to.equal(100n * U); // existing account unaffected
    const N = addr("new");
    expect((await P.limitsOf(N)).eNewPerDayUsd).to.equal(500n * U); // untouched accounts see the defaults
    await ctx.acc("recordOutflow", N, addr("s"), 500n * U, Dest.NEW, Auth.E, false);
    await expect(ctx.accTx("recordOutflow", V, addr("s"), 100n * U, Dest.NEW, Auth.E, false)).to.be.revertedWithCustomError(P, "LimitExceeded").withArgs(1);
  });

  it("policy.views_and_flags", async () => {
    expect(await P.escrowHolder()).to.equal(P.target);
    expect([...(await P.flagsOf(V))]).to.deep.equal([false, ethers.ZeroAddress]);
    await ctx.acc("setAutoRepay", V, true);
    await ctx.acc("setAgent", V, addr("ag"));
    const [ar, ag] = await P.flagsOf(V);
    expect(ar && ag !== ethers.ZeroAddress).to.equal(true);
    await ctx.acc("setAgent", V, ethers.ZeroAddress);
    expect([...(await P.flagsOf(V))]).to.deep.equal([true, ethers.ZeroAddress]);
    expect(P.interface.getFunction("setLiquidatorMode"), "liquidator mode was deleted (C2)").to.equal(null);
    const al = await P.allowancesOf(addr("fresh"));
    expect([al.eNewDay, al.eNewMonth, al.ePayeeDay, al.ePayeeMonth, al.eSwapDay, al.eSwapMonth, al.eLossDay, al.eLossMonth, al.eBorrowLeft, al.qStrangerDay, al.totalDay])
      .to.deep.equal([100n, 500n, 500n, 2_500n, 500n, 2_500n, 10n, 50n, 250n, 1_000n, 25_000n].map((x) => x * U));
    expect(await P.heldCount()).to.equal(0n);
  });
});
