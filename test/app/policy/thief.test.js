"use strict";
// Randomized thief search against KeelPolicy (ARCHITECTURE 13). A seeded attacker drives every path the
// policy governs that its keys allow, through P12AccountsDriver standing in for KeelAccounts, for 31 simulated days:
// new-recipient sends (fUSD and fETH valued at max(spot, pO, high24), D10), saved-payee sends, save / remove payee,
// held sends with cancel and re-queue, executing matured items at their first second, limit lowering and raising,
// swaps with anchor loss, the E cancel quota, and probes the policy must refuse (SAVED_PAYEE to a non-payee, E with
// allowHold, raises without the raise flag). Times hug hour and day boundaries and land exactly 24 h, 25 h and 30 days
// after earlier successes. Every value that reaches a non-owner destination is recorded with its time; the test then
// checks EVERY closed sliding window ([s, s + 24 h] and [s, s + 30 d]) against the architecture's stated bound and
// prints the maximum the search reached.
//
// KEEL_FUZZ=long runs more seeds; KEEL_FUZZ_SEED=<int> changes the base seed.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { H, D, Dest, Auth, Kind, State, addr, deployPolicy } = require("./fixture");
const { makeRng, SEED } = require("../lib/prng");

const LONG = process.env.KEEL_FUZZ === "long";
const SEEDS = LONG ? 8 : 2;
const DAYS = 31;
const WAD = 10n ** 18n;
const BIG = 10n ** 30n;
const ALL = 10n ** 24n; // marker value for "the whole position" (a sheet move to the thief)

/** Max total over closed windows [s, s + win] (the maximum is attained by a window ending at an event). */
function maxWindow(events, win) {
  const ev = [...events].sort((a, b) => a.t - b.t);
  let best = 0n, at = null, sum = 0n, lo = 0;
  for (let i = 0; i < ev.length; i++) {
    sum += ev[i].v;
    while (ev[lo].t < ev[i].t - win) { sum -= ev[lo].v; lo++; }
    if (sum > best) { best = sum; at = [ev[i].t - win, ev[i].t]; }
  }
  return { best, at };
}
const sumIn = (events, a, b, closed) => events.filter((e) => e.t >= a && (closed ? e.t <= b : e.t < b)).reduce((s, e) => s + e.v, 0n);
const fmt = (v, U) => (Number((v * 1000n) / U) / 1000).toFixed(3);

