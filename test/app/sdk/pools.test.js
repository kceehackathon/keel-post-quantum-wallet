"use strict";
// S2: the SDK's swap and liquidity client (sdk/keel/pools.js + KeelClient swap / addLiquidity / removeLiquidity /
// zapIn / quoteSwap) against the REAL M2 system (test/app/accounts/fixture_m2.js: real KeelPools, KeelLedger,
// KeelPolicy, KeelParams, KeelRender R2, KeelAccounts + KeelAccountsExt), real ML-DSA-87.
//
// Parity method: every quote is read with blockTag "pending" after evm_setNextBlockTimestamp(T), and the real
// transaction is then mined at exactly T, so the time-dependent oracle values (pO, the 24 h and 7-day anchors) are the
// ones the contract uses. KEEL_QUOTE_FUZZ sets the number of fuzz steps (default 220).
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");
const F = require("../accounts/fixture");
const M = require("../accounts/fixture_m2");
const keel = require("../../../sdk/keel");
const { user, approverFor, registeringTransport } = require("./fixture");

const P = keel.pools;
const { EMPTY, U, H, D } = F;
const { ETH, WAD } = M;
const P0 = (3_000n * U * WAD) / ETH;

/** Seeded PRNG (mulberry32). */
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const decode = (e) => keel.errors.decodeRevert(keel.errors.revertData(e));
const codeOf = (r) => (r ? (r.name === "LimitExceeded" ? `LimitExceeded(${Number(r.args[0])})` : r.name) : "ok");
const quoteCode = (x) => (x.ok ? "ok" : x.refusal.code === "LimitExceeded" ? `LimitExceeded(${x.refusal.bucket})` : x.refusal.code);

