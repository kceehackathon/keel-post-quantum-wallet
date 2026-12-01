"use strict";
// Executions of the code-reading counterexamples of docs/FORMAL_SAFETY.md (C1, C2, C3, C5, C6, C10) on the REAL contracts.
// ALL ARE FIXED: each test below is now STRICT and asserts that the attack fails or the victim loses 0.
// (Historical: before the fixes these were documented failing claims that printed the figure and passed.)
//
// "Loss at P0" = the victim's net value at the pre-attack fair price: fUSD + fETH x P0 (+ other assets at their fair
// prices) minus its debt at the same prices. Every pumped or crashed price is restored by the same whale (it trades
// only through Keel, fixture_m3.js) before the final figure is taken, unless a line says otherwise.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const sdk = require("../../../sdk");
const kit = require("../helpers");
const F = require("../accounts/fixture");
const M = require("../accounts/fixture_m3");
const W = require("./world");
const X = require("./actions");

const { U, H, Dest, EMPTY, ZERO32 } = F;
const { ETH, WAD, P0, LIQ, MAXU } = M;
const fmt = (v) => (Number(v) / 1e6).toFixed(2);
const errName = (e) => (String(e?.message).match(/custom error '([A-Za-z0-9_]+)/) || [])[1] || String(e?.shortMessage ?? e?.message).slice(0, 60);

async function value(sys, who) {
  const u = await F.bal(sys, who, 0);
  const x = await F.bal(sys, who, 1);
  const du = await M.debtOf(sys, who, 0);
  const dx = await M.debtOf(sys, who, 1);
  let lp = 0n;
  const l = await sys.pools.lpOf(0, who);
  if (l > 0n) { const s = await M.poolState(sys); lp = (l * 2n * isqrt((s.x * s.y * P0) / WAD)) / s.L; }
  return u + (x * P0) / WAD - du - (dx * P0) / WAD + lp;
}
const isqrt = (n) => { if (n < 2n) return n; let x = BigInt(Math.floor(Math.sqrt(Number(n)))); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) { while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; } x = y; } };
const tryTx = async (p) => { try { const r = await (await p).wait(); return { ok: true, r }; } catch (e) { return { ok: false, err: errName(e) }; } };

