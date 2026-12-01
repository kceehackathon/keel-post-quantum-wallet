"use strict";
// P10 KeelLedger seeded randomized tests (L7): round trips never gain, and I1-I4 after every step.
// Seeds: KEEL_FUZZ_SEED=<int> replays one run; KEEL_FUZZ=long runs more and longer sequences.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { rpc } = require("../helpers/time");
const { makeRng } = require("../lib/prng");
const F = require("./fixture");

const { RAY, RAY2, MAX, as, mkt, shares, debtShares } = F;
const LONG = process.env.KEEL_FUZZ === "long";
const P = 10n ** 18n; // the fair-share tracker works at 1e-18 of a share

/**
 * One randomized run. Every value-moving op is checked exactly against A5.3, and a per-account tracker of the
 * account's fair share count (credits rounded down, debits rounded up, but at 1e-18 of a share instead of a whole
 * share) proves the ledger never lets an account hold more shares than its deposits and receipts are worth at the
 * indices of the moment (actual * P <= fairLo). Since share value is the index, holding at most the fair shares is
 * exactly "never more than it put in plus its share of the interest". Debt is checked the other way round.
 */
async function run(seed, steps, ops) {
  const rng = makeRng(seed);
  const ctx = await F.setup({ decimals: [6, 8, 18] });
  const units = [10n ** 6n, 10n ** 8n, 10n ** 18n];
  const accts = Array.from({ length: 6 }, () => F.newHolder());
  for (const h of accts) await ctx.mods.accounts.setOpen(h, true);
  const fairLo = accts.map(() => [0n, 0n, 0n]);
  const debtHi = accts.map(() => [0n, 0n, 0n]);
  const tin = accts.map(() => [0n, 0n, 0n]);
  const tout = accts.map(() => [0n, 0n, 0n]);
  const prev = [];
  for (let a = 0; a < 3; a++) prev[a] = await mkt(ctx, a);
  const stat = {};
  const tag = (i, op) => `seed ${seed} step ${i} ${op}`;
  const ilfOf = (m) => m.I * m.LF;
  const amount = (a, cap) => {
    // mixed scales: dust, odd small amounts, and large ones (up to 1e6 whole tokens)
    const r = rng.int(0, 9);
    let x = r < 2 ? BigInt(rng.int(1, 999)) : r < 5 ? rng.below(1000n * units[a]) + 1n : rng.below(1_000_000n * units[a]) + 1n;
    if (cap !== undefined) x = cap === 0n ? 0n : (x % cap) + 1n;
    return x;
  };
  const check = (i, op, acct, a) => {
    const t = tag(i, op);
    return async () => {
      const s = await shares(ctx, a, accts[acct]);
      expect(s * P <= fairLo[acct][a], `${t}: account ${acct} holds ${s} shares, fair ${fairLo[acct][a]}/1e18`).to.equal(true);
      const d = await debtShares(ctx, a, accts[acct]);
      expect(d * P >= debtHi[acct][a], `${t}: account ${acct} owes ${d} debt shares, fair ${debtHi[acct][a]}/1e18`).to.equal(true);
    };
  };

  for (let i = 0; i < steps; i++) {
    const op = ops[rng.int(0, ops.length - 1)];
    stat[op] = (stat[op] ?? 0) + 1;
    const a = rng.int(0, 2);
    const k = rng.int(0, accts.length - 1);
    const h = accts[k];
    const before = await mkt(ctx, a);
    let touched = [a];
    if (op === "deposit") {
      const x = amount(a);
      await F.deposit(ctx, h, a, x);
      const m = await mkt(ctx, a);
      fairLo[k][a] += (x * RAY2 * P) / ilfOf(m);
      tin[k][a] += x;
    } else if (op === "withdraw" || op === "withdrawAll") {
      const [s, v] = await ctx.ledger.supplyOf(a, h);
      if (v === 0n) continue;
      const x = op === "withdrawAll" ? v : amount(a, v);
      const m0 = await mkt(ctx, a);
      if (m0.cash < x) {
        await expect(as(ctx, "accounts", "withdrawTo", [a, h, h, x]), tag(i, op)).to.be.revertedWithCustomError(ctx.ledger, "InsufficientCash");
        continue;
      }
      await as(ctx, "accounts", "withdrawTo", [a, h, h, x]);
      const m = await mkt(ctx, a);
      const burned = s - (await shares(ctx, a, h));
      expect(burned, tag(i, op)).to.equal(F.ceilDiv(x * RAY2, ilfOf(m)));
      fairLo[k][a] -= F.ceilDiv(x * RAY2 * P, ilfOf(m));
      tout[k][a] += x;
    } else if (op === "withdrawShares") {
      const s = await shares(ctx, a, h);
      if (s === 0n) continue;
      const n = rng.below(s) + 1n;
      const m0 = await mkt(ctx, a);
      if (m0.cash < (n * ilfOf(m0)) / RAY2) continue; // cash-limited (covered by withdraw)
      const b0 = await ctx.tokens[a].balanceOf(h);
      await as(ctx, "accounts", "withdrawSharesTo", [a, h, h, n]);
      const m = await mkt(ctx, a);
      const got = (await ctx.tokens[a].balanceOf(h)) - b0;
      expect(got, tag(i, op)).to.equal((n * ilfOf(m)) / RAY2);
      fairLo[k][a] -= F.ceilDiv(got * RAY2 * P, ilfOf(m)); // fair debit is what it received
      fairLo[k][a] -= 0n;
      tout[k][a] += got;
      // and it gave up exactly n shares, at least what it received is worth
      expect(n * ilfOf(m) >= got * RAY2).to.equal(true);
    } else if (op === "transfer") {
      const v = (await ctx.ledger.supplyOf(a, h))[1];
      if (v === 0n) continue;
      const k2 = rng.int(0, accts.length - 1);
      const x = amount(a, v);
      const s1 = await shares(ctx, a, h), s2 = await shares(ctx, a, accts[k2]);
      await as(ctx, "accounts", "transferValue", [a, h, accts[k2], x]);
      const m = await mkt(ctx, a);
      const up = F.ceilDiv(x * RAY2, ilfOf(m)), dn = (x * RAY2) / ilfOf(m);
      if (k2 !== k) {
        expect(s1 - (await shares(ctx, a, h)), tag(i, op)).to.equal(up);
        expect((await shares(ctx, a, accts[k2])) - s2, tag(i, op)).to.equal(dn);
      }
      fairLo[k][a] -= F.ceilDiv(x * RAY2 * P, ilfOf(m));
      fairLo[k2][a] += (x * RAY2 * P) / ilfOf(m);
    } else if (op === "move") {
      const s = await shares(ctx, a, h);
      if (s === 0n) continue;
      const k2 = rng.int(0, accts.length - 1);
      const n = rng.below(s) + 1n;
      await as(ctx, "desk", "moveShares", [a, h, accts[k2], n]);
      fairLo[k][a] -= n * P;
      fairLo[k2][a] += n * P;
    } else if (op === "borrow") {
      const m0 = await mkt(ctx, a);
      const cap = m0.cash / 3n;
      if (cap === 0n) continue;
      const x = amount(a, cap);
      const s0 = await shares(ctx, a, h), d0 = await debtShares(ctx, a, h);
      await as(ctx, "credit", "borrow", [a, h, x]);
      const m = await mkt(ctx, a);
      expect((await debtShares(ctx, a, h)) - d0, tag(i, op)).to.equal(F.ceilDiv(x * RAY, m.B));
      expect((await shares(ctx, a, h)) - s0, tag(i, op)).to.equal((x * RAY2) / ilfOf(m));
      expect(m.cash, `${tag(i, op)}: borrow in place leaves cash`).to.equal(m0.cash);
      fairLo[k][a] += (x * RAY2 * P) / ilfOf(m);
      debtHi[k][a] += F.ceilDiv(x * RAY * P, m.B);
    } else if (op === "repay") {
      const [d, owed] = await ctx.ledger.debtOf(a, h);
      const v = (await ctx.ledger.supplyOf(a, h))[1];
      if (d === 0n || v === 0n) continue;
      const full = v >= owed + owed / 100n + 10n && rng.int(0, 2) === 0; // the debt grows by the tx's block
      const x = full ? MAX : amount(a, owed < v ? owed : v);
      const s0 = await shares(ctx, a, h);
      const tx = await as(ctx, "accounts", "repay", [a, h, h, x]);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return ctx.ledger.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Repaid");
      const repaid = ev.args.amount;
      const m = await mkt(ctx, a);
      expect(s0 - (await shares(ctx, a, h)), tag(i, op)).to.equal(F.ceilDiv(repaid * RAY2, ilfOf(m)));
      if (full) expect(await debtShares(ctx, a, h)).to.equal(0n);
      fairLo[k][a] -= F.ceilDiv(repaid * RAY2 * P, ilfOf(m));
      debtHi[k][a] -= (repaid * RAY * P) / m.B;
    } else if (op === "time") {
      await rpc("evm_increaseTime", [rng.int(1, 4 * 86400)]);
      await rpc("evm_mine", []);
      touched = [0, 1, 2];
    } else if (op === "donate") {
      await ctx.tokens[a].mint(ctx.ledger.target, amount(a));
      if (rng.int(0, 1) === 0) await ctx.ledger.sweepToReserve(a);
    } else if (op === "fee") {
      const v = (await ctx.ledger.supplyOf(a, h))[1];
      if (v === 0n) continue;
      const x = amount(a, v);
      await as(ctx, "pools", "toReserve", [a, h, x]);
      fairLo[k][a] -= F.ceilDiv(x * RAY2 * P, ilfOf(await mkt(ctx, a)));
    }
    for (const t of touched) {
      const m = await F.checkInvariants(ctx, t, accts, tag(i, op));
      // I3: indices never fall; LF never changes outside socialise (not in these op sets)
      expect(m.I >= prev[t].I && m.B >= prev[t].B, `I3 ${tag(i, op)}`).to.equal(true);
      expect(m.LF, `I3 LF ${tag(i, op)}`).to.equal(prev[t].LF);
      prev[t] = m;
    }
    await check(i, op, k, a)();
    void before;
  }

  // close out: every borrower brings tokens back and repays in full, then everyone leaves with everything
  for (let k = 0; k < accts.length; k++) {
    for (let a = 0; a < 3; a++) {
      const [d, owed] = await ctx.ledger.debtOf(a, accts[k]);
      if (d === 0n) continue;
      const v = (await ctx.ledger.supplyOf(a, accts[k]))[1];
      if (v < owed + owed / 100n + 10n) {
        const x = owed - v + owed / 100n + 10n; // margin for the interest of the next blocks
        await F.deposit(ctx, accts[k], a, x);
        fairLo[k][a] += (x * RAY2 * P) / ilfOf(await mkt(ctx, a));
        tin[k][a] += x;
      }
      const s0 = await shares(ctx, a, accts[k]);
      await as(ctx, "accounts", "repay", [a, accts[k], accts[k], MAX]);
      const m = await mkt(ctx, a);
      const repaidShares = s0 - (await shares(ctx, a, accts[k]));
      fairLo[k][a] -= repaidShares * P; // upper bound of the fair debit; the exact check is per op above
      expect(await debtShares(ctx, a, accts[k])).to.equal(0n);
      void m;
    }
  }
  for (let a = 0; a < 3; a++) {
    for (let k = 0; k < accts.length; k++) {
      const [s, v] = await ctx.ledger.supplyOf(a, accts[k]);
      if (v === 0n) continue;
      const m0 = await mkt(ctx, a);
      // the fair value at exit: the account cannot take more than its fair shares are worth now
      const fairValue = (fairLo[k][a] * ilfOf(m0)) / (RAY2 * P);
      expect(v <= fairValue, `seed ${seed} exit: account ${k} market ${a} value ${v} > fair ${fairValue}`).to.equal(true);
      const x = v <= m0.cash ? v : m0.cash;
      if (x === 0n) continue;
      await as(ctx, "accounts", "withdrawTo", [a, accts[k], accts[k], x]);
      tout[k][a] += x;
      void s;
    }
    await F.checkInvariants(ctx, a, accts, `seed ${seed} after exit`);
    // after everyone left, the market still covers the seed shares and the reserve
    const m = await mkt(ctx, a);
    expect(m.cash + 2n >= F.ceilDiv(m.S * m.I * m.LF, RAY2) + m.reserve).to.equal(true);
  }
  return { stat, tin, tout };
}

