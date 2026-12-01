"use strict";
// P45: "what your wallet key can still send today" must equal EXACTLY what KeelPolicy would allow. The proof is
// behavioural: after scripted and seeded random sequences of real sends (wallet key and strong key, real ML-DSA-87
// signatures), payee saves, limit changes (lowering at once, raising held 48 h) and time jumps across hour and day
// boundaries, the lens' figure is sent for real (must succeed) and one base unit more is sent (must fail with
// LimitExceeded), each probe on a snapshot that is reverted afterwards.
const { expect } = require("chai");
const { ethers, kit, F, deployWithLens, plain, jumpTo, safeLanding } = require("./common");
const { makeRng, SEED } = require("../lib/prng");

const { Dest, EMPTY, U, H, D, ZERO32 } = F;
const LIMIT_KEYS = ["eNewPerDayUsd", "ePayeePerDayUsd", "eSwapPerDayUsd", "eBorrowMaxUsd", "dailyTotalUsd"];
const MAX_LIMITS = [500n, 2500n, 5000n, 1000n, 250_000n].map((x) => x * U);
const SEEDS = process.env.KEEL_LENS_SEEDS ? process.env.KEEL_LENS_SEEDS.split(",").map(Number) : [SEED, SEED + 1, SEED + 2];
const STEPS = Number(process.env.KEEL_LENS_STEPS ?? 45);

const asLimits = (arr) => Object.fromEntries(LIMIT_KEYS.map((k, i) => [k, BigInt(arr[i])]));
const min3 = (a, b, c) => [a, b, c].reduce((m, x) => (x < m ? x : m));