async function runThief(scenario, seed) {
  const rng = makeRng(seed);
  const ctx = await deployPolicy();
  const P = ctx.policy, U = ctx.U;
  const both = scenario.startsWith("both");
  const noSafe = scenario === "both-nosafe"; // the owner opened without a safe account
  const V = addr("victim");
  await (await ctx.at(ctx.ledger, "mint", 0, V, BIG)).wait();
  await (await ctx.at(ctx.ledger, "mint", 1, V, BIG)).wait();

  // ---- open() (as KeelAccounts will do it: setSafe first if a safe account is given, then pin the limits), then
  // the owner's state before the theft: two active payees, a pending one
  if (!noSafe) await ctx.acc("setSafe", V, addr("owner-safe"), ethers.id("owner sheet tip"));
  await ctx.acc("setLimits", V, await P.limitsOf(V), false);
  const O = [addr("owner-payee-1"), addr("owner-payee-2"), addr("owner-payee-3")];
  for (const o of O.slice(0, 2)) await ctx.activePayee(V, o);
  const ownerPending = [ctx.held(await ctx.acc("queuePayee", V, O[2], ethers.ZeroHash)).heldId]; // activates after t0
  const colluding = new Set(scenario === "payee" ? [O[0]] : []);
  const isOwnerDest = (to) => O.includes(to) && !colluding.has(to);

  ctx.t += rng.int(0, 2 * H);
  const t0 = ctx.t;
  const end = t0 + DAYS * D;

  // ---- price of fETH (asset 1): fUSD base units per wei x 1e18 (= fUSD base units per ETH)
  let base = 3000n * U;
  const poHist = []; // {t, pO}
  const prices = () => {
    base = (base * BigInt(10_000 + rng.int(-150, 150))) / 10_000n;
    const spot = (base * BigInt(10_000 + rng.int(-300, 300))) / 10_000n;
    const pO = (base * BigInt(10_000 + rng.int(-100, 100))) / 10_000n;
    poHist.push({ t: ctx.t, pO });
    let high = pO;
    for (const h of poHist) if (h.t >= ctx.t - 25 * H && h.pO > high) high = h.pO;
    return { spot, pO, high };
  };
  const valueOf = (asset, amount, pr) => {
    if (asset === 0) return amount;
    let m = pr.spot > pr.pO ? pr.spot : pr.pO;
    if (pr.high > m) m = pr.high;
    return (amount * m + WAD - 1n) / WAD;
  };
  /** An (asset, amount) whose value is about `target` (sometimes just over). */
  const pickAmount = (target, pr) => {
    if (target <= 0n) target = 1n;
    const asset = rng.chance(0.4) ? 1 : 0;
    if (asset === 0) return { asset, amount: target };
    let m = pr.spot > pr.pO ? pr.spot : pr.pO;
    if (pr.high > m) m = pr.high;
    let amount = (target * WAD) / m; // floor: value <= target
    if (rng.chance(0.3)) amount += 1n + BigInt(rng.int(0, 1000)); // just over
    if (amount === 0n) amount = 1n;
    return { asset, amount };
  };
  const pickTarget = (left) => {
    const k = rng.int(0, 9);
    if (k <= 2) return left;
    if (k === 3) return left + 1n;
    if (k === 4) return left / 2n + 1n;
    if (k === 5) return 1n;
    if (k === 6) return BigInt(rng.int(1, 150)) * U;
    return left > 1n ? 1n + rng.below(left) : 1n;
  };

  const taken = []; // {t, v, how}
  const safeItemTimes = []; // readyAt of the thief's SET_SAFE items (time-generator landmarks)
  const okTimes = [];
  const pending = []; // thief's held sends {id, content, readyAt, expiresAt, value, to}
  const tPayees = []; // thief-saved payees {to, activeAt, heldId}
  const thief = [addr("thief-1"), addr("thief-2"), addr("thief-3")];
  const stats = { tries: 0, ok: 0, refusedProbe: 0 };
  let safeSet = true;

  const attempt = async (fn) => {
    stats.tries++;
    try {
      const r = await fn();
      stats.ok++;
      return r;
    } catch (e) {
      const m = String(e.message);
      if (!/LimitExceeded|NotSavedPayee|BadLimits|CancelQuotaUsed|HeldNotExecutable|PayeeExists|CannotCancel|BadDestination|NoSafeAccount|BadSheet/.test(m)) throw e;
      return undefined;
    }
  };
  const take = (ts, v, how) => { taken.push({ t: ts, v, how }); okTimes.push(ts); };

  // ---- the actions
  const actions = [];
  const add = (w, f) => actions.push({ w, f });
  // E: new recipient (internal, claimable, link)
  add(30, async () => {
    const al = await P.allowancesOf(V);
    const left = al.eNewDay < al.eNewMonth ? al.eNewDay : al.eNewMonth;
    const pr = prices();
    const { asset, amount } = pickAmount(pickTarget(left), pr);
    const v = valueOf(asset, amount, pr);
    const to = rng.pick(thief), ts = ctx.t;
    const r = await attempt(() => ctx.send(V, to, asset, amount, v, Dest.NEW, Auth.E, false));
    if (r) take(ts, v, "eNew");
  });
  // E with allowHold = true (KeelAccounts never passes it for E): must never be held
  add(4, async () => {
    const al = await P.allowancesOf(V);
    const v = al.eNewDay + BigInt(rng.int(1, 5000)) * U;
    const to = rng.pick(thief), ts = ctx.t;
    const r = await attempt(() => ctx.send(V, to, 0, v, v, Dest.NEW, Auth.E, true));
    if (r) take(ts, v, r.heldId > 0n ? "E-held!" : "eNew(allowHold)");
    else stats.refusedProbe++;
  });
  // E: saved payee (owner payees; counted only if colluding) and thief payees (both keys)
  add(10, async () => {
    const choices = [...O, ...tPayees.map((p) => p.to)];
    const to = rng.pick(choices);
    const al = await P.allowancesOf(V);
    const left = al.ePayeeDay < al.ePayeeMonth ? al.ePayeeDay : al.ePayeeMonth;
    const pr = prices();
    const { asset, amount } = pickAmount(pickTarget(left), pr);
    const v = valueOf(asset, amount, pr), ts = ctx.t;
    const r = await attempt(() => ctx.send(V, to, asset, amount, v, Dest.SAVED_PAYEE, Auth.E, false));
    if (r && !isOwnerDest(to)) take(ts, v, "ePayee");
  });
  // probe: SAVED_PAYEE asserted for the thief's own address
  add(3, async () => {
    const to = rng.pick(thief), ts = ctx.t;
    const v = BigInt(rng.int(1, 400)) * U;
    const by = both && rng.chance(0.5) ? Auth.EQ : Auth.E;
    const r = await attempt(() => ctx.send(V, to, 0, v, v, Dest.SAVED_PAYEE, by, by === Auth.EQ));
    if (r) take(ts, v, "assert-bypass!");
    else stats.refusedProbe++;
  });
  // E swap: notional and anchor loss (the loss is what the thief extracts)
  add(12, async () => {
    const al = await P.allowancesOf(V);
    const lossLeft = al.eLossDay < al.eLossMonth ? al.eLossDay : al.eLossMonth;
    const notional = BigInt(rng.int(0, 600)) * U;
    const loss = pickTarget(lossLeft);
    const ts = ctx.t;
    const r = await attempt(() => ctx.acc("recordSwap", V, notional, loss, Auth.E));
    if (r) take(ts, loss, "eLoss");
  });
  // greedy: take exactly what is left on every bucket these keys reach, one second apart
  add(both ? 10 : 14, async () => {
    const al = await P.allowancesOf(V);
    const pr = prices();
    const eLeft = al.eNewDay < al.eNewMonth ? al.eNewDay : al.eNewMonth;
    if (eLeft > 0n) {
      const { asset, amount } = pickAmount(eLeft, pr);
      const v = valueOf(asset, amount, pr), to = rng.pick(thief), ts = ctx.t;
      if (await attempt(() => ctx.send(V, to, asset, amount, v, Dest.NEW, Auth.E, false))) take(ts, v, "eNew");
    }
    const lLeft = al.eLossDay < al.eLossMonth ? al.eLossDay : al.eLossMonth;
    if (lLeft > 0n) {
      const ts = ctx.t;
      if (await attempt(() => ctx.acc("recordSwap", V, 0n, lLeft, Auth.E))) take(ts, lLeft, "eLoss");
    }
    const pLeft = al.ePayeeDay < al.ePayeeMonth ? al.ePayeeDay : al.ePayeeMonth;
    const payees = [...colluding, ...tPayees.map((p) => p.to)];
    if (pLeft > 0n && payees.length) {
      const to = rng.pick(payees), ts = ctx.t;
      if (await attempt(() => ctx.send(V, to, 0, pLeft, pLeft, Dest.SAVED_PAYEE, Auth.E, false))) take(ts, pLeft, "ePayee");
    }
    if (both && al.qStrangerDay > 0n) {
      const ts = ctx.t, q = al.qStrangerDay;
      if (rng.chance(0.5)) {
        if (await attempt(() => ctx.send(V, rng.pick(thief), 0, q, q, Dest.NEW, Auth.EQ, false))) take(ts, q, "qStranger");
      } else if (await attempt(() => ctx.acc("recordSwap", V, 0n, q, Auth.EQ))) take(ts, q, "eqLoss");
    }
  });
  // lower limits (instant, M): only some thieves do this (it only hurts them)
  const lowerer = rng.chance(0.3);
  add(lowerer ? 2 : 0, async () => {
    const cur = await P.limitsOf(V);
    const l = {};
    for (const k of ["eNewPerDayUsd", "ePayeePerDayUsd", "eSwapPerDayUsd", "eBorrowMaxUsd", "dailyTotalUsd"]) l[k] = rng.chance(0.5) ? cur[k] : (cur[k] * BigInt(rng.int(50, 100))) / 100n;
    await attempt(() => ctx.acc("setLimits", V, l, false));
  });
  // raise without the raise flag (what KeelAccounts passes for an empty signature): must be refused
  add(2, async () => {
    const cur = await P.limitsOf(V);
    const l = { eNewPerDayUsd: cur.eNewPerDayUsd + BigInt(rng.int(1, 400)) * U, ePayeePerDayUsd: cur.ePayeePerDayUsd, eSwapPerDayUsd: cur.eSwapPerDayUsd, eBorrowMaxUsd: cur.eBorrowMaxUsd, dailyTotalUsd: cur.dailyTotalUsd };
    const r = await attempt(() => ctx.acc("setLimits", V, l, false));
    if (!r) stats.refusedProbe++;
    else throw new Error("raise without the raise flag was accepted");
  });
  // E cancels (quota) of whatever is pending: the owner's items or the thief's own held sends
  add(2, async () => {
    const ids = [...ownerPending, ...pending.map((p) => p.id), ...tPayees.map((p) => p.heldId)];
    if (!ids.length) return;
    const id = rng.pick(ids);
    const r = await attempt(async () => (await ctx.at(ctx.driver, "cancelE", V, id)).wait());
    if (r) { const i = pending.findIndex((p) => p.id === id); if (i >= 0) pending.splice(i, 1); }
  });
  // remove a payee (M, shrink-only)
  add(1, async () => {
    const choices = [...O, ...tPayees.map((p) => p.to)];
    const to = rng.pick(choices);
    const r = await attempt(() => ctx.acc("removePayee", V, to));
    if (r) { const i = tPayees.findIndex((p) => p.to === to); if (i >= 0) tPayees.splice(i, 1); }
  });

  if (both) {
    // EQ: new recipient or unsaved withdrawal, instant within qStranger or held
    add(18, async () => {
      const al = await P.allowancesOf(V);
      const pr = prices();
      const { asset, amount } = pickAmount(rng.chance(0.5) ? pickTarget(al.qStrangerDay) : BigInt(rng.int(1, 6000)) * U, pr);
      const v = valueOf(asset, amount, pr), to = rng.pick(thief), ts = ctx.t;
      const allowHold = rng.chance(0.85);
      const r = await attempt(() => ctx.send(V, to, asset, amount, v, Dest.NEW, Auth.EQ, allowHold));
      if (!r) return;
      if (r.heldId > 0n) pending.push({ id: r.heldId, ...ctx.held(r.receipt), value: v, to, asset, amount });
      else take(ts, v, "qStranger");
    });
    // EQ swap into a pushed pool: anchor loss counts against qStranger (D12)
    add(6, async () => {
      const al = await P.allowancesOf(V);
      const loss = pickTarget(al.qStrangerDay), ts = ctx.t;
      const r = await attempt(() => ctx.acc("recordSwap", V, BigInt(rng.int(0, 100000)) * U, loss, Auth.EQ));
      if (r) take(ts, loss, "eqLoss");
    });
    // save a thief payee (EQ, 24 h)
    add(3, async () => {
      if (tPayees.length >= 6) return;
      const to = addr("thief-payee"), r = await attempt(() => ctx.acc("queuePayee", V, to, ethers.ZeroHash));
      if (r) { const h = ctx.held(r); tPayees.push({ to, activeAt: h.readyAt, heldId: h.heldId }); }
    });
    // EQ send to a thief payee (ramp 2,000/day for 7 days, then only the total)
    add(12, async () => {
      if (!tPayees.length) return;
      const p = rng.pick(tPayees);
      const left = await P.rampLeftOf(V, p.to);
      const pr = prices();
      const { asset, amount } = pickAmount(rng.chance(0.7) ? pickTarget(left) : BigInt(rng.int(1, 25000)) * U, pr);
      const v = valueOf(asset, amount, pr), ts = ctx.t;
      const r = await attempt(() => ctx.send(V, p.to, asset, amount, v, Dest.SAVED_PAYEE, Auth.EQ, true));
      if (r) take(ts, v, "eqPayee");
    });
    // execute a matured held send (the time generator often lands exactly on readyAt)
    add(10, async () => {
      if (!pending.length) return;
      const it = rng.pick(pending);
      const ts = ctx.t;
      const r = await attempt(() => ctx.execute(it.id, it.content));
      if (r) { take(ts, it.value, "held"); pending.splice(pending.indexOf(it), 1); }
    });
    // cancel (EQ, no quota) a held send and re-queue it at once
    add(3, async () => {
      if (!pending.length) return;
      const it = rng.pick(pending);
      const r = await attempt(() => ctx.acc("cancel", it.id, rng.pick([Auth.EQ, Auth.QR])));
      if (!r) return;
      pending.splice(pending.indexOf(it), 1);
      const r2 = await attempt(() => ctx.send(V, it.to, it.asset ?? 0, it.amount ?? it.value, it.value, Dest.NEW, Auth.EQ, true));
      if (r2 && r2.heldId > 0n) pending.push({ ...it, id: r2.heldId, ...ctx.held(r2.receipt) });
      else if (r2) take(ctx.t - 1, it.value, "requeue-instant");
    });
    // raise every limit to its hard maximum (48 h), and apply it when ready
    const raises = [];
    add(1, async () => {
      const r = await attempt(() => ctx.acc("setLimits", V, ctx.limits(500, 2_500, 5_000, 1_000, 250_000), true));
      if (r && ctx.held(r)) raises.push(ctx.held(r));
    });
    add(3, async () => {
      if (!raises.length) return;
      const it = rng.pick(raises);
      const r = await attempt(() => ctx.acc("consume", it.heldId, it.content));
      if (r) raises.splice(raises.indexOf(it), 1);
    });
    // take the sheet path: commit the thief's own safe account and tip (held: 72 h if none is set, 14 days to
    // replace), apply it when ready, then consume the thief's preimage (KeelAccounts.sheetMove would then move the
    // WHOLE position to the thief's safe account: recorded as ALL)
    const SHEET = ethers.toUtf8Bytes("KEEL/SHEET/v1");
    const pre = ethers.id("thief preimage " + seed);
    const thiefTip = ethers.keccak256(ethers.concat([SHEET, V, pre]));
    const safeItems = [];
    add(noSafe ? 3 : 1, async () => {
      const r = await attempt(() => ctx.acc("setSafe", V, addr("thief-safe"), thiefTip));
      if (!r) return;
      const h = ctx.held(r);
      if (!h) safeSet = false; // instant after open: must never happen
      else { safeItems.push(h); safeItemTimes.push(h.readyAt); }
    });
    add(noSafe ? 4 : 1, async () => {
      if (!safeItems.length) return;
      const it = rng.pick(safeItems);
      const r = await attempt(() => ctx.acc("consume", it.heldId, it.content));
      if (r) safeItems.splice(safeItems.indexOf(it), 1);
    });
    add(noSafe ? 4 : 1, async () => {
      const ts = ctx.t;
      const r = await attempt(() => ctx.acc("consumeSheet", V, pre));
      if (r) take(ts, ALL, "sheet");
    });
  }

  // ---- the time generator
  const nextTime = () => {
    const t = ctx.t;
    const soon = (xs) => xs.filter((x) => x >= t && x <= t + 2 * H); // landmarks in the next two hours
    const k = rng.int(0, 99);
    let cands = [];
    if (k < 40) return Math.min(end, t + rng.int(0, 90));
    if (k < 60) return Math.min(end, (Math.floor(t / H) + 1) * H + rng.pick([-1, 0, 0, 1]));
    if (k < 62) return Math.min(end, (Math.floor(t / D) + 1) * D + rng.pick([-1, 0, 1]));
    if (k < 72) cands = soon(okTimes.flatMap((x) => [x + 24 * H - 1, x + 24 * H, x + 24 * H + 1, x + 25 * H, x + 25 * H + 1]));
    else if (k < 75) cands = soon(okTimes.flatMap((x) => [x + 30 * D - 1, x + 30 * D, x + 30 * D + 1, x + 31 * D]));
    else if (k < 83) cands = soon(pending.flatMap((p) => [p.readyAt - 1, p.readyAt, p.readyAt, p.readyAt + 1, p.expiresAt]));
    else if (k < 86) cands = soon(tPayees.flatMap((p) => [p.activeAt - 1, p.activeAt, p.activeAt + 7 * D - 1, p.activeAt + 7 * D]));
    else if (k < 89) cands = soon(safeItemTimes.flatMap((x) => [x - 1, x, x + 1]));
    else return Math.min(end, t + rng.int(600, 2 * H));
    return cands.length ? rng.pick(cands) : Math.min(end, t + rng.int(0, 90));
  };

  const total = actions.reduce((s, a) => s + a.w, 0);
  let steps = 0;
  // opening (both keys, half the seeds): a held send queued in the first second, executed at its first second later
  if (both && rng.chance(0.5)) {
    const v = BigInt(rng.int(1, 20_000)) * U;
    // held first (instant-only path refused, so it is queued with allowHold), then the instant allowance
    const big = v + 1_000n * U;
    const r = await attempt(() => ctx.send(V, thief[1], 0, big, big, Dest.NEW, Auth.EQ, true));
    if (r && r.heldId > 0n) pending.push({ id: r.heldId, ...ctx.held(r.receipt), value: big, to: thief[1], asset: 0, amount: big });
    const al = await P.allowancesOf(V);
    if (al.qStrangerDay > 0n) await attempt(() => ctx.send(V, thief[0], 0, al.qStrangerDay, al.qStrangerDay, Dest.NEW, Auth.EQ, false)).then((r2) => r2 && take(ctx.t - 1, al.qStrangerDay, "qStranger"));
  }
  while (ctx.t < end && steps < (LONG ? 6000 : 2500)) {
    ctx.t = nextTime();
    let x = rng.int(0, total - 1);
    const a = actions.find((it) => (x -= it.w) < 0);
    await a.f();
    steps++;
  }

  const day = maxWindow(taken, D);
  const month = maxWindow(taken, 30 * D);
  // The stated bound is for the half-open window [t0, t0 + 24 h): holds and payee activation become usable at
  // exactly t0 + 24 h, which a closed window would also contain (reported separately as first24closed).
  const first24 = sumIn(taken, t0, t0 + D, false);
  const sheetAt = taken.filter((e) => e.how === "sheet").map((e) => e.t);
  const first24closed = sumIn(taken, t0, t0 + D, true);
  return { ctx, U, t0, taken, day, month, first24, first24closed, stats, steps, safeSet, sheetAt: sheetAt.length ? sheetAt[0] - t0 : null, simDays: (ctx.t - t0) / D };
}

