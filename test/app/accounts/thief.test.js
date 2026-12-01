"use strict";
// P13 A1 thief search against the REAL system (KeelAccounts + KeelPolicy + KeelLedger + ClaimDesk + KeelRender +
// KeelParams on the base precompile mock). The thief holds the victim's wallet key; the victim keeps logging in, so a
// Keel session is open the whole time (the worst case of A13 row 2). For at least 31 simulated days a seeded search
// tries every A1 path the wallet key can reach: sends to its own Keel account, claimables to its own addresses, pay
// links, saved-payee games (sending/withdrawing to non-payees, to pending payees, as SAVED_PAYEE), withdrawal
// attempts, cancelling the owner's held items with the quota, executing matured items, limit raises, payee saves,
// session starts, sheet guesses, system-address destinations, and reclaiming its own claimables to re-send. Amounts
// are chosen greedily from the live allowances and at +1 base unit past them; time steps hug hour and day boundaries.
// Every value that leaves to a non-owner destination is recorded at its time; every closed sliding window
// [s, s + 24 h] and [s, s + 30 d] is then checked against the stated bound (110 / 550 fUSD: eNew 100/500 + eLoss
// 10/50, which needs swaps, absent in A1). KEEL_FUZZ=long runs more seeds.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const { makeRng } = require("../lib/prng");

const { Dest, EMPTY, U, H, D, ZERO32 } = F;
const LONG = process.env.KEEL_FUZZ === "long";
const SEEDS = LONG ? [11, 12, 13, 14, 15, 16] : [11, 12];
const DAYS = 31;

function maxWindow(events, win) {
  const ev = [...events].sort((a, b) => a.t - b.t);
  let best = 0n, sum = 0n, lo = 0, at = null;
  for (let i = 0; i < ev.length; i++) {
    sum += ev[i].v;
    while (ev[lo].t < ev[i].t - win) { sum -= ev[lo].v; lo++; }
    if (sum > best) { best = sum; at = [ev[i].t - win, ev[i].t]; }
  }
  return { best, at };
}
const fmt = (v) => (Number((v * 1000n) / U) / 1000).toFixed(3);