describe("lens: wallet key today", function () {
  this.timeout(1_800_000);
  let sys, alice, bob, dave, base;
  const payeeAddrs = [];
  const stats = { newBinding: { day: 0, month: 0, total: 0 }, payeeBinding: { day: 0, month: 0, total: 0 }, probes: 0, exact: 0, plusOne: 0, eq: 0 };

  before(async () => {
    sys = await deployWithLens();
    alice = await F.newAccount(sys, { label: "wk-alice", sessionBlocks: 17_000 });
    bob = await F.newAccount(sys, { label: "wk-bob", session: false });
    dave = await F.newAccount(sys, { label: "wk-dave", session: false });
    await F.fund(sys, alice.address, 3_000_000n * U);
    base = await kit.rpc("evm_snapshot");
  });
  const reset = async () => {
    await kit.rpc("evm_revert", [base]);
    base = await kit.rpc("evm_snapshot");
    payeeAddrs.length = 0;
  };

  const sendE = (dest, to, amount) => alice.c.send(to, 0, amount, dest, ZERO32, EMPTY);
  const lensToday = async () => {
    const t = await sys.lens.walletKeyToday(alice.address);
    return { toNew: t.toNewPeople, toPayees: t.toPayees, swaps: t.swaps, borrow: t.borrow };
  };
  const expectLimitRefused = (p) => expect(p).to.be.revertedWithCustomError(sys.policy, "LimitExceeded");

  /** A payee is usable only once active: remember the ones that are. */
  async function activePayees() {
    const out = [];
    for (const p of payeeAddrs) if (await sys.policy.isActivePayee(alice.address, p)) out.push(p);
    return out;
  }

  /** The proof: the reported figure goes through, one base unit more is refused, nothing else is checked by hand. */
  async function probe(tag) {
    const t = await lens_and_cross_check(tag);
    stats.probes++;
    const classes = [{ cls: "new", dest: Dest.NEW, to: bob.address, rem: t.toNew }];
    const act = await activePayees();
    if (act.length) classes.push({ cls: "payee", dest: Dest.SAVED_PAYEE, to: act[0], rem: t.toPayees });
    for (const { cls, dest, to, rem } of classes) {
      if (rem > 0n) {
        const s = await kit.rpc("evm_snapshot");
        await (await sendE(dest, to, rem)).wait().catch((e) => { throw new Error(`[${tag}] exact ${cls} ${rem} refused: ${e.message}`); });
        await kit.rpc("evm_revert", [s]);
        stats.exact++;
      }
      const s2 = await kit.rpc("evm_snapshot");
      try {
        await expectLimitRefused(sendE(dest, to, rem + 1n));
      } catch (e) {
        throw new Error(`[${tag}] ${cls}: ${rem} + 1 was not refused with LimitExceeded: ${e.message}`);
      }
      await kit.rpc("evm_revert", [s2]);
      stats.plusOne++;
    }
    return t;
  }

  /** The lens figures against the policy's allowances; counts which window was binding. */
  async function lens_and_cross_check(tag) {
    const t = await lensToday();
    const al = await sys.policy.allowancesOf(alice.address);
    const v = await sys.lens.accountView(alice.address);
    expect(plain(v.allowances), tag).to.deep.equal(plain(al));
    expect(t.toNew, `${tag} toNew`).to.equal(min3(al.eNewDay, al.eNewMonth, al.totalDay));
    expect(t.toPayees, `${tag} toPayees`).to.equal(min3(al.ePayeeDay, al.ePayeeMonth, al.totalDay));
    expect([t.swaps, t.borrow], `${tag} M1: no pools, no credit`).to.deep.equal([0n, 0n]);
    for (const [k, day, month] of [["newBinding", al.eNewDay, al.eNewMonth], ["payeeBinding", al.ePayeeDay, al.ePayeeMonth]]) {
      const val = k === "newBinding" ? t.toNew : t.toPayees;
      if (val === al.totalDay && al.totalDay < day && al.totalDay < month) stats[k].total++;
      else if (month < day) stats[k].month++;
      else if (day > 0n) stats[k].day++;
    }
    return t;
  }

  async function savePayee(addr) {
    await (await F.eq(sys, alice, "savePayee", [addr, ZERO32])).wait();
    payeeAddrs.push(addr);
  }
  async function activateAll() {
    const now = await kit.now();
    let latest = now;
    for (const p of payeeAddrs) latest = Math.max(latest, Number((await sys.policy.payeeOf(alice.address, p)).activeAt));
    if (latest > now) await jumpTo(safeLanding(latest + 5));
  }

  // ================================================================ scripted scenarios
  async function scripted() {
    // 1. fresh account: defaults, M1 has no swaps and no borrowing
    await reset();
    let t = await probe("fresh");
    expect([t.toNew, t.toPayees, t.swaps, t.borrow]).to.deep.equal([100n * U, 500n * U, 0n, 0n]);

    // 2. one payee; spend it all, day after day: the 30-day window (5 x daily) binds on the sixth day
    await savePayee(bob.address);
    await activateAll();
    for (let day = 1; day <= 7; day++) {
      const before = await lensToday();
      const al = await sys.policy.allowancesOf(alice.address);
      if (before.toNew > 0n) await (await sendE(Dest.NEW, dave.address, before.toNew)).wait();
      if (before.toPayees > 0n) await (await sendE(Dest.SAVED_PAYEE, bob.address, before.toPayees)).wait();
      await probe(`greedy day ${day} (spent)`);
      await jumpTo(safeLanding((await kit.now()) + 26 * H)); // 26 h later: the 25-bucket window has passed
      t = await probe(`greedy day ${day + 1} (fresh day)`);
      if (day >= 5) {
        const al2 = await sys.policy.allowancesOf(alice.address);
        expect(t.toNew, "monthly window binds, not the daily one").to.equal(al2.eNewMonth);
        expect(al2.eNewDay, "the daily window alone would allow more").to.be.greaterThanOrEqual(al2.eNewMonth);
      }
      void al;
    }
    expect(stats.newBinding.month, "monthly window was the binding one at least once").to.be.greaterThan(0);

    // 3. the all-outflows daily total binds when it is lowered below the sum of the others (wallet key lowers at once)
    await reset();
    await savePayee(bob.address);
    await activateAll();
    await (await alice.c.setLimits(asLimits([100n * U, 500n * U, 0n, 0n, 150n * U]), EMPTY)).wait();
    await probe("total lowered to 150");
    await (await sendE(Dest.NEW, dave.address, 100n * U)).wait();
    t = await probe("after 100 to new people");
    expect(t.toNew).to.equal(0n); // its own daily limit is used up
    expect(t.toPayees).to.equal(50n * U); // 500 for payees, but only 50 of the 150 total is left
    await (await F.eq(sys, alice, "send", [bob.address, 0, 50n * U, Dest.SAVED_PAYEE, ZERO32])).wait(); // strong key spends the rest
    t = await probe("total exhausted by the strong key");
    expect([t.toNew, t.toPayees]).to.deep.equal([0n, 0n]);
    expect(stats.newBinding.total + stats.payeeBinding.total).to.be.greaterThan(0);

    // 4. hour boundaries: a charge stays counted for 25 hourly buckets (never less than a full day)
    await reset();
    await jumpTo(safeLanding((Math.floor((await kit.now()) / 3600) + 1) * 3600 + 120));
    const t0 = await kit.now();
    const h0 = Math.floor(t0 / 3600);
    await (await sendE(Dest.NEW, dave.address, 100n * U)).wait();
    expect((await lensToday()).toNew).to.equal(0n);
    await jumpTo((h0 + 12) * 3600 + 20);
    t = await probe("12 h later");
    expect(t.toNew).to.equal(0n);
    await jumpTo((h0 + 24) * 3600 + 20); // 23 h 59 min or more later, but still inside the 25-bucket window
    t = await probe("start of the 25th hourly bucket");
    expect(t.toNew).to.equal(0n);
    await jumpTo((h0 + 25) * 3600 + 20);
    t = await probe("the window has moved past the charge");
    expect(t.toNew).to.equal(100n * U);
    // and a day boundary in the middle: nothing special, the window is rolling
    await jumpTo((Math.floor((await kit.now()) / D) + 1) * D + 20);
    await probe("day boundary");

    // 5. a raise is held 48 h, then the new limit applies
    await reset();
    const rq = F.held(sys, await (await F.eq(sys, alice, "setLimits", [asLimits([200n * U, 500n * U, 0n, 0n, 25_000n * U])])).wait());
    t = await probe("raise queued (not yet in force)");
    expect(t.toNew).to.equal(100n * U);
    await jumpTo(safeLanding(rq.readyAt + 60));
    await (await sys.accounts.connect(sys.keeper).execute(rq.heldId, rq.content)).wait();
    t = await probe("raise executed");
    expect(t.toNew).to.equal(200n * U);
  }

  // ================================================================ seeded random sequences
  async function randomRun(seed) {
    const rng = makeRng(seed);
    await reset();
    const pending = []; // queued raises {heldId, content, readyAt}
    const strangers = [F.stranger(`wk/${seed}/a`), F.stranger(`wk/${seed}/b`), bob.address, dave.address];
    const log = [];
    const note = (s) => log.push(s);
    const tryOp = async (what, fn) => {
      try { await fn(); note(`${what}: ok`); return true; } catch (e) { note(`${what}: refused (${String(e.message).slice(0, 80)})`); return false; }
    };
    await savePayee(bob.address);
    await activateAll();

    for (let step = 0; step < STEPS; step++) {
      const r = rng.int(0, 99);
      const t = await lensToday();
      if (r < 20) {
        if (t.toNew > 0n) {
          const amt = rng.chance(0.35) ? t.toNew : rng.below(t.toNew) + 1n;
          await (await sendE(Dest.NEW, rng.pick([dave.address, bob.address]), amt)).wait();
          note(`E new ${amt}`);
        }
      } else if (r < 36) {
        const act = await activePayees();
        if (act.length && t.toPayees > 0n) {
          const amt = rng.chance(0.35) ? t.toPayees : rng.below(t.toPayees) + 1n;
          await (await sendE(Dest.SAVED_PAYEE, rng.pick(act), amt)).wait();
          note(`E payee ${amt}`);
        }
      } else if (r < 46) {
        const act = await activePayees();
        const toPayee = act.length > 0 && rng.chance(0.5);
        const amt = (rng.below(900n) + 1n) * U;
        const to = toPayee ? rng.pick(act) : rng.pick([dave.address, bob.address]);
        if (await tryOp(`EQ ${toPayee ? "payee" : "new"} ${amt}`, async () => (await F.eq(sys, alice, "send", [to, 0, amt, toPayee ? Dest.SAVED_PAYEE : Dest.NEW, ZERO32])).wait())) stats.eq++;
      } else if (r < 54) {
        const cand = rng.pick([dave.address, F.stranger(`wk/${seed}/a`), F.stranger(`wk/${seed}/b`), F.stranger(`wk/${seed}/${step}`)]);
        if (!payeeAddrs.includes(cand)) await tryOp(`save payee ${cand.slice(0, 8)}`, () => savePayee(cand));
      } else if (r < 68) {
        const cur = plain(await sys.policy.limitsOf(alice.address)).map(BigInt);
        const nu = cur.map((c, i) => {
          if (rng.chance(0.4)) return c;
          if (i === 4 && rng.chance(0.4)) return BigInt(rng.int(0, 3000)) * U; // total, low enough to bind sometimes
          return (c * BigInt(rng.int(0, 100))) / 100n;
        }).map((x, i) => (x > cur[i] ? cur[i] : x));
        await (await alice.c.setLimits(asLimits(nu), EMPTY)).wait();
        pending.length = 0; // a lowering voids every queued raise
        note(`lower limits ${nu.map((x) => x / U)}`);
      } else if (r < 76) {
        const cur = plain(await sys.policy.limitsOf(alice.address)).map(BigInt);
        const nu = cur.map((c, i) => (rng.chance(0.6) ? c + rng.below(MAX_LIMITS[i] - c + 1n) : c));
        if (nu.some((x, i) => x > cur[i])) {
          const h = F.held(sys, await (await F.eq(sys, alice, "setLimits", [asLimits(nu)])).wait());
          pending.push(h);
          note(`raise queued ${nu.map((x) => x / U)}`);
        }
      } else {
        const now = await kit.now();
        const choice = rng.int(0, 7);
        let target;
        if (choice === 0) target = now + rng.int(1, 1800);
        else if (choice === 1) target = (Math.floor(now / 3600) + 1) * 3600 + 20; // just past the next hour boundary
        else if (choice === 2) target = (Math.floor(now / 3600) + 1) * 3600 - 40; // just before it
        else if (choice === 3) target = (Math.floor(now / D) + 1) * D + 20; // just past the next day boundary
        else if (choice === 4) target = now + 25 * H + rng.int(0, 7200);
        else if (choice === 5) target = now + 49 * H; // raises become executable
        else if (choice === 6) target = now + rng.int(2, 8) * D;
        else target = now + 31 * D;
        target = Math.min(Math.max(safeLanding(target), now + 1), now + 40 * D);
        await jumpTo(target);
        note(`jump +${target - now}s`);
        for (const h of pending.splice(0)) {
          if (h.readyAt <= (await kit.now())) await tryOp("execute raise", async () => (await sys.accounts.connect(sys.keeper).execute(h.heldId, h.content)).wait());
          else pending.push(h);
        }
      }
      await probe(`seed ${seed} step ${step} (${log[log.length - 1] ?? "-"})`);
    }
    return log;
  }

  it("lens.wallet_key_today_matches_policy", async () => {
    await scripted();
    for (const seed of SEEDS) {
      try {
        await randomRun(seed);
      } catch (e) {
        e.message = `[KEEL seed ${seed}; replay with KEEL_FUZZ_SEED] ${e.message}`;
        throw e;
      }
    }
    console.log(`      probes ${stats.probes}: exact sends accepted ${stats.exact}, +1 base unit refused ${stats.plusOne}, strong-key sends ${stats.eq}`);
    console.log(`      binding window for new people: ${JSON.stringify(stats.newBinding)}; for payees: ${JSON.stringify(stats.payeeBinding)}`);
    expect(stats.exact).to.be.greaterThan(50);
    expect(stats.plusOne).to.be.greaterThan(50);
    expect(stats.newBinding.day).to.be.greaterThan(0);
    expect(stats.newBinding.month).to.be.greaterThan(0);
    expect(stats.newBinding.total + stats.payeeBinding.total).to.be.greaterThan(0);
  });
});

void H; void ethers;