describe("ledger/KeelLedger fuzz", function () {
  let snap;
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  const seeds = process.env.KEEL_FUZZ_SEED ? [Number(process.env.KEEL_FUZZ_SEED)] : LONG ? [1, 2, 3, 4, 5, 6, 7, 8] : [0x5eed1, 0x5eed2];
  const steps = LONG ? 600 : 110;

  it("ledger.round_trip_never_gains_fuzz", async () => {
    // deposit / accrue / withdraw over 6 accounts and markets of 6, 8 and 18 decimals (plus the moves that let one
    // account's rounding meet another's: sends, exact-share moves, borrow-in-place and repay to create interest)
    const ops = ["deposit", "deposit", "withdraw", "withdraw", "withdrawAll", "withdrawShares", "transfer", "move", "borrow", "repay", "time", "time"];
    for (const s of seeds) {
      const r = await run(s, steps, ops);
      expect(Object.keys(r.stat).length).to.be.greaterThan(6);
      await rpc("evm_revert", [snap]);
      snap = await rpc("evm_snapshot");
    }
  });

  it("ledger.I1_I2_I3_I4_property", async () => {
    // every L1 mutator plus donations, sweeps and the protocol fee; I1, I2, I3, I4 after every single step
    const ops = ["deposit", "withdraw", "withdrawAll", "withdrawShares", "transfer", "move", "borrow", "repay", "time", "donate", "fee"];
    for (const s of seeds.map((x) => x + 1000)) {
      await run(s, steps, ops);
      await rpc("evm_revert", [snap]);
      snap = await rpc("evm_snapshot");
    }
    void ethers;
  });
});