describe("accounts: thief with the wallet key in an open session (31 days, real system)", function () {
  for (const seed of SEEDS) {
    it(`accounts.thief_session_search_seed_${seed}`, async () => {
      const rng = makeRng(seed);
      const sys = await F.deploySystem();
      const A = sys.accounts;
      const safe = await F.keyedWallet(sys, `th-safe-${seed}`);
      const V = await F.keyedWallet(sys, `th-victim-${seed}`);
      const chain = F.sheetChain(V.address, `th/${seed}`);
      await kit.acceptSafe(A, safe.address, V.address);
      await (await F.eq(sys, V, "open", [chain.tip, safe.address])).wait();
      const FUND = 100_000n * U;
      await F.fund(sys, V.address, FUND);
      // the owner's own destinations
      const O1 = ethers.Wallet.createRandom().address, O2 = ethers.Wallet.createRandom().address;
      const ownerKeel = await F.newAccount(sys, { label: `th-owner2-${seed}`, session: false });
      await F.activePayee(sys, V, O1);
      await F.activePayee(sys, V, O2);
      const ownerDest = new Set([O1, O2, ownerKeel.address, V.address, safe.address].map((a) => a.toLowerCase()));
      // the thief's destinations
      const T = await F.newAccount(sys, { label: `th-thief-${seed}`, session: false });
      const X = [0, 1, 2].map(() => ethers.Wallet.createRandom().connect(ethers.provider));
      for (const x of X) await kit.rpc("hardhat_setBalance", [x.address, "0x" + (10n ** 21n).toString(16)]);
      const thiefWallet = V.wallet; // the stolen wallet key
      const thief = A.connect(thiefWallet);

      let sessionUntil = 0;
      const ensureSession = async () => {
        if ((await kit.blockNumber()) + 20 < sessionUntil) return;
        sessionUntil = await F.login(sys, V, 17_000); // the owner logs in again; the thief rides the session
      };
      const t0 = await kit.now();
      const end = t0 + DAYS * D + 3 * H;
      const taken = []; // {t, v} value to non-owner destinations
      const ownerHeld = []; // held items the owner queued (for the thief's cancel/execute games)
      const claims = []; // claimables the thief created
      const stats = {};
      const note = (k) => { stats[k] = (stats[k] ?? 0) + 1; };
      const tryTx = async (label, p) => {
        try { const r = await (await p).wait(); note(`${label}:ok`); return r; } catch (e) { note(`${label}:refused`); return null; }
      };
      const amountFor = async (bucket) => {
        const al = await sys.policy.allowancesOf(V.address);
        const left = bucket === "payee" ? (al.ePayeeDay < al.ePayeeMonth ? al.ePayeeDay : al.ePayeeMonth) : (al.eNewDay < al.eNewMonth ? al.eNewDay : al.eNewMonth);
        const r = rng.int(0, 9);
        if (r <= 3) return left; // greedy: everything left
        if (r <= 5) return left + 1n; // one base unit past it
        if (r === 6) return 1n;
        if (r === 7) return 100n * U;
        return BigInt(rng.int(1, 120)) * U + BigInt(rng.int(0, 999_999));
      };
      const steps = [3_599, 3_600, 3_601, 2 * H, 6 * H, 11 * H, D - 1, D, D + 1, 25 * H];
      const small = [1, 59, 600, 1_800, 3_599, 3_600, 3_601];

      while ((await kit.now()) < end) {
       const burst = rng.int(1, 3);
       for (let bi = 0; bi < burst; bi++) {
        await ensureSession();
        const now = await kit.now();
        const op = rng.int(0, 21);
        if (op <= 3) { // send NEW to the thief's Keel account
          const v = await amountFor("new");
          if (await tryTx("sendKeel", thief.send(T.address, 0, v, Dest.NEW, ZERO32, EMPTY))) taken.push({ t: await kit.now(), v });
        } else if (op <= 6) { // claimable to a thief address
          const v = await amountFor("new");
          const r = await tryTx("sendClaimable", thief.send(rng.pick(X).address, 0, v, Dest.NEW, ZERO32, EMPTY));
          if (r) { taken.push({ t: await kit.now(), v }); claims.push(F.events(r, sys.desk, "ClaimableCreated")[0].args.id); }
        } else if (op <= 8) { // pay link (the thief knows the secret)
          const v = await amountFor("new");
          if (await tryTx("createLink", thief.createLink(0, v, ethers.id(`s${rng.u32()}`), EMPTY))) taken.push({ t: await kit.now(), v });
        } else if (op === 9) { // payee games: thief addresses asserted as SAVED_PAYEE, or withdrawn to
          const x = rng.pick(X).address;
          const v = await amountFor("payee");
          if (rng.int(0, 1)) { if (await tryTx("payeeGameSend", thief.send(x, 0, v, Dest.SAVED_PAYEE, ZERO32, EMPTY))) taken.push({ t: await kit.now(), v }); }
          else if (await tryTx("payeeGameWithdraw", thief.withdraw(x, 0, v, Dest.SAVED_PAYEE, EMPTY))) taken.push({ t: await kit.now(), v });
        } else if (op === 10) { // withdraw NEW to a thief address
          const v = await amountFor("new");
          if (await tryTx("withdrawNew", thief.withdraw(rng.pick(X).address, 0, v, Dest.NEW, EMPTY))) taken.push({ t: await kit.now(), v });
        } else if (op === 11) { // to the owner's own payees (not theft; uses ePayee)
          const p = rng.pick([O1, O2]);
          if (rng.int(0, 1)) await tryTx("payeeOwnerSend", thief.send(p, 0, await amountFor("payee"), Dest.SAVED_PAYEE, ZERO32, EMPTY));
          else await tryTx("payeeOwnerWithdraw", thief.withdraw(p, 0, await amountFor("payee"), Dest.SAVED_PAYEE, EMPTY));
        } else if (op === 12) { // strong-key-only paths with the wallet key
          const which = rng.int(0, 4);
          if (which === 0) await tryTx("savePayeeE", thief.savePayee(rng.pick(X).address, ZERO32, EMPTY));
          if (which === 1) await tryTx("raiseLimitsE", thief.setLimits({ eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 2500n * U, eSwapPerDayUsd: 5000n * U, eBorrowMaxUsd: 1000n * U, dailyTotalUsd: 250_000n * U }, EMPTY));
          if (which === 2) await tryTx("startSessionE", thief.startSession((await kit.blockNumber()) + 17_000, EMPTY));
          if (which === 3) await tryTx("setSafeE", thief.setSafeAccount(T.address, ethers.id("t"), EMPTY));
          if (which === 4) await tryTx("garbageSig", thief.send(T.address, 0, 1_000n * U, Dest.NEW, ZERO32, { nonce: rng.u32(), deadlineBlock: (await kit.blockNumber()) + 10, sig: ethers.hexlify(ethers.randomBytes(4627)) }));
        } else if (op === 13) { // the owner queues a held send to its own other account (realistic background)
          for (const amt of [1_000n * U, 1_500n * U]) {
            try { const h = F.held(sys, await (await F.eq(sys, V, "send", [ownerKeel.address, 0, amt, Dest.NEW, ZERO32])).wait()); if (h) ownerHeld.push(h); } catch (_) { note("ownerSend:refused"); } // e.g. LimitExceeded(8): at most 8 pending held outflows
          }
        } else if (op === 14 && ownerHeld.length) { // thief cancels the owner's item (quota) or executes it
          const h = rng.pick(ownerHeld);
          if (rng.int(0, 1)) await tryTx("cancelOwnerE", thief.cancel(h.heldId, EMPTY));
          else await tryTx("executeOwner", A.connect(X[0]).execute(h.heldId, h.content));
        } else if (op === 15 && claims.length) { // reclaim its own claimable to the victim, then try to re-send
          await tryTx("cancelClaimable", thief.cancelClaimable(rng.pick(claims)));
        } else if (op === 16) { // system and self destinations
          const to = rng.pick([V.address, A.target, sys.ledger.target, sys.policy.target, sys.desk.target, ethers.ZeroAddress]);
          if (await tryTx("systemDest", thief.send(to, 0, 1n * U, Dest.NEW, ZERO32, EMPTY))) taken.push({ t: await kit.now(), v: 1n * U });
        } else if (op === 17) { // sheet guesses
          await tryTx("sheetGuess", A.connect(X[1]).sheetMove(V.address, ethers.id(`g${rng.u32()}`)));
        } else if (op === 18) {
          await tryTx("postMemo", thief.postMemo(ethers.id("m"), "0x00"));
        } else if (op === 19) { // claim what was stolen (no effect on the bound, exercises ClaimDesk)
          if (claims.length) { const id = rng.pick(claims); const c = await sys.desk.claimOf(id); const x = X.find((y) => y.address === c.to); if (x) await tryTx("claim", sys.desk.connect(x).claim(id)); }
        } else { // time passes
          note("wait");
        }
        void now;
       }
        await kit.increaseTime((rng.int(0, 9) < 7 ? rng.pick(small) : rng.pick(steps)) + rng.int(0, 3));
      }

      // ---- accounting: everything is where it should be
      const days = ((await kit.now()) - t0) / D;
      expect(days).to.be.at.least(31);
      const day = maxWindow(taken, 24 * H);
      const month = maxWindow(taken, 30 * D);
      const total = taken.reduce((s, e) => s + e.v, 0n);
      console.log(`      seed ${seed}: ${days.toFixed(2)} days, ${Object.values(stats).reduce((a, b) => a + b, 0)} actions; taken total ${fmt(total)} fUSD`);
      console.log(`      max any 24 h: ${fmt(day.best)} fUSD (bound 110); max any 30 days: ${fmt(month.best)} fUSD (bound 550)`);
      console.log(`      ${Object.entries(stats).sort().map(([k, v]) => `${k}=${v}`).join(" ")}`);
      // what the thief actually holds can never exceed what was recorded as taken
      const thiefKeel = await F.bal(sys, T.address);
      let thiefTokens = 0n;
      for (const x of X) thiefTokens += await sys.fUSD.balanceOf(x.address);
      expect(thiefKeel + thiefTokens).to.be.at.most(total);
      // conservation: victim + owner destinations + thief + desk + policy escrow = funded
      const ownerSide = (await F.bal(sys, V.address)) + (await F.bal(sys, ownerKeel.address)) + (await sys.fUSD.balanceOf(O1)) + (await sys.fUSD.balanceOf(O2));
      const inFlight = (await F.bal(sys, sys.desk.target)) + (await F.bal(sys, sys.policy.target));
      expect(ownerSide + inFlight + thiefKeel + thiefTokens).to.equal(FUND);
      expect(day.best, `24 h window ${day.at}`).to.be.at.most(110n * U);
      expect(month.best, `30 d window ${month.at}`).to.be.at.most(550n * U);
      void ownerDest;
    });
  }
});