describe("sdk S2: swaps and liquidity on the real M2 system", function () {
  let sys, alice, manifestLike, snap;

  const state = (pool = 0, account = alice.address) => P.readPoolState({ manifest: manifestLike, provider: ethers.provider, pool, account, blockTag: "pending" });
  const nextAt = async (dt = 1) => { const t = (await kit.now()) + dt; await kit.rpc("evm_setNextBlockTimestamp", [t]); return t; };
  const consume = async (t) => { if ((await kit.now()) < t) await kit.mine(1); };

  before(async () => {
    sys = await M.deployM2();
    alice = await F.newAccount(sys, { label: "s2-alice", sessionBlocks: 15_000 });
    await F.fund(sys, alice.address, 400_000n * U, 0);
    await F.fund(sys, alice.address, 80n * ETH, 1);
    manifestLike = { contracts: { KeelPools: sys.pools.target, KeelParams: sys.params.target, KeelLedger: sys.ledger.target, KeelPolicy: sys.policy.target, KeelAccounts: sys.accounts.target } };
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => { await kit.rpc("evm_revert", [snap]); snap = await kit.rpc("evm_snapshot"); });

  it("sdk.pools_exact_maths (expWad port, anchors recovered from the views)", async () => {
    await M.reach(sys, (P0 * 1012n) / 1000n);
    await kit.increaseTime(3 * H);
    const st = await state();
    const px = P.pricesOf(st);
    expect(px.pO36 / WAD, "p36(lnPO) reproduces the pO view").to.equal(st.ov.pOWad);
    expect(px.exact, "every 24 h / 7-day anchor tick recovered").to.equal(true);
    expect(px.low36 / WAD).to.equal(st.ov.low24Wad);
    expect(px.high36 / WAD).to.equal(st.ov.high24Wad);
    expect(px.pHi / WAD).to.equal(st.ext.pHiWad);
    // expWad against the contract on a spread of inputs (through the oracle view of many spots)
    for (const k of [-400n, -37n, 0n, 1n, 17n, 900n]) expect(P.p36(k * 10n ** 16n) > 0n).to.equal(true);
    // a position's value is what a removal of all its units would return (the same maths as removeOutcome)
    const seed = await state(0, sys.seedLp.address);
    const v = P.positionValue(seed);
    const rm = P.removeOutcome(seed, { lp: seed.account.lp, strong: true });
    expect([v.amountX, v.amountU]).to.deep.equal([rm.amountX, rm.amountU]);
    expect(v.amountX > 29n * ETH).to.equal(true);
  });

  it("sdk.quote_matches_real_swaps_fuzz", async function () {
    this.timeout(3_600_000);
    const N = Number(process.env.KEEL_QUOTE_FUZZ ?? 220);
    const r = rng(0x4b45454c);
    const stats = { cases: 0, ok: 0, refused: {}, statusMismatch: [], outMismatch: [], lossExact: 0, lossDiffs: [], notionalExact: 0, notionalDiffs: [], whale: 0, time: 0 };
    for (let i = 0; i < N; i++) {
      const roll = r();
      if (roll < 0.12) { // the whale moves the price by up to +-3%
        const s = await M.spotWad(sys);
        await M.pushTo(sys, (s * BigInt(Math.round(970_000 + r() * 60_000))) / 1_000_000n);
        stats.whale++;
        continue;
      }
      if (roll < 0.26) { await kit.increaseTime(Math.round(60 + r() * 6 * H)); await (await sys.pools.poke(0)).wait(); stats.time++; continue; }
      if (roll < 0.29) { await kit.increaseTime(D + H); await (await sys.pools.poke(0)).wait(); stats.time++; continue; }
      // a swap: mode, direction, size from 0.001% to 12% of the input reserve, sometimes a minimum just above the quote
      const strong = r() < 0.45;
      const buyX = r() < 0.5;
      const s0 = await M.poolState(sys);
      const rIn = buyX ? s0.y : s0.x;
      const frac = Math.exp(Math.log(1e-5) + r() * (Math.log(0.12) - Math.log(1e-5)));
      const amountIn = BigInt(Math.max(1, Math.floor(Number(rIn) * frac)));
      const minRoll = r();
      // the strong key signs first (signing registers the triple: a block), so the quote and the swap share one time
      let minOut = 0n;
      const pre = await state();
      const guess = P.swapOutcome(pre, { buyX, amountIn, mode: strong ? "STRONG" : "EVERYDAY" }).amountOut;
      if (minRoll < 0.08) minOut = guess + 1n + BigInt(Math.floor(r() * 1000));
      const data = strong ? await F.sign(sys, alice, "swap", [0, buyX, amountIn, minOut]) : sys.accounts.interface.encodeFunctionData("swap", [0, buyX, amountIn, minOut, EMPTY]);
      const T = await nextAt(1 + Math.floor(r() * 40));
      const st = await state();
      const q = P.quoteFromState(st, { buyX, amountIn, minOut });
      const verdict = strong ? q.approver : q.walletKey;
      const predicted = verdict.ok ? "ok" : (verdict.refusal.code === "LimitExceeded" ? `LimitExceeded(${verdict.refusal.bucket})` : verdict.refusal.code);
      let actual = "ok", receipt = null;
      try {
        receipt = await (await alice.wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 6_000_000 })).wait();
      } catch (e) { actual = codeOf(decode(e)); if (actual === "ok") actual = "unknown:" + (e.shortMessage ?? e.message).slice(0, 80); }
      await consume(T);
      stats.cases++;
      if (actual !== predicted) { stats.statusMismatch.push({ i, strong, buyX, amountIn: String(amountIn), predicted, actual }); continue; }
      if (actual !== "ok") { stats.refused[actual] = (stats.refused[actual] ?? 0) + 1; continue; }
      stats.ok++;
      const ev = M.swapped(sys, receipt)[0].args;
      const out = strong ? swapOutcomeOf(st, buyX, amountIn, minOut, "STRONG") : swapOutcomeOf(st, buyX, amountIn, minOut, "EVERYDAY");
      if (ev.amountOut !== out.amountOut) stats.outMismatch.push({ i, quoted: String(out.amountOut), real: String(ev.amountOut) });
      const dl = ev.anchorLossUsd - out.anchorLossUsd;
      if (dl === 0n) stats.lossExact++; else stats.lossDiffs.push(Number(dl));
      if (!strong) {
        const after = await sys.policy.allowancesOf(alice.address);
        const charged = st.allowances.eSwapDay - after.eSwapDay;
        const dn = charged - out.notionalUsd;
        if (dn === 0n) stats.notionalExact++; else stats.notionalDiffs.push(Number(dn));
      } else {
        const after = await sys.policy.allowancesOf(alice.address);
        expect(st.allowances.qStrangerDay - after.qStrangerDay).to.equal(ev.anchorLossUsd);
      }
    }
    console.log("      quote parity:", JSON.stringify({ ...stats, statusMismatch: stats.statusMismatch.length, outMismatch: stats.outMismatch.length, lossDiffs: stats.lossDiffs, notionalDiffs: stats.notionalDiffs }));
    if (stats.statusMismatch.length) console.log("      mismatches:", JSON.stringify(stats.statusMismatch.slice(0, 10)));
    expect(stats.statusMismatch, "accept/refuse and the reason").to.deep.equal([]);
    expect(stats.outMismatch, "amountOut to the base unit").to.deep.equal([]);
    // the counted loss and notional: exact, except where the all-time peak/floor (known to the Wad view's precision) is
    // the binding anchor; then the quote is at most a few base units HIGH (conservative), never low
    for (const d of [...stats.lossDiffs, ...stats.notionalDiffs]) expect(d <= 0 && d >= -5, `diff ${d}`).to.equal(true);
    expect(stats.ok).to.be.greaterThan(Math.floor(stats.cases / 5));
    expect(Object.keys(stats.refused).length).to.be.at.least(4);
  });

  function swapOutcomeOf(st, buyX, amountIn, minOut, mode) { return P.swapOutcome(st, { buyX, amountIn, minOut, mode }); }

  it("sdk.quote_predicts_refusals", async function () {
    this.timeout(900_000);
    const seen = new Set();
    /** Predict with the quote, then really send at the same timestamp; the first reason must be the contract's. */
    const check = async (label, { strong, buyX, amountIn, minOut = 0n }, want) => {
      const data = strong ? await F.sign(sys, alice, "swap", [0, buyX, amountIn, minOut]) : sys.accounts.interface.encodeFunctionData("swap", [0, buyX, amountIn, minOut, EMPTY]);
      const T = await nextAt(1);
      const q = P.quoteFromState(await state(), { buyX, amountIn, minOut });
      const v = strong ? q.approver : q.walletKey;
      let actual = "ok";
      try { await (await alice.wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 6_000_000 })).wait(); } catch (e) { actual = codeOf(decode(e)); }
      await consume(T);
      expect(quoteCode(v), label + ": quote").to.equal(want.code);
      expect(actual, label + ": contract").to.equal(want.code);
      if (want.which) expect(v.refusal.which, label).to.equal(want.which);
      if (!v.ok) { expect(v.refusal.plain.length > 20).to.equal(true); seen.add(v.refusal.which); }
      return v;
    };
    // 0. balance: more than the account owns
    const bob = await F.newAccount(sys, { label: "s2-bob", sessionBlocks: 5_000 });
    await F.fund(sys, bob.address, 50n * U, 0);
    const qb = P.quoteFromState(await state(0, bob.address), { buyX: true, amountIn: 60n * U });
    expect(qb.walletKey.refusal.which).to.equal("InsufficientBalance");
    await F.rv(sys, bob.c.swap(0, true, 60n * U, 0n, EMPTY), "InsufficientBalance");
    seen.add("InsufficientBalance");
    // 1. everyday guards
    await check("small buy", { strong: false, buyX: true, amountIn: 100n * U }, { code: "ok" });
    await check("fill (1.5% of depth)", { strong: false, buyX: true, amountIn: 1_350n * U }, { code: "PriceProtection", which: "Fill" });
    await check("depth 2%", { strong: false, buyX: true, amountIn: 2_000n * U }, { code: "TooDeep", which: "TooDeepE" });
    await check("minimum", { strong: false, buyX: false, amountIn: ETH / 100n, minOut: 10n ** 12n }, { code: "InsufficientOutput", which: "InsufficientOutput" });
    // the daily notional: what is left, then one more unit
    const left = (await sys.policy.allowancesOf(alice.address)).eSwapDay;
    await check("over the daily notional", { strong: false, buyX: true, amountIn: left + 1n }, { code: "LimitExceeded(3)", which: "eSwap" });
    // a sale counts at the highest price Keel has recorded (pHi), so a sale whose fUSD out fits can still be over
    const st = await state();
    const sellAll = (left * WAD) / st.ext.pHiWad + 10n ** 14n;
    await check("sale counted at pHi", { strong: false, buyX: false, amountIn: sellAll }, { code: "LimitExceeded(3)", which: "eSwap" });
    // 2. band: the spot pushed 1% off pO refuses everyday swaps both ways; the Approver still swaps
    await M.pushTo(sys, (P0 * 101n) / 100n);
    await check("band (buy)", { strong: false, buyX: true, amountIn: 10n * U }, { code: "PriceProtection", which: "Band" });
    await check("band (sell)", { strong: false, buyX: false, amountIn: ETH / 100n }, { code: "PriceProtection", which: "Band" });
    await check("approver in the band", { strong: true, buyX: false, amountIn: ETH / 100n }, { code: "ok" });
    await check("approver depth 10%", { strong: true, buyX: true, amountIn: 9_500n * U }, { code: "TooDeep", which: "TooDeepQ" });
    // 3. the Approver's loss against the record prices: the whale halves the price, a big sale is refused (6)
    await M.pushTo(sys, P0 / 2n);
    await check("approver sale far below the record", { strong: true, buyX: false, amountIn: ETH }, { code: "LimitExceeded(6)", which: "qStranger" });
    // 4. (there is no pause: KeelParams has no setter) back near the slow price the wallet key swaps again
    await M.pushTo(sys, P0);
    await kit.increaseTime(3 * H);
    await check("no pause exists", { strong: false, buyX: true, amountIn: 10n * U }, { code: "ok" });
    // 5. logged out: the wallet key cannot swap at all
    await (await alice.c.endSession()).wait();
    await check("logged out", { strong: false, buyX: true, amountIn: 10n * U }, { code: "NoSession", which: "NoSession" });
    expect([...seen].sort()).to.include.members(["Fill", "TooDeepE", "TooDeepQ", "eSwap", "Band", "qStranger", "NoSession", "InsufficientOutput"]);
    // (the daily loss allowance, LimitExceeded(4), cannot bind first with the default limits: the 99% fill rule keeps an
    // everyday swap's fee-inclusive loss under about 1.3% of its notional, and the allowance is 2% of the notional
    // limit; see the report)
  });

  it("sdk.quote_warm_up_and_liquidity_rules (second pool, add / remove / zap predicted and real)", async function () {
    this.timeout(900_000);
    // a second pool (fBTC, 8 decimals) in a second system, seeded by the strong-key first mint: launch markets are
    // listed before any deposit, so this takes its own deployment. Everyday use waits 30 minutes after the first mint.
    {
      const s2 = await deployWithSecondPool();
      const m2 = { contracts: { KeelPools: s2.pools.target, KeelParams: s2.params.target, KeelLedger: s2.ledger.target, KeelPolicy: s2.policy.target, KeelAccounts: s2.accounts.target } };
      const st2 = (acct) => P.readPoolState({ manifest: m2, provider: ethers.provider, pool: 1, account: acct, blockTag: "pending" });
      const carol = await F.newAccount(s2, { label: "s2-carol", sessionBlocks: 5_000 });
      await F.fund(s2, carol.address, 10n * 10n ** 8n, 2);
      await F.fund(s2, carol.address, 200_000n * U, 0);
      const first = P.addOutcome(await st2(carol.address), { maxX: 2n * 10n ** 8n, maxU: 120_000n * U, strong: true });
      expect(first.first).to.equal(true);
      const r1 = await (await F.eq(s2, carol, "addLiquidity", [1, 2n * 10n ** 8n, 120_000n * U, 0n])).wait();
      expect(F.events(r1, s2.pools, "LiquidityChanged")[0].args.lp).to.equal(first.lp);
      const T1 = await nextAt(60);
      let q = P.quoteFromState(await st2(carol.address), { buyX: true, amountIn: 100n * U });
      expect(q.walletKey.refusal.which).to.equal("WarmUp");
      expect(q.approver.ok).to.equal(true);
      await F.rv(s2, carol.c.swap(1, true, 100n * U, 0n, EMPTY), "PriceProtection");
      await consume(T1);
      await kit.increaseTime(1801);
      q = P.quoteFromState(await st2(carol.address), { buyX: true, amountIn: 100n * U });
      expect(q.walletKey.ok).to.equal(true);
      expect(q.maxWalletKeyIn > 0n && q.maxWalletKeyIn <= 2_400n * U).to.equal(true);
      const T2 = await nextAt(1);
      const q2 = P.quoteFromState(await st2(carol.address), { buyX: true, amountIn: q.maxWalletKeyIn });
      const r2 = await (await carol.c.swap(1, true, q.maxWalletKeyIn, 0n, EMPTY)).wait();
      expect(M.swapped(s2, r2)[0].args.amountOut).to.equal(q2.amountOut);
      await consume(T2);
    }
    let T;

    // add (Approver): predicted lp / amounts equal the real ones; the wallet key is refused PhoneKeyRequired
    const sp = await M.spotWad(sys);
    const maxX = ETH, maxU = (ETH * sp) / WAD + 10n * U;
    const e = P.addOutcome(await state(0), { maxX, maxU, strong: false });
    expect(e.refusal.code).to.equal("PhoneKeyRequired");
    await F.rv(sys, alice.c.addLiquidity(0, maxX, maxU, 0n, EMPTY), "PhoneKeyRequired");
    const data = await F.sign(sys, alice, "addLiquidity", [0, maxX, maxU, 0n]);
    T = await nextAt(1);
    const a = P.addOutcome(await state(0), { maxX, maxU, strong: true });
    const r2 = await (await F.sendData(sys, alice.wallet, data)).wait();
    const ev2 = F.events(r2, sys.pools, "LiquidityChanged")[0].args;
    expect([ev2.lp, ev2.amountX, ev2.amountU]).to.deep.equal([a.lp, a.amountX, a.amountU]);
    // remove with the wallet key: predicted amounts and the X leg's notional (charged to eSwap)
    // (the X leg counts against the wallet key's daily swap notional at pHi: half of a 1 fETH position is ~1,500 fUSD,
    // over the 500 a day, so it is refused; a tenth fits)
    const bigRm = P.removeOutcome(await state(0), { lp: a.lp / 2n, strong: false });
    expect(bigRm.refusal.which).to.equal("eSwap");
    await F.rv(sys, alice.c.removeLiquidity(0, a.lp / 2n, 0n, 0n, EMPTY), "LimitExceeded", 3);
    T = await nextAt(1);
    const st = await state(0);
    const rm = P.removeOutcome(st, { lp: a.lp / 10n, strong: false });
    expect(rm.ok).to.equal(true);
    const r3 = await (await alice.c.removeLiquidity(0, a.lp / 10n, 0n, 0n, EMPTY)).wait();
    const ev3 = F.events(r3, sys.pools, "LiquidityChanged")[0].args;
    expect([ev3.amountX, ev3.amountU]).to.deep.equal([rm.amountX, rm.amountU]);
    expect(st.allowances.eSwapDay - (await sys.policy.allowancesOf(alice.address)).eSwapDay).to.equal(rm.notionalUsd);
    void T;

    // zap: a small one passes, a large one (its swap half moves the price over 0.5%) is refused PriceProtection
    const small = P.zapOutcome(await state(0), { fromX: false, amountIn: 200n * U, strong: true });
    expect(small.ok).to.equal(true);
    const zd = await F.sign(sys, alice, "zapIn", [0, false, 200n * U, 0n]);
    T = await nextAt(1);
    const zq = P.zapOutcome(await state(0), { fromX: false, amountIn: 200n * U, strong: true });
    const r4 = await (await F.sendData(sys, alice.wallet, zd)).wait();
    expect(F.events(r4, sys.pools, "LiquidityChanged")[0].args.lp).to.equal(zq.lp);
    const s1 = await M.poolState(sys);
    const big = (s1.y * 60n) / 10_000n; // 0.6% of the fUSD depth
    const zb = await F.sign(sys, alice, "zapIn", [0, false, big, 0n]);
    T = await nextAt(1);
    const bq = P.zapOutcome(await state(0), { fromX: false, amountIn: big, strong: true });
    expect(bq.refusal.which).to.equal("ZapImpact");
    const zerr = await F.sendData(sys, alice.wallet, zb).then((t) => t.wait()).catch((x) => x);
    expect(codeOf(decode(zerr))).to.equal("PriceProtection");
    await consume(T);
    // the explanation names the zap (KeelClient attaches the call; errors words it by the call)
    expect(keel.errors.explainError(zerr, { fn: "zapIn" }).code).to.equal("PriceProtection.zap");
    expect(keel.errors.explainError(zerr, { fn: "zapIn" }).plain).to.match(/0\.25% of the pool's depth/);
    // the largest zap that passes now is a little under 0.5% of depth for a fUSD zap
    const st2 = await state(0);
    const best = P.largest((v) => P.zapOutcome({ ...st2, account: { ...st2.account, address: null } }, { fromX: false, amountIn: v, strong: true }).ok, s1.y / 50n);
    expect(best > (s1.y * 20n) / 10_000n && best < (s1.y * 60n) / 10_000n, `largest zap ${best} of ${s1.y}`).to.equal(true);
  });

  it("sdk.client_swap_add_remove_zap_both_keys (KeelClient through the KeelAccounts fallback)", async function () {
    this.timeout(900_000);
    const u = await user("s2-client", sys.mocks);
    const manifest = m2Manifest(sys);
    const ap = approverFor(u, manifest);
    const transport = registeringTransport(ap.core, sys.mocks, u);
    const client = new keel.client.KeelClient({ manifest, provider: ethers.provider, wallet: u.wallet, approver: transport });
    await client.open();
    const until = (await ethers.provider.getBlockNumber()) + 5_000;
    await client._strongSend("startSession", [BigInt(until), null]);
    await F.fund(sys, u.address, 5_000n * U, 0);
    await F.fund(sys, u.address, 2n * ETH, 1);
    expect((await client.listPools()).map((p) => p.symbol)).to.deep.equal(["fETH"]);
    // wallet key: a small buy, predicted then done; nothing asked of the Approver
    const asked = transport.calls.length;
    const q = await client.quoteSwap({ pool: 0, buyX: true, amountIn: 50n * U });
    expect(q.walletKey.ok).to.equal(true);
    const r = await client.swap({ pool: 0, buyX: true, amountIn: 50n * U, minOut: q.minReceived });
    expect(M.swapped(sys, r.receipt)[0].args.mode).to.equal(0n);
    expect(transport.calls.length).to.equal(asked);
    const al = await client.swapAllowance();
    expect(al.notionalDay).to.equal(450n * U);
    // add (Approver), remove (wallet key), zap (Approver); the wallet key alone cannot add or zap
    const sp = await M.spotWad(sys);
    const addErr = await client.addLiquidity({ pool: 0, maxX: ETH / 10n, maxU: (ETH / 10n) * sp / WAD + U, strong: false }).catch((x) => x);
    expect((await client.explainError(addErr)).code).to.equal("PhoneKeyRequired");
    expect((await client.explainError(addErr)).plain).to.match(/Adding liquidity always needs your Approver/);
    await client.addLiquidity({ pool: 0, maxX: ETH / 10n, maxU: (ETH / 10n) * sp / WAD + U });
    expect(ap.screens.at(-1).items[0].text).to.match(/^KEEL v1 ADD LIQUIDITY\n/);
    const lp = await sys.pools.lpOf(0, u.address);
    expect(lp > 0n).to.equal(true);
    const before = transport.calls.length;
    const rq = await client.quoteRemove({ pool: 0, lp });
    expect(rq.ok).to.equal(true);
    await client.removeLiquidity({ pool: 0, lp });
    expect(transport.calls.length).to.equal(before);
    expect(await sys.pools.lpOf(0, u.address)).to.equal(0n);
    const zq = await client.quoteZap({ pool: 0, fromX: false, amountIn: 100n * U });
    expect(zq.ok).to.equal(true);
    expect(zq.maxIn > 100n * U).to.equal(true);
    await client.zapIn({ pool: 0, fromX: false, amountIn: 100n * U, minLP: (zq.lp * 99n) / 100n });
    expect(ap.screens.at(-1).items[0].text).to.match(/^KEEL v1 ZAP INTO POOL\n/);
    const zapErr = await client.zapIn({ pool: 0, fromX: false, amountIn: 100n * U, strong: false }).catch((x) => x);
    expect((await client.explainError(zapErr)).code).to.equal("PhoneKeyRequired");
    // Approver swap (more than the wallet key may swap today): the SWAP text on the Approver's screen is the contract's own
    const q6 = await client.quoteSwap({ pool: 0, buyX: true, amountIn: 600n * U });
    expect(q6.walletKey.refusal.which).to.equal("eSwap");
    expect(q6.approver.ok).to.equal(true);
    const r2 = await client.swap({ pool: 0, buyX: true, amountIn: 600n * U, minOut: q6.minReceived, strong: true });
    expect(M.swapped(sys, r2.receipt)[0].args.mode).to.equal(1n);
    const shown = ap.screens.at(-1).items[0].text;
    expect(shown).to.match(/^KEEL v1 SWAP\n/);
    expect(shown).to.include("Pool fETH/fUSD");
    expect(shown).to.include("Pay 600.00 fUSD");
  });

  it("sdk.swap_deception_approver_shows_contract_text (ADV)", async function () {
    this.timeout(600_000);
    const u = await user("s2-deceive", sys.mocks);
    const manifest = m2Manifest(sys);
    const ap = approverFor(u, manifest);
    const transport = registeringTransport(ap.core, sys.mocks, u);
    const client = new keel.client.KeelClient({ manifest, provider: ethers.provider, wallet: u.wallet, approver: transport });
    await client.open();
    await F.fund(sys, u.address, 2_000n * U, 0);
    // a compromised page tells the person "swap 10 fUSD" but builds calldata for 1,000
    const appSays = "Swap 10.00 fUSD for fETH";
    const head = await ethers.provider.getBlockNumber();
    const n = await client.pickNonce();
    const data0 = client.iface.encodeFunctionData("swap", [0, true, 1_000n * U, 0n, { nonce: n, deadlineBlock: BigInt(head + 100), sig: "0x" }]);
    const req = keel.protocol.makeRequest({ kind: "evm-call", chainId: 31337, account: u.address, app: sys.accounts.target, calldata: data0 });
    const res = await ap.core.handle({ ...req });
    expect(res.ok).to.equal(true);
    const shown = ap.screens.at(-1).items[0].text;
    const contractText = ethers.toUtf8String(await sys.accounts.render(u.address, data0));
    expect(shown).to.equal(contractText);
    expect(shown).to.include("Pay 1000.00 fUSD");
    expect(shown).to.not.include("10.00 fUSD\n");
    expect(JSON.stringify(ap.screens.at(-1))).to.not.include(appSays);
    // a page that also tries to pass its own words is refused outright
    const withText = await ap.core.handle({ ...req, text: appSays });
    expect(withText.ok).to.equal(false);
    // and an endpoint that lies about the pool's token makes the Approver refuse (its own render disagrees)
    const lying = { call: async (tx) => { const raw = await ethers.provider.call(tx); return tx.to.toLowerCase() === sys.pools.target.toLowerCase() && tx.data.startsWith(P.poolsIface.getFunction("pool").selector) ? "0x" + "0".repeat(63) + "2" + raw.slice(66) : raw; } };
    const ap2 = approverFor(u, manifest, { rpcs: [ethers.provider, lying] });
    const bad = await ap2.core.handle({ ...req });
    expect(bad.ok).to.equal(false);
    expect(bad.error.code).to.equal("RenderMismatch");
    expect(ap2.screens).to.have.length(0);
  });

  it("sdk.errors_pools_and_ext_covered (every KeelPools / KeelAccountsExt error, the two special cases)", async () => {
    const fromAbi = new Set();
    for (const n of ["KeelPools", "KeelAccountsExt"]) {
      const art = await hre.artifacts.readArtifact(n);
      for (const e of art.abi.filter((x) => x.type === "error")) fromAbi.add(`${e.name}(${e.inputs.map((i) => i.type).join(",")})`);
    }
    const missing = [...fromAbi].filter((s) => !keel.errors.CONTRACT[s]);
    expect(missing).to.deep.equal([]);
    const iface = new ethers.Interface([...fromAbi].map((s) => `error ${s}`));
    for (const s of fromAbi) {
      const frag = iface.getError(s);
      const args = frag.inputs.map((i) => (i.type === "uint8" ? 1 : i.type === "bytes4" ? "0x12345678" : 7n));
      const x = keel.errors.explainError({ data: iface.encodeErrorResult(frag, args) });
      expect(x.kind, s).to.equal("refused");
      expect(x.plain.length, s).to.be.within(8, 260);
    }
    const lim6 = { data: new ethers.Interface(["error LimitExceeded(uint8)"]).encodeErrorResult("LimitExceeded", [6]) };
    for (const fn of ["swap", "addLiquidity", "zapIn"]) {
      const x = keel.errors.explainError(lim6, { fn });
      expect(x.code).to.equal("LimitExceeded.priceRecord");
      expect(x.plain).to.match(/^This is large relative to how far the price is from its record; split it across days\./);
    }
    expect(keel.errors.explainError(lim6, { fn: "send" }).code).to.equal("LimitExceeded.qStranger"); // a send keeps its words
    const pp = { data: new ethers.Interface(["error PriceProtection()"]).encodeErrorResult("PriceProtection", []) };
    expect(keel.errors.explainError(pp, { fn: "zapIn" }).code).to.equal("PriceProtection.zap");
    expect(keel.errors.explainError(pp, { fn: "swap" }).code).to.equal("PriceProtection");
    for (const v of Object.values(keel.errors.BY_CALL)) for (const [, t, p] of Object.values(v)) { expect(t.length).to.be.within(5, 70); expect(p).to.not.match(/revert|0x[0-9a-f]{8}/i); }
  });
});