function report(name, seed, r, dayBound, monthBound) {
  const U = r.U;
  const hows = {};
  for (const e of r.taken) hows[e.how] = (hows[e.how] ?? 0n) + e.v;
  console.log(`      [${name} seed ${seed}] ${r.steps} actions over ${r.simDays.toFixed(1)} days, ${r.stats.ok}/${r.stats.tries} accepted, ${r.stats.refusedProbe} probes refused`);
  console.log(`        max 24 h window ${fmt(r.day.best, U)}${dayBound ? " (bound " + fmt(dayBound, U) + ")" : ""}; max 30-day window ${fmt(r.month.best, U)}${monthBound ? " (bound " + fmt(monthBound, U) + ")" : ""}`);
  console.log(`        first 24 h [t0, t0+24h) ${fmt(r.first24, U)}; closed [t0, t0+24h] ${fmt(r.first24closed, U)}; by path: ${Object.entries(hows).map(([k, v]) => k + " " + fmt(v, U)).join(", ")}`);
}

describe("policy: randomized thief search", function () {
  this.timeout(3_600_000);

  it("policy.thief_search_wallet_key_110_day_550_month", async () => {
    for (let i = 0; i < SEEDS; i++) {
      const seed = SEED + 1000 + i;
      const r = await runThief("e", seed);
      report("wallet key only", seed, r, 110n * r.U, 550n * r.U);
      const bad = r.taken.filter((e) => e.how.endsWith("!"));
      expect(bad, `seed ${seed}: forbidden path succeeded`).to.deep.equal([]);
      expect(r.day.best, `seed ${seed}: 24 h window ${JSON.stringify(r.day.at)}`).to.be.lte(110n * r.U);
      expect(r.month.best, `seed ${seed}: 30-day window ${JSON.stringify(r.month.at)}`).to.be.lte(550n * r.U);
      expect(r.simDays).to.be.gte(DAYS - 0.01);
    }
  });

  it("policy.thief_search_colluding_payee_610_day_3050_month", async () => {
    for (let i = 0; i < SEEDS; i++) {
      const seed = SEED + 2000 + i;
      const r = await runThief("payee", seed);
      report("wallet key + colluding payee", seed, r, 610n * r.U, 3050n * r.U);
      expect(r.taken.filter((e) => e.how.endsWith("!")), `seed ${seed}`).to.deep.equal([]);
      expect(r.day.best, `seed ${seed}: 24 h window ${JSON.stringify(r.day.at)}`).to.be.lte(610n * r.U);
      expect(r.month.best, `seed ${seed}: 30-day window ${JSON.stringify(r.month.at)}`).to.be.lte(3050n * r.U);
    }
  });

  it("policy.thief_search_both_keys_first24h_le_1110", async () => {
    for (let i = 0; i < SEEDS; i++) {
      const seed = SEED + 3000 + i;
      const r = await runThief("both", seed);
      report("both keys", seed, r, null, null);
      expect(r.taken.filter((e) => e.how.endsWith("!")), `seed ${seed}`).to.deep.equal([]);
      expect(r.safeSet, "the owner's sheet was replaced instantly").to.equal(true);
      expect(r.first24, `seed ${seed}: first 24 h`).to.be.lte(1110n * r.U);
    }
  });

  it("policy.thief_search_both_keys_no_safe_account_first24h_le_1110", async () => {
    // The owner opened WITHOUT a safe account: the thief's sheet path (set his own safe account, apply, consume) is
    // searched too. Bound for [t0, t0 + 24 h) (half-open); the sheet can never be used before t0 + 72 h.
    for (let i = 0; i < SEEDS; i++) {
      const seed = SEED + 4000 + i;
      const r = await runThief("both-nosafe", seed);
      report("both keys, no safe account", seed, r, null, null);
      console.log(`        sheet path first succeeded at t0 + ${r.sheetAt === null ? "never" : (r.sheetAt / H).toFixed(2) + " h (nobody cancelled the SET_SAFE)"}`);
      expect(r.safeSet, "a safe account was set instantly after open").to.equal(true);
      expect(r.first24, `seed ${seed}: first 24 h`).to.be.lte(1110n * r.U);
      if (r.sheetAt !== null) expect(r.sheetAt).to.be.gte(72 * H);
    }
  });

  it("policy.both_keys_no_safe_account_sheet_path_held_72h_and_cancellable", async () => {
    // (ADV) Closes a hole reported while KeelPolicy was built (D28 overridden): after open() a first safe account is held
    // 72 h, so a thief with both keys cannot get the position out through the sheet path within 72 h, and the owner
    // or any guardian can cancel the pending SET_SAFE.
    const ctx = await deployPolicy();
    const P = ctx.policy;
    const V = addr("victim"), thiefSafe = addr("thief-safe");
    const SHEET = ethers.toUtf8Bytes("KEEL/SHEET/v1");
    const pre = ethers.id("thief preimage");
    const tip = ethers.keccak256(ethers.concat([SHEET, V, pre]));
    await ctx.acc("setLimits", V, await P.limitsOf(V), false); // open() without a safe account (limits pinned)
    const t0 = ctx.t;
    const h = ctx.held(await ctx.acc("setSafe", V, thiefSafe, tip)); // EQ: held, not instant
    expect(h.kind).to.equal(Kind.SET_SAFE);
    expect(h.readyAt - t0).to.equal(72 * H);
    expect((await P.sheetOf(V))[0]).to.equal(ethers.ZeroAddress);
    for (const dt of [1, H, 24 * H, 72 * H - 2]) {
      ctx.t = Math.max(ctx.t, t0 + dt);
      await expect(ctx.accTx("consumeSheet", V, pre), `+${dt}s`).to.be.revertedWithCustomError(P, "NoSafeAccount");
    }
    await expect(ctx.accTx("consume", h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable"); // t0 + 72 h - 1
    // the owner cancels (EQ / QR / E with quota), or any guardian
    await ctx.acc("cancel", h.heldId, Auth.EQ);
    ctx.t = h.readyAt + 1;
    await expect(ctx.accTx("consume", h.heldId, h.content)).to.be.revertedWithCustomError(P, "HeldNotExecutable");
    await expect(ctx.accTx("consumeSheet", V, pre)).to.be.revertedWithCustomError(P, "NoSafeAccount");
    const h2 = ctx.held(await ctx.acc("setSafe", V, thiefSafe, tip));
    await (await ctx.at(P.connect(ctx.guardians), "cancel", h2.heldId, Auth.G)).wait();
    const h3 = ctx.held(await ctx.acc("setSafe", V, thiefSafe, tip));
    await ctx.at(ctx.driver, "cancelE", V, h3.heldId);
    expect((await P.heldItem(h3.heldId)).state).to.equal(State.CANCELLED);
    // a re-queue restarts the 72 h; re-queuing cannot shorten it
    const h4 = ctx.held(await ctx.acc("setSafe", V, thiefSafe, tip));
    expect(h4.readyAt - (ctx.t - 1)).to.equal(72 * H);
    await expect(ctx.accTx("consumeSheet", V, pre)).to.be.revertedWithCustomError(P, "NoSafeAccount");
  });
});