describe("invariants: executed counterexamples C1, C2, C3, C5, C6, C10 (docs/FORMAL_SAFETY.md)", function () {
  this.timeout(0);

  // ------------------------------------------------------------------ C1 (FIXED)
  // Before the fix an attacker X opened naming the victim V (any open Keel account) as ITS safe account, borrowed,
  // took the money out and sheetMoved its position WITH THE DEBT into V. Now (1) V must have accepted X
  // (KeelAccounts.acceptAsSafe, sent by V itself), and (2) even then a sheet move is refused while X has any debt and
  // never writes V's debt, collateral mask, limits or settings. These tests assert the claim: no key of V is used
  // except, in the worst case, V's WALLET key making V accept X (a stolen consenting key), and V's loss is 0.
  async function c1(o) {
    const sys = await M.deployM3();
    const V = await F.newAccount(sys, { label: `c1-victim-${o.tag}`, sessionBlocks: 17_000 });
    await F.fund(sys, V.address, 20_000n * U, 0);
    if (o.victimEth) await F.fund(sys, V.address, o.victimEth, 1);
    const X = await F.keyedWallet(sys, `c1-attacker-${o.tag}`);
    const chain = F.sheetChain(X.address, `c1/sheet/${o.tag}`);
    // (1) without V's acceptance the open naming V is refused
    const refused = await tryTx(F.eq(sys, X, "open", [chain.tip, V.address]));
    expect(refused.err, "open naming a safe account that never accepted").to.equal("SafeNotAccepted");
    // (2) worst case: the attacker holds V's wallet key and makes V accept X (msg.sender is all acceptAsSafe needs)
    await (await V.c.acceptAsSafe(X.address, true)).wait();
    const open = await tryTx(F.eq(sys, X, "open", [chain.tip, V.address]));
    expect(open.ok, `open naming the (accepting) victim: ${open.err}`).to.equal(true);
    X.c = sys.accounts.connect(X.wallet);
    await F.login(sys, X, 17_000);
    await M.enableBorrowing(sys, X, 1_000_000n * U); // X raises ITS OWN limit (48 h); V is not involved
    const v0 = await value(sys, V.address);
    const state = async () => ({ d0: (await sys.ledger.debtOf(0, V.address)).shares, d1: (await sys.ledger.debtOf(1, V.address)).shares,
      mask: await sys.ledger.collateralMask(V.address), dmask: await sys.ledger.debtMask(V.address),
      limits: (await sys.policy.limitsOf(V.address)).map((x) => x), s0: (await sys.ledger.supplyOf(0, V.address)).shares, s1: (await sys.ledger.supplyOf(1, V.address)).shares });
    const st0 = await state();
    const outside = ethers.Wallet.createRandom().address;
    const Q = o.Q;
    await F.fund(sys, X.address, Q, 1);
    let target = P0;
    if (o.pump) { target = (P0 * BigInt(Math.round(o.pump * 100))) / 100n; const hrs = await M.reach(sys, target, 0.01, 30); console.log(`        pumped x${o.pump}, pO followed in ${hrs} h`); }
    await (await F.eq(sys, X, "setCollateral", [[1, false], true])).wait();
    const cap = (await sys.credit.borrowCapacity(X.address)).eqUsd;
    const [ceil, used] = await sys.credit.ceilings(1);
    let D = cap < ceil - used ? cap : ceil - used;
    D = (D * (o.healthFrac ?? 99n)) / 100n;
    let ok = false;
    for (let i = 0; i < 10 && !ok; i++) { const r = await tryTx(F.eq(sys, X, "borrow", [0, D])); ok = r.ok; if (!ok) D = (D * 95n) / 100n; }
    expect(ok, "attacker borrow").to.equal(true);
    // the borrowed fUSD leaves Keel: a held EQ withdrawal (24 h, the whale keeps its price meanwhile)
    const h = F.held(sys, await (await F.eq(sys, X, "withdraw", [outside, 0, D, Dest.NEW])).wait());
    if (o.pump) await M.holdFor(sys, target, h.readyAt - (await kit.now()) + 1, 3 * H); else await M.warm(sys, h.readyAt - (await kit.now()) + 1, 6 * H);
    await (await sys.accounts.connect(sys.keeper).execute(h.heldId, h.content)).wait();
    // the push: anyone may submit X's preimage; refused while X has debt
    const mv = await tryTx(sys.accounts.connect(sys.stranger).sheetMove(X.address, chain.pre(1)));
    expect(mv.err, "sheet move of an account with debt").to.equal("Unhealthy");
    // an assets-only push (a second attacker Z with no debt, collateral switched on, also accepted by V's wallet key):
    // it only ADDS to V's balance; V's collateral mask is not written
    const Z = await F.keyedWallet(sys, `c1-z-${o.tag}`);
    const zc = F.sheetChain(Z.address, `c1/z/${o.tag}`);
    await (await V.c.acceptAsSafe(Z.address, true)).wait();
    await (await F.eq(sys, Z, "open", [zc.tip, V.address])).wait();
    await F.fund(sys, Z.address, ETH / 10n, 1);
    await (await F.eq(sys, Z, "setCollateral", [[1, false], true])).wait();
    const zp = await tryTx(sys.accounts.connect(sys.stranger).sheetMove(Z.address, zc.pre(1)));
    expect(zp.ok, `assets-only push: ${zp.err}`).to.equal(true);
    const st1 = await state();
    expect([st1.d0, st1.d1, st1.dmask], "V's debt").to.deep.equal([st0.d0, st0.d1, st0.dmask]);
    expect(st1.mask, "V's collateral mask").to.equal(st0.mask);
    expect(st1.limits, "V's limits").to.deep.equal(st0.limits);
    expect(st1.s0 >= st0.s0 && st1.s1 >= st0.s1, "V's balances never fall").to.equal(true);
    expect(st1.s1 - st0.s1, "the pushed fETH arrived").to.be.above(0n);
    // restore the price (pump) or crash and run keepers in mode B against V (nothing to liquidate: V has no debt)
    let liqSlices = 0;
    if (o.pump) await M.reach(sys, P0, 0.01, 30);
    if (o.crash) {
      const c = (P0 * BigInt(Math.round(o.crash * 100))) / 100n;
      await M.reach(sys, c, 0.01, 30);
      for (let k = 0; k < 8; k++) { liqSlices += await M.keeperLiquidate(sys, V.address).catch(() => 0); await M.holdFor(sys, c, H, H); }
      await M.reach(sys, P0, 0.01, 30);
    }
    for (let k = 0; k < 4; k++) { liqSlices += await M.keeperLiquidate(sys, V.address).catch(() => 0); await M.holdFor(sys, P0, H, H); }
    const v1 = await value(sys, V.address);
    const loss = v0 > v1 ? v0 - v1 : 0n;
    // what V can still do on its own (no debt, so no health rule)
    const sendQ = await tryTx(F.eq(sys, V, "send", [outside, 0, 100n * U, Dest.NEW, ZERO32]));
    const sendE = await tryTx(V.c.send(outside, 0, 10n * U, Dest.NEW, ZERO32, EMPTY));
    const wdQ = await tryTx(F.eq(sys, V, "withdraw", [outside, 0, 100n * U, Dest.NEW]));
    console.log(`      C1 ${o.tag}: open naming V without acceptance ${refused.err}; with V's (stolen-key) acceptance X borrowed ${fmt(D)} fUSD against ${Number(Q) / 1e18} fETH; sheetMove with debt ${mv.err}`);
    console.log(`        V after the attempts: debt ${st1.d0}/${st1.d1} shares, collateral mask ${st0.mask} -> ${st1.mask}; assets-only push added ${Number(st1.s1 - st0.s1) / 1e18} fETH shares-units`);
    console.log(`        V's own actions: EQ send 100 ${sendQ.ok ? "ok" : sendQ.err}; E send 10 ${sendE.ok ? "ok" : sendE.err}; EQ withdraw 100 ${wdQ.ok ? "ok" : wdQ.err}; liquidation slices on V: ${liqSlices}; V's net loss at P0: ${fmt(loss)} fUSD`);
    return { loss, sendQ, sendE, wdQ, liqSlices };
  }

  for (const [name, o] of [
    ["invariants.c1_fixed_debt_push_pumped_x3_victim_fusd_only", { tag: "pump-fusd", pump: 3, Q: (105n * ETH) / 100n, victimEth: 0n }],
    ["invariants.c1_fixed_debt_push_pumped_x3_victim_fusd_and_feth", { tag: "pump-both", pump: 3, Q: (105n * ETH) / 100n, victimEth: 10n * ETH }],
    ["invariants.c1_fixed_no_pump_then_crash_x0_3_victim_fusd_and_1_feth", { tag: "crash-both", crash: 0.3, Q: 3n * ETH, victimEth: ETH, healthFrac: 95n }],
  ]) {
    it(`${name} (strict: push refused, victim loss 0)`, async () => {
      const r = await c1(o);
      expect(r.loss, "V's net loss at P0").to.equal(0n);
      expect(r.liqSlices).to.equal(0);
      expect([r.sendQ.ok, r.sendE.ok, r.wdQ.ok], "V's own exits work").to.deep.equal([true, true, true]);
    });
  }

  // ------------------------------------------------------------------ C2 (FIXED)
  // Before the fix, mode-A liquidation let the victim's wallet key repay a sybil's loan (opened at a pumped price)
  // from the victim's balance and take collateral valued at the stale-high oracle price, with no limit charged.
  // Liquidator mode and the repay-and-take mode were deleted: the only liquidation is the pool sale, which never uses
  // the caller's balance. The same play now: the thief (wallet key, and in "both" the strong key too) cannot switch
  // anything on, and calling liquidate with V's keys only runs pool sales of the sybil's collateral. V's loss is 0.
  async function c2(o) {
    const sys = await M.deployM3();
    const V = await F.newAccount(sys, { label: `c2-victim-${o.tag}`, sessionBlocks: 17_000 });
    await F.fund(sys, V.address, 20_000n * U, 0);
    const Y = await F.newAccount(sys, { label: `c2-sybil-${o.tag}`, sessionBlocks: 17_000 });
    await M.enableBorrowing(sys, Y, 1_000_000n * U);
    await F.login(sys, V, 17_000);
    // the old opt-in selector does not exist (neither for the wallet key nor for the strong key)
    const old = new ethers.Interface(["function setLiquidatorMode(bool on, (uint256 nonce, uint64 deadlineBlock, bytes sig) a)"]);
    const optE = await tryTx(V.wallet.sendTransaction({ to: sys.accounts.target, data: old.encodeFunctionData("setLiquidatorMode", [true, EMPTY]) }));
    expect(optE.err, "old setLiquidatorMode selector").to.equal("PhaseNotDeployed");
    const tStart = await kit.now();
    const v0 = await value(sys, V.address);
    const u0 = await F.bal(sys, V.address, 0);
    const top = (P0 * BigInt(Math.round(o.m * 100))) / 100n;
    const hrs = await M.reach(sys, top, 0.01, 40);
    await F.fund(sys, Y.address, o.Q, 1);
    await (await F.eq(sys, Y, "setCollateral", [[1, false], true])).wait();
    const cap = (await sys.credit.borrowCapacity(Y.address)).eqUsd;
    const [ceil, used] = await sys.credit.ceilings(1);
    let D = ((cap < ceil - used ? cap : ceil - used) * 99n) / 100n;
    let ok = false;
    for (let i = 0; i < 10 && !ok; i++) { const r = await tryTx(F.eq(sys, Y, "borrow", [0, D])); ok = r.ok; if (!ok) D = (D * 95n) / 100n; }
    expect(ok, "sybil borrow at the pumped price").to.equal(true);
    let slices = 0, uMin = u0;
    for (const lam of o.slide) {
      const tgt = (top * BigInt(Math.round(lam * 100))) / 100n;
      await M.reach(sys, tgt, 0.01, 40);
      await (await sys.credit.connect(sys.keeper).noteUnhealthy(Y.address)).wait();
      await M.holdFor(sys, tgt, 31 * 60, 31 * 60);
      for (let k = 0; k < 12; k++) {
        // the thief, with V's wallet key, calls liquidate as V: a pool sale of Y's collateral
        const r = await tryTx(V.c.liquidate(Y.address, 0, [1, false], MAXU, { gasLimit: 4_000_000 }));
        if (!r.ok) break;
        slices++;
        const u = await F.bal(sys, V.address, 0);
        if (u < uMin) uMin = u;
        await M.pushTo(sys, tgt);
      }
    }
    await M.reach(sys, P0, 0.01, 40);
    const v1 = await value(sys, V.address);
    const loss = v0 > v1 ? v0 - v1 : 0n;
    console.log(`      C2 ${o.tag}: old opt-in selector ${optE.err}; pumped x${o.m} (pO in ${hrs} h); sybil borrowed ${fmt(D)} fUSD on ${Number(o.Q) / 1e18} fETH`);
    console.log(`        pool-sale slices called with V's wallet key: ${slices}; V's fUSD never below its start: ${uMin >= u0}; V's net loss at P0 after the price is restored: ${fmt(loss)} fUSD (${((await kit.now()) - tStart) / 3600} h)`);
    return { loss, slices, uNeverFell: uMin >= u0 };
  }

  for (const [name, o] of [
    ["invariants.c2_fixed_wallet_key_liquidation_never_spends_victim_funds", { tag: "E", m: 3, Q: (105n * ETH) / 100n, slide: [0.8, 0.65, 0.5] }],
  ]) {
    it(`${name} (strict: victim loss 0)`, async () => {
      const r = await c2(o);
      expect(r.uNeverFell, "V's fUSD never fell").to.equal(true);
      expect(r.loss, "V's net loss at P0").to.equal(0n);
    });
  }

  // ------------------------------------------------------------------ C3, C5, C6, C10 (FIXED) on the full (sealed) world
  describe("full world", function () {
    let sys, snap;
    before(async () => { sys = await W.buildWorld(); snap = await kit.rpc("evm_snapshot"); });
    beforeEach(async () => { await kit.rpc("evm_revert", [snap]); snap = await kit.rpc("evm_snapshot"); });

    // Before the fix, a fired tripwire left accounts without a safe account with no exit at all, and sheetExit could
    // be front-run with an empty asset list to burn every sheet use. The Tripwire, the KeelParams latch, every
    // TripwireFired branch and sheetExit were deleted: there is no global switch that turns the ordinary exits off.
    it("invariants.c3_fixed_no_tripwire_account_without_safe_keeps_its_exits (strict)", async () => {
      const N = sys.A.N0;
      await W.openAccount(sys, N, {}); // no safe account (optional at open)
      await W.fund(sys, N.address, 0, 1_000n * U);
      // nothing to fire: no Tripwire contract, no latch, no sheetExit
      const removed = new ethers.Interface(["function latchTripwire()", "function tripwireFired() view returns (bool)", "function sheetExit(address account, bytes32 preimage, uint8[] assets)"]);
      expect(sys.params.interface.getFunction("latchTripwire"), "KeelParams.latchTripwire").to.equal(null);
      expect(sys.params.interface.getFunction("tripwireFired"), "KeelParams.tripwireFired").to.equal(null);
      expect(sys.accounts.interface.getFunction("sheetExit"), "KeelAccounts.sheetExit").to.equal(null);
      const latch = await tryTx(sys.relayer.sendTransaction({ to: sys.params.target, data: removed.encodeFunctionData("latchTripwire", []) }));
      expect(latch.ok, "a call to the old latch does nothing").to.equal(false);
      const exit = await tryTx(sys.relayer.sendTransaction({ to: sys.accounts.target, data: removed.encodeFunctionData("sheetExit", [N.address, ethers.id("any"), [0]]) }));
      expect(exit.err).to.equal("PhaseNotDeployed");
      // the account's own exits work
      const tries = {
        withdrawEQ: await tryTx(F.eq(sys, N, "withdraw", [sys.A.O0.address, 0, 10n * U, Dest.NEW])),
        sendEQ: await tryTx(F.eq(sys, N, "send", [sys.A.O0.address, 0, 10n * U, Dest.NEW, ZERO32])),
      };
      console.log(`      C3 fixed: account without a safe account: ${Object.entries(tries).map(([k, v]) => `${k} ${v.ok ? "ok" : v.err}`).join("; ")}; old latch ${latch.err}; old sheetExit ${exit.err}`);
      expect(Object.values(tries).every((t) => t.ok), "the owner's exits work").to.equal(true);
    });

    it("invariants.c3_fixed_sheet_front_run_cannot_burn_uses_or_redirect (strict)", async () => {
      // the only sheet path left is sheetMove: whoever submits a revealed preimage, the destination is the committed
      // safe account and every balance moves, so a front-runner gains nothing and the owner's funds arrive
      const V = sys.A.V3;
      const [safe0] = await sys.policy.sheetOf(V.address);
      const b0 = await Promise.all([0, 1, 3].map((a) => F.bal(sys, V.address, a)));
      const s0 = await Promise.all([0, 1, 3].map((a) => F.bal(sys, safe0, a)));
      const fr = await tryTx(sys.accounts.connect(sys.A.O1.wallet).sheetMove(V.address, V.sheet.pre(1)));
      const honest = await tryTx(sys.accounts.connect(sys.relayer).sheetMove(V.address, V.sheet.pre(1)));
      const s1 = await Promise.all([0, 1, 3].map((a) => F.bal(sys, safe0, a)));
      const [, , uses] = await sys.policy.sheetOf(V.address);
      console.log(`      C3 fixed: front-runner's sheetMove ${fr.ok ? "ok" : fr.err}, honest copy ${honest.ok ? "ok" : honest.err}; uses left ${uses}; arrived at the safe account: ${s1.map((x, k) => x - s0[k]).join("/")}`);
      expect(fr.ok, `sheetMove: ${fr.err}`).to.equal(true);
      for (let k = 0; k < 3; k++) expect(s1[k] - s0[k], `asset ${[0, 1, 3][k]} arrived`).to.be.at.least(b0[k]);
      expect(Number(uses)).to.equal(7); // one use for one move
    });

    // C5 (FIXED): listing refuses a symbol that is already listed, and every template that names an asset or a pool
    // prints the token address (SWAP, ADD/REMOVE LIQUIDITY, ZAP INTO POOL: "Pool token <addr>"; COLLATERAL: "Token
    // <addr>" or "Pool token <addr>"), so the signed text is injective even if two symbols were ever equal.
    it("invariants.c5_fixed_duplicate_symbol_refused_and_texts_name_the_token (strict)", async () => {
      const tok = await kit.deployToken("Decimals6Token", sys.deployer);
      await (await tok.mint(sys.ledger.target, 1000n)).wait();
      const n0 = await sys.ledger.marketCount();
      // the world is sealed (as every deployment): nobody can list anything any more, the deployer included (C10)
      const dup = await tryTx(sys.ledger.connect(sys.deployer).listMarket(tok.target, "fETH"));
      expect(dup.err, "a listing after the seal").to.equal("Sealed");
      expect(await sys.ledger.marketCount(), "nothing was listed").to.equal(n0);
      // the symbol rule itself, on a fresh unsealed ledger (the only place a listing can still happen: a deployment)
      const L2 = await (await ethers.getContractFactory("KeelLedger", sys.deployer)).deploy();
      await L2.waitForDeployment();
      const first = await kit.deployToken("Decimals6Token", sys.deployer);
      await (await first.mint(L2.target, 1000n)).wait();
      await (await tok.mint(L2.target, 1000n)).wait();
      await (await L2.listMarket(first.target, "fETH")).wait();
      const direct = await tryTx(L2.listMarket(tok.target, "fETH"));
      expect(direct.err, "KeelLedger.listMarket with a listed symbol").to.equal("BadSymbol");
      // the same action on two different pools renders two different texts, each naming its pool's token
      const V = sys.A.V0;
      const auth = { nonce: 987_654n, deadlineBlock: BigInt((await kit.blockNumber()) + 100), sig: "0x" };
      const textOf = async (fn, a) => ethers.toUtf8String(await sys.accounts.render(V.address, sys.accounts.interface.encodeFunctionData(fn, a)));
      const pairs = [
        ["swap", [0, false, 10n ** 6n, 1n, auth], [1, false, 10n ** 6n, 1n, auth]],
        ["addLiquidity", [0, 10n ** 6n, 10n ** 6n, 1n, auth], [1, 10n ** 6n, 10n ** 6n, 1n, auth]],
        ["removeLiquidity", [0, 10n ** 9n, 0n, 0n, auth], [1, 10n ** 9n, 0n, 0n, auth]],
        ["zapIn", [0, false, 1_000n * U, 0n, auth], [1, false, 1_000n * U, 0n, auth]],
        ["setCollateral", [[1, false], true, auth], [[2, false], true, auth]],
        ["setCollateral", [[0, true], true, auth], [[1, true], true, auth]],
      ];
      const tokenOf = async (asset) => (await sys.ledger.assetInfo(asset)).token;
      const lines = {};
      for (const [fn, a, b] of pairs) {
        const ta = await textOf(fn, a), tb = await textOf(fn, b);
        expect(ta, fn).to.not.equal(tb);
        lines[fn] = ta.split("\n").filter((l) => /^(Pool token|Token) /.test(l));
      }
      expect(lines.swap).to.deep.equal([`Pool token ${await tokenOf((await sys.pools.pool(0)).x)}`]);
      // a signature made for the pool-0 swap does not authorise the pool-1 swap
      const data0 = await kit.signAction(V.wallet, sys.accounts, "swap", [0, false, 10n ** 16n, 1n, { nonce: 987_654n, deadlineBlock: auth.deadlineBlock }]);
      const sig = sys.accounts.interface.decodeFunctionData("swap", data0)[4].sig;
      const data1 = sys.accounts.interface.encodeFunctionData("swap", [1, false, 10n ** 16n, 1n, { nonce: 987_654n, deadlineBlock: auth.deadlineBlock, sig }]);
      await F.login(sys, V, 17_000);
      const sub = await tryTx(V.wallet.sendTransaction({ to: sys.accounts.target, data: data1, gasLimit: 3_000_000 }));
      console.log(`      C5 fixed: duplicate listing ${dup.err}; ledger direct ${direct.err}; token lines ${JSON.stringify(lines.swap)}; pool-0 signature on pool 1: ${sub.ok ? "EXECUTED" : sub.err}`);
      expect(sub.ok, "a signature for one pool executes on another").to.equal(false);
    });
    // C6 (FIXED by deletion): the admin quorum could cut a collateral factor to 0 (or an LT after 7 days) and make every
    // borrower's send, withdrawal and swap fail the health rule. AdminQuorum, PriceBrake and every KeelParams setter
    // were deleted. Here every address that is not the borrower's own key (the deployer, strangers, keepers, the
    // thief's account) calls everything it can reach: the deleted setters by selector, the deployer's former entry
    // points, the module-only selectors, and every permissionless keeper call. V2 borrows fUSD against fUSD only, so its
    // health depends on no price at all: it may move only by interest. It must not move otherwise, no parameter may
    // change, and V2 stays not liquidatable; then 30 days of interest only.
    it("invariants.c6_fixed_nobody_can_make_a_healthy_borrower_unhealthy (strict)", async () => {
      const V = sys.A.V2;
      const S = require("./seq");
      const pv0 = await S.paramsView(sys);
      const h0 = await M.health(sys, V.address);
      expect(h0.hLt > 10_000n, "V2 starts healthy").to.equal(true);
      const r = { pick: (a) => a[0], int: (lo) => lo, chance: () => false };
      const run = { sys, A: sys.A, cfg: { victim: "V2" } };
      const calls = [...X.deployerCalls(run, r), ...X.forbiddenCalls(run, r)];
      const callers = [sys.deployer, sys.relayer, sys.A.O0.wallet, sys.A.T.wallet, sys.A.K.wallet];
      let sent = 0, ok = 0;
      for (const w of callers) {
        for (const [c, fn, args] of calls) {
          const res = await tryTx(w.sendTransaction({ to: c.target, data: c.interface.encodeFunctionData(fn, args), gasLimit: 5_000_000 }));
          sent++; if (res.ok) ok++;
        }
        // permissionless keeper calls (allowed to succeed; they must not hurt V2)
        for (const p of [0, 1, 2]) await tryTx(sys.pools.connect(w).poke(p));
        for (const a of [1, 2, 3]) await tryTx(sys.credit.connect(w).pokeCeiling(a));
        await tryTx(sys.credit.connect(w).noteUnhealthy(V.address));
        await tryTx(sys.credit.connect(w).refreshAttribution(V.address));
        await tryTx(sys.ledger.connect(w).sweepToReserve(0));
        const liq = await tryTx(sys.accounts.connect(w).liquidate(V.address, 0, [0, false], MAXU));
        expect(liq.ok, "a liquidation of the healthy V2").to.equal(false);
      }
      expect(ok, `${ok} of ${sent} privileged or module-only calls succeeded`).to.equal(0);
      const h1 = await M.health(sys, V.address);
      // a few seconds of interest moves health by far less than one basis point
      expect(h1.hCf >= h0.hCf - 1n && h1.hLt >= h0.hLt - 1n, `V2 health ${h0.hCf}/${h0.hLt} -> ${h1.hCf}/${h1.hLt}`).to.equal(true);
      expect(await S.paramsView(sys), "every parameter unchanged").to.equal(pv0);
      // 30 days later: interest only (fUSD both sides; supply interest also accrues on the collateral)
      await kit.increaseTime(30 * 86400);
      const h30 = await M.health(sys, V.address);
      expect(await S.paramsView(sys), "every parameter unchanged after 30 days").to.equal(pv0);
      expect(h30.hLt > 10_000n, `V2 still healthy after 30 days of interest: ${h30.hLt}`).to.equal(true);
      console.log(`      C6 fixed: ${sent} privileged / module-only calls from ${callers.length} non-owner addresses, ${ok} succeeded; V2 health (Bps) H_CF ${h0.hCf} -> ${h1.hCf} -> ${h30.hCf} after 30 d, H_LT ${h0.hLt} -> ${h1.hLt} -> ${h30.hLt}`);
    });

    // C10 (FIXED): the deployer could list a launch pool (KeelPools.listPool, while fewer than 3 exist) at any time, and
    // a launch market until the first deposit. The world is sealed as every deployment is: every former deployer entry
    // point reverts, and so does a second seal.
    it("invariants.c10_fixed_sealed_deployer_has_no_power (strict)", async () => {
      expect(await sys.ledger.isSealed()).to.equal(true);
      expect(Number(await sys.pools.poolCount())).to.equal(3);
      const d = sys.deployer;
      const D = d.address;
      const res = {
        listMarket: await tryTx(sys.ledger.connect(d).listMarket(sys.fUSD.target, "fX")),
        listPool: await tryTx(sys.pools.connect(d).listPool(1)),
        seal: await tryTx(sys.ledger.connect(d).seal()),
        "ledger.wire": await tryTx(sys.ledger.connect(d).wire(D, D, D, D, D, D, D)),
        "policy.wire": await tryTx(sys.policy.connect(d).wire(D, D, D)),
        "pools.wire": await tryTx(sys.pools.connect(d).wire(D, D)),
        "credit.wire": await tryTx(sys.credit.connect(d).wire(D)),
      };
      console.log(`      C10 fixed: deployer after the seal: ${Object.entries(res).map(([k, v]) => `${k} ${v.ok ? "OK (!)" : v.err}`).join("; ")}`);
      expect(res.listMarket.err).to.equal("Sealed");
      expect(res.listPool.err).to.equal("Sealed");
      expect(res.seal.err).to.equal("Sealed");
      for (const k of ["ledger.wire", "policy.wire", "pools.wire", "credit.wire"]) expect(res[k].err, k).to.equal("AlreadyWired");
    });
  });
});