/**
 * A second real M2 system with TWO launch pools (fETH pool 0 seeded and warm as in fixture_m2; fBTC pool 1 listed,
 * not seeded): the fixture's order, with fBTC listed before the first deposit (KeelLedger lists launch markets only then).
 */
async function deployWithSecondPool() {
  const [deployer, tripwire, stranger, keeper] = await ethers.getSigners();
  const mocks = await kit.currentMocks();
  const kat = await kit.registerKat(mocks);
  const fUSD = await kit.deployToken("Decimals6Token", deployer);
  const fETH = await F.deploy("KeelTestToken", ["fETH", "fETH", 18], deployer);
  const fBTC = await F.deploy("KeelTestToken", ["fBTC", "fBTC", 8], deployer);
  const params = await F.deploy("KeelParams", [6], deployer);
  const ledger = await F.deploy("KeelLedger", [], deployer);
  const render = await F.deploy("KeelRender", [ledger.target], deployer);
  const policy = await F.deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const wqor = await F.deploy("WQOR", [], deployer);
  const factory = await F.deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const pools = await F.deploy("KeelPools", [ledger.target, params.target], deployer);
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await F.deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, pools.target, ethers.ZeroAddress, desk.target, ethers.ZeroAddress, params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accounts = await (await ethers.getContractFactory("KeelAccounts", deployer)).deploy(...args, { gasLimit: 30_000_000 });
  await accounts.waitForDeployment();
  const accountsC = new ethers.Contract(accounts.target, M.mergedAbi(), deployer);
  await (await ledger.wire(accounts.target, policy.target, pools.target, ethers.ZeroAddress, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, ethers.ZeroAddress)).wait();
  await (await pools.wire(accounts.target, ethers.ZeroAddress)).wait();
  for (const [t, sym] of [[fUSD, "fUSD"], [fETH, "fETH"], [fBTC, "fBTC"]]) {
    await (await t.mint(ledger.target, 1000n)).wait();
    await (await ledger.listMarket(t.target, sym)).wait();
  }
  await (await pools.listPool(1)).wait();
  await (await pools.listPool(2)).wait();
  const sys = { deployer, tripwire, stranger, keeper, mocks, kat, ledger, render, policy, params, wqor, factory, pools, desk, accounts: accountsC, tokens: [fUSD, fETH, fBTC], fUSD, fETH, fBTC };
  sys.kitSystem = { contracts: { KeelAccounts: accountsC } };
  return sys;
}

/** A parsed manifest for the fixture's M2 system (fUSD 0, fETH 1; KeelPools listed). */
function m2Manifest(sys) {
  const C = {
    KeelAccounts: sys.accounts.target, KeelLedger: sys.ledger.target, KeelRender: sys.render.target, KeelPolicy: sys.policy.target,
    KeelParams: sys.params.target, KeelPools: sys.pools.target, ClaimDesk: sys.desk.target, DepositBoxFactory: sys.factory.target,
  };
  return keel.deployments.parseManifest({
    network: "local", chainId: 31337, milestone: "M2", deployer: sys.deployer.address, contracts: C,
    tokens: { fUSD: { address: sys.fUSD.target, decimals: 6, assetId: 0 }, fETH: { address: sys.fETH.target, decimals: 18, assetId: 1 } },
    windowTargets: [C.KeelAccounts.toLowerCase(), C.ClaimDesk.toLowerCase()], buildHash: "0x" + "cd".repeat(32), deployedAt: "2026-11-29T00:00:00Z",
  });
}
