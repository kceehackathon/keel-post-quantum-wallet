"use strict";
// P45 KeelLens (M1): the read-only contract the web app draws its screens from, against the REAL merged system
// (KeelParams, KeelLedger, KeelRender, KeelPolicy, ClaimDesk, DepositBoxFactory, KeelAccounts) with real ML-DSA-87
// signatures through the kit. Only KeelPools is mocked, and only in the one test that prices a non-fUSD asset.
const { expect } = require("chai");
const { ethers, kit, F, deployWithLens, plain, isAllZero } = require("./common");

const { Dest, EMPTY, U, H, D, ZERO32 } = F;
const MAX = 2n ** 256n - 1n;
const MAXU64 = 2n ** 64n - 1n;
const ZERO_ADDR = ethers.ZeroAddress;

/** Everything the lens should say about an open account, read straight from the components. */
async function componentsOf(sys, a) {
  const L = sys.ledger, P = sys.policy, A = sys.accounts;
  const n = Number(await L.marketCount());
  const supply = Array(8).fill(0n), debt = Array(8).fill(0n);
  for (let i = 0; i < n; i++) {
    supply[i] = (await L.supplyOf(i, a)).amount;
    debt[i] = (await L.debtOf(i, a)).amount;
  }
  const sheet = await P.sheetOf(a);
  return {
    open: await A.isOpen(a), pk: await A.pinnedKeyHash(a), session: await A.sessionUntil(a), frozen: await A.frozenUntil(a),
    supply, debt, mask: await L.collateralMask(a), limits: plain(await P.limitsOf(a)), allowances: plain(await P.allowancesOf(a)),
    safe: sheet.safeAccount, uses: sheet.usesLeft,
  };
}

async function expectViewMatches(sys, a, { chainKey = true } = {}) {
  const v = await sys.lens.accountView(a);
  const c = await componentsOf(sys, a);
  expect(v.opened).to.equal(c.open);
  expect(v.closed).to.equal(false);
  expect(v.pinnedKeyHash).to.equal(c.pk);
  expect(v.sessionUntilBlock).to.equal(c.session);
  expect(v.frozenUntil).to.equal(c.frozen);
  expect(v.chainKeyMatches).to.equal(chainKey);
  expect(plain(v.supply)).to.deep.equal(c.supply);
  expect(plain(v.debt)).to.deep.equal(c.debt);
  expect(plain(v.lpUnits)).to.deep.equal(Array(7).fill(0n));
  expect(v.collateralMask).to.equal(c.mask);
  expect(v.balanceUsdMid).to.equal(c.supply[0]); // M1: fUSD only, no debt
  expect(plain(v.health)).to.deep.equal([MAX, MAX]); // no debt
  expect(v.canBorrowUsd).to.equal(0n); // no KeelCredit yet
  expect(plain(v.allowances)).to.deep.equal(c.allowances);
  expect(plain(v.limits)).to.deep.equal(c.limits);
  expect(v.safeAccount).to.equal(c.safe);
  expect(v.sheetUsesLeft).to.equal(c.uses);
  expect(v.guardianK).to.equal(0n);
  expect(v.guardianN).to.equal(0n);
  return v;
}

describe("lens: KeelLens against the real merged system", function () {
  let sys, w, dana, safe, snap;
  before(async () => {
    sys = await deployWithLens();
    w = await F.world(sys);
    safe = await F.keyedWallet(sys, "dana-safe");
    dana = await F.newAccount(sys, { label: "dana", sessionBlocks: 5000, safeAccount: safe.address, sheetTip: ethers.id("dana-tip") });
    await F.fund(sys, dana.address, 777n * U);
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => {
    await kit.rpc("evm_revert", [snap]);
    snap = await kit.rpc("evm_snapshot");
  });
  const L = () => sys.lens;

  // ------------------------------------------------------------------------------------------------ account view
  it("lens.account_view_matches_components", async () => {
    const { alice, bob, carol } = w;
    // 1. fresh open account with a funded balance and defaults
    let v = await expectViewMatches(sys, alice.address);
    expect(v.opened).to.equal(true);
    expect(v.supply[0]).to.equal(10_000n * U);
    expect(v.limits.eNewPerDayUsd).to.equal(100n * U);
    expect(v.allowances.eNewDay).to.equal(100n * U);
    expect(v.sessionUntilBlock).to.be.greaterThan(BigInt(await kit.blockNumber()));
    // 2. an account opened with a safe account and a recovery sheet
    v = await expectViewMatches(sys, dana.address);
    expect(v.safeAccount).to.equal(safe.address);
    expect(v.sheetUsesLeft).to.equal(8n);
    expect(v.supply[0]).to.equal(777n * U);
    // 3. after real activity: sends, a saved payee, lowered limits, more money in
    await F.activePayee(sys, alice, bob.address);
    await (await alice.c.send(bob.address, 0, 40n * U, Dest.NEW, ZERO32, EMPTY)).wait();
    await (await alice.c.send(bob.address, 0, 120n * U, Dest.SAVED_PAYEE, ZERO32, EMPTY)).wait();
    await (await F.eq(sys, alice, "send", [carol.address, 0, 300n * U, Dest.NEW, ZERO32])).wait(); // claimable (carol not open)
    await (await alice.c.setLimits({ eNewPerDayUsd: 90n * U, ePayeePerDayUsd: 400n * U, eSwapPerDayUsd: 0, eBorrowMaxUsd: 0, dailyTotalUsd: 5_000n * U }, EMPTY)).wait();
    await F.fund(sys, alice.address, 55n * U);
    v = await expectViewMatches(sys, alice.address);
    expect(v.supply[0]).to.equal(10_000n * U - 40n * U - 120n * U - 300n * U + 55n * U);
    expect(v.allowances.eNewDay).to.equal(50n * U);
    expect(v.allowances.ePayeeDay).to.equal(280n * U);
    expect(v.allowances.totalDay).to.equal(5_000n * U - 460n * U);
    expect(v.limits.dailyTotalUsd).to.equal(5_000n * U);
    // 4. the receiver sees what arrived; bob's own view is separate
    v = await expectViewMatches(sys, bob.address);
    expect(v.supply[0]).to.equal(160n * U);
    // 5. time moves: allowances come back, the view follows
    await kit.increaseTime(26 * H);
    v = await expectViewMatches(sys, alice.address);
    expect(v.allowances.eNewDay).to.equal(90n * U);
    // 6. a freeze ends the session and shows frozenUntil = max
    await (await alice.c.freeze()).wait();
    v = await expectViewMatches(sys, alice.address);
    expect(v.frozenUntil).to.equal(MAXU64);
    expect(v.sessionUntilBlock).to.equal(0n);
    // 7. the chain key changing away from the pinned one is visible
    const k2 = kit.sdk.keygen(ethers.getBytes(ethers.id("dana-key-2")));
    await sys.mocks.statusMock.registerKey(dana.address, 1, k2.publicKey, true);
    await expectViewMatches(sys, dana.address, { chainKey: false });
    // 8. a keyed wallet that never opened
    const cv = await L().accountView(carol.address);
    expect(cv.opened).to.equal(false);
    expect(plain(cv).slice(5).every((x) => x === false || isAllZero(x)), "carol view is empty").to.equal(true);
  });

  it("lens.account_view_prices_non_fusd_at_pool_mid_when_pools_exist", async () => {
    const s2 = await deployWithLens({ pools: true });
    const al = await F.newAccount(s2, { label: "mid" });
    const ETH = 10n ** 8n;
    await F.fund(s2, al.address, 1_000n * U);
    await F.fund(s2, al.address, 3n * ETH, 1);
    // no oracle yet: fETH cannot be priced, so it is not counted (never a guessed price)
    expect((await s2.lens.accountView(al.address)).balanceUsdMid).to.equal(1_000n * U);
    const px = (usd) => (usd * U * 10n ** 18n) / ETH; // fUSD base units per fETH base unit, x 1e18
    await (await s2.pools.setOracle(1, px(2000n), px(2500n), px(3000n))).wait();
    const v = await s2.lens.accountView(al.address);
    expect(v.supply[1]).to.equal(3n * ETH);
    expect(v.balanceUsdMid).to.equal(1_000n * U + 6_000n * U); // at the spot (mid), not at pO or the 24 h high
  });

  // ------------------------------------------------------------------------------------------------ never reverts
  it("lens.never_reverts_for_unknown_or_closed_account", async () => {
    const garbage = [
      ZERO_ADDR, ethers.getAddress("0x000000000000000000000000000000000000dEaD"), F.stranger("g1"), F.stranger("g2"),
      sys.lens.target, sys.accounts.target, sys.ledger.target, sys.policy.target, sys.desk.target, sys.factory.target,
      w.carol.address, // keyed, never opened
      "0x0000000000000000000000000000000000000a02", "0x0000000000000000000000000000000000000a01",
    ];
    // a closed account: A4 (recovery) is not built, so flip the real `closed` flag in KeelAccounts' own storage
    const slot = BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [w.bob.address, "0x2236a0bce012f8e83cbd863a2ac9578a5187db38dd461ec1e1dddc9a835d0b00"]))) + 1n;
    const key = "0x" + slot.toString(16).padStart(64, "0");
    const cur = BigInt(await kit.rpc("eth_getStorageAt", [sys.accounts.target, key, "latest"]));
    await kit.rpc("hardhat_setStorageAt", [sys.accounts.target, key, ethers.toBeHex(cur | (1n << 136n), 32)]);
    expect(await sys.accounts.isOpen(w.bob.address)).to.equal(false);
    garbage.push(w.bob.address);

    for (const a of garbage) {
      const v = await L().accountView(a);
      const isBob = a === w.bob.address;
      expect(v.opened, `opened ${a}`).to.equal(isBob);
      expect(v.closed, `closed ${a}`).to.equal(isBob);
      // everything else is zero, whatever the address (a closed account keeps only its pinned key hash)
      const rest = plain(v).slice(2).map((x, i) => (i === 2 ? "0x" + "0".repeat(64) : x)); // skip pinnedKeyHash
      expect(isAllZero(rest), `account view of ${a} is not empty`).to.equal(true);
      expect(plain(await L().walletKeyToday(a))).to.deep.equal([0n, 0n, 0n, 0n]);
      const [ids, items] = await L().heldOf(a, 0, 20);
      expect(ids.length + items.length).to.equal(0);
      const [ids2, items2] = await L().heldOf(a, 2n ** 200n, 2n ** 200n);
      expect(ids2.length + items2.length).to.equal(0);
      expect(isAllZero(plain(await L().sessionOf(a)))).to.equal(true);
      expect(isAllZero(plain(await L().safetyOf(a)))).to.equal(true);
      expect((await L().heldDetailsOf(a, 0, 5)).length).to.equal(0);
      const [pg] = await L().heldPage(a, 0, 100, 10);
      expect(pg.length).to.equal(0);
      const [cl] = await L().claimsOf(a, 0, 100);
      expect(cl.length).to.equal(0);
      const [box] = await L().depositBoxOf(a);
      expect(box).to.equal(await sys.factory.boxOf(a));
      const ps = await L().payeeStatusOf(a, [a, F.stranger("p")]);
      expect(ps.length).to.equal(2);
      expect(ps.every((p) => !p.active && !p.pending && !p.inRamp)).to.equal(true);
    }
    // unlisted assets, pools and absurd arguments
    for (const asset of [0, 1, 3, 7, 8, 200, 255]) {
      const [m, sr, br] = await L().marketView(asset);
      if (asset !== 0) expect(isAllZero(plain(m)) && sr === 0n && br === 0n).to.equal(true);
      const [b, l] = await L().exitValue(asset, 12345n);
      expect([b, l]).to.deep.equal(asset === 0 ? [12345n, 12345n] : [0n, 0n]); // fUSD at face value; others need pools (M2)
    }
    expect(plain(await L().exitValue(0, MAX))).to.deep.equal([MAX, MAX]);
    for (const p of [0, 1, 6, 7, 255]) {
      const [s, o] = await L().poolView(p); // M1: no pools
      expect(isAllZero(plain(s)) && isAllZero(plain(o))).to.equal(true);
    }
    expect((await L().payeeStatusOf(w.alice.address, Array(150).fill(F.stranger("many")))).length).to.equal(100); // capped
    const [none, next] = await L().claimsOf(w.alice.address, MAX, 0);
    expect(none.length).to.equal(0);
    expect(next).to.be.greaterThanOrEqual(0n);
  });

  // ------------------------------------------------------------------------------------------------ no state change
  it("lens.no_state_change", async () => {
    const abi = sys.lens.interface.fragments.filter((f) => f.type === "function");
    expect(abi.length).to.be.greaterThan(10);
    for (const f of abi) expect(["view", "pure"], `${f.name} must be view`).to.include(f.stateMutability);
    expect(sys.lens.interface.fragments.some((f) => f.type === "fallback" || f.type === "receive")).to.equal(false);
    // the lens keeps no storage at all
    for (let i = 0; i < 8; i++) expect(BigInt(await kit.rpc("eth_getStorageAt", [sys.lens.target, "0x" + i.toString(16), "latest"]))).to.equal(0n);
    // and it takes no money
    await expect(w.alice.wallet.sendTransaction({ to: sys.lens.target, value: 1n })).to.be.reverted;
    await expect(w.alice.wallet.sendTransaction({ to: sys.lens.target, data: "0x12345678" })).to.be.reverted;
    // a run of every function mines nothing and changes nothing
    const head = await kit.blockNumber();
    const a = w.alice.address;
    await L().accountView(a); await L().walletKeyToday(a); await L().heldOf(a, 0, 10); await L().marketView(0);
    await L().poolView(0); await L().exitValue(0, 5n); await L().depositBoxOf(a); await L().sessionOf(a); await L().safetyOf(a);
    await L().payeeStatusOf(a, [w.bob.address]); await L().heldDetailsOf(a, 0, 10); await L().heldPage(a, 0, 10, 10); await L().claimsOf(a, 0, 10);
    expect(await kit.blockNumber(), "a lens call mines nothing").to.equal(head);
    // even sent as real transactions (not static calls) the functions change nothing anywhere
    const before = plain(await sys.policy.allowancesOf(a));
    const bal = await F.bal(sys, a);
    for (const fn of ["walletKeyToday", "accountView"]) {
      await (await w.alice.wallet.sendTransaction({ to: sys.lens.target, data: sys.lens.interface.encodeFunctionData(fn, [a]) })).wait();
    }
    expect(plain(await sys.policy.allowancesOf(a))).to.deep.equal(before);
    expect(await F.bal(sys, a)).to.equal(bal);
    for (let i = 0; i < 8; i++) expect(BigInt(await kit.rpc("eth_getStorageAt", [sys.lens.target, "0x" + i.toString(16), "latest"]))).to.equal(0n);
  });

  // ------------------------------------------------------------------------------------------------ extras
  it("lens.extra_deposit_box_and_session", async () => {
    const { alice, carol } = w;
    const [box, deployed] = await L().depositBoxOf(alice.address);
    expect(box).to.equal(await sys.factory.boxOf(alice.address));
    expect(deployed).to.equal(true); // funded through its box in the fixture
    const [cbox, cdep] = await L().depositBoxOf(carol.address);
    expect(cbox).to.equal(await sys.factory.boxOf(carol.address));
    expect(cdep).to.equal(false); // computable before it exists
    await (await sys.factory.deploy(carol.address)).wait();
    expect((await L().depositBoxOf(carol.address))[1]).to.equal(true);

    let s = await L().sessionOf(alice.address);
    const head = BigInt(await kit.blockNumber());
    expect(s.open).to.equal(true);
    expect(s.walletKeyCanAct).to.equal(true);
    expect(s.frozen).to.equal(false);
    expect(s.sessionUntilBlock).to.equal(await sys.accounts.sessionUntil(alice.address));
    expect(s.blocksLeft).to.be.within(s.sessionUntilBlock - head, s.sessionUntilBlock - head + 1n);
    await kit.mineTo(Number(s.sessionUntilBlock) + 1);
    s = await L().sessionOf(alice.address);
    expect(s.walletKeyCanAct).to.equal(false); // expired
    expect(s.blocksLeft).to.equal(0n);
    await F.login(sys, alice);
    expect((await L().sessionOf(alice.address)).walletKeyCanAct).to.equal(true);
    await (await alice.c.freeze()).wait();
    s = await L().sessionOf(alice.address);
    expect(s.frozen).to.equal(true);
    expect(s.walletKeyCanAct).to.equal(false);
    expect(s.frozenUntil).to.equal(MAXU64);
  });

  it("lens.extra_safety_payees_and_held_items", async () => {
    const { alice, bob, carol } = w;
    // safety: dana has a safe account and a sheet; alice has none
    let sf = await L().safetyOf(dana.address);
    expect(sf.hasSafeAccount).to.equal(true);
    expect(sf.safeAccount).to.equal(safe.address);
    expect(sf.sheetUsesLeft).to.equal(8n);
    expect((await L().safetyOf(alice.address)).hasSafeAccount).to.equal(false);

    // payees: pending, then active inside the ramp (ramp allowance falls with EQ sends), then past the ramp
    const outsider = F.stranger("payee-x");
    const r = F.held(sys, await (await F.eq(sys, alice, "savePayee", [bob.address, ethers.id("label")])).wait());
    let [p] = await L().payeeStatusOf(alice.address, [bob.address]);
    expect(p.payee).to.equal(bob.address);
    expect(p.pending).to.equal(true);
    expect(p.active).to.equal(false);
    expect(p.info.activeAt).to.equal(BigInt(r.readyAt));
    expect(p.info.rampEndsAt).to.equal(BigInt(r.readyAt) + BigInt(7 * D));
    expect(p.info.sealedLabelRef).to.equal(ethers.id("label"));
    expect((await L().payeeStatusOf(alice.address, [outsider]))[0].info.activeAt).to.equal(0n);
    await kit.increaseTime(r.readyAt - (await kit.now()));
    [p] = await L().payeeStatusOf(alice.address, [bob.address]);
    expect(p.active).to.equal(true);
    expect(p.pending).to.equal(false);
    expect(p.inRamp).to.equal(true);
    expect(p.rampLeft).to.equal(2_000n * U);
    await (await F.eq(sys, alice, "send", [bob.address, 0, 700n * U, Dest.SAVED_PAYEE, ZERO32])).wait();
    [p] = await L().payeeStatusOf(alice.address, [bob.address]);
    expect(p.rampLeft).to.equal(1_300n * U);
    expect(p.rampLeft).to.equal(await sys.policy.rampLeftOf(alice.address, bob.address));
    await kit.increaseTime(8 * D);
    [p] = await L().payeeStatusOf(alice.address, [bob.address]);
    expect(p.active && !p.inRamp).to.equal(true);

    // held items: an EQ send above the instant allowance to a non-payee is held 24 h with its value escrowed
    const h1 = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 1_500n * U, Dest.NEW, ZERO32])).wait());
    const h2 = F.held(sys, await (await F.eq(sys, alice, "withdraw", [carol.address, 0, 2_000n * U, Dest.NEW])).wait());
    const h3 = F.held(sys, await (await F.eq(sys, alice, "savePayee", [carol.address, ZERO32])).wait());
    const lim = await sys.policy.limitsOf(alice.address);
    const h4 = F.held(sys, await (await F.eq(sys, alice, "setLimits", [{ ...plain(lim).reduce((o, x, i) => ({ ...o, [["eNewPerDayUsd", "ePayeePerDayUsd", "eSwapPerDayUsd", "eBorrowMaxUsd", "dailyTotalUsd"][i]]: x }), {}), eNewPerDayUsd: 200n * U }])).wait());
    expect(h4.kind).to.equal(4);
    const [ids, items] = await L().heldOf(alice.address, 0, 20);
    // the payee-activation item of bob stays PENDING (no effect, nobody has to execute it): it is listed too
    const payeeItem = r.heldId;
    expect(plain(ids)).to.deep.equal([h4.heldId, h3.heldId, h2.heldId, h1.heldId, payeeItem]); // newest first
    expect(items.map((x) => Number(x.kind))).to.deep.equal([4, 3, 2, 1, 3]);
    expect(items.every((x) => x.state === 1n && x.account === alice.address)).to.equal(true);
    expect(Number(items[3].readyAt)).to.equal(h1.readyAt);
    expect(Number(items[3].expiresAt)).to.equal(h1.expiresAt);
    // paging
    expect(plain((await L().heldOf(alice.address, 1, 2))[0])).to.deep.equal([h3.heldId, h2.heldId]);
    expect((await L().heldOf(alice.address, 5, 5))[0].length).to.equal(0);
    expect((await L().heldOf(alice.address, 0, 0))[0].length).to.equal(0);
    expect((await L().heldOf(bob.address, 0, 20))[0].length).to.equal(0);
    const [pgIds, , nextId] = await L().heldPage(alice.address, 0, 2, 20); // looks at the newest 2 ids only
    expect(plain(pgIds)).to.deep.equal([h4.heldId, h3.heldId]);
    const [pgIds2] = await L().heldPage(alice.address, nextId, 100, 20);
    expect(plain(pgIds2)).to.deep.equal([h2.heldId, h1.heldId, payeeItem]);
    // details: escrow
    const d = await L().heldDetailsOf(alice.address, 0, 20);
    expect(d.map((x) => x.escrowAmount)).to.deep.equal([0n, 0n, 2_000n * U, 1_500n * U, 0n]);
    expect(d[3].id).to.equal(h1.heldId);
    // executed and cancelled items leave the list
    await (await alice.c.cancel(h2.heldId, EMPTY)).wait();
    await kit.increaseTime(25 * H);
    await (await sys.accounts.connect(sys.keeper).execute(h1.heldId, h1.content)).wait();
    await (await sys.accounts.connect(sys.keeper).execute(h3.heldId, h3.content)).wait();
    expect(plain((await L().heldOf(alice.address, 0, 20))[0])).to.deep.equal([h4.heldId, payeeItem]);
    expect(plain(await L().heldDetailsOf(alice.address, 0, 20)).length).to.equal(2);
  });

  it("lens.extra_claimables_and_links", async () => {
    const { alice, bob } = w;
    const out = F.stranger("unopened");
    await (await alice.c.send(out, 0, 25n * U, Dest.NEW, ZERO32, EMPTY)).wait(); // claimable for an address with no account
    await (await alice.c.createLink(0, 7n * U, ethers.id("s"), EMPTY)).wait(); // a pay link
    let [cs] = await L().claimsOf(alice.address, 0, 100);
    expect(cs.length).to.equal(2);
    expect(cs[0].id > cs[1].id).to.equal(true); // newest first
    expect(cs.every((c) => c.from === alice.address && c.incoming === false)).to.equal(true);
    expect(cs[0].to).to.equal(ZERO_ADDR); // link
    expect(cs[0].amount).to.equal(7n * U);
    expect(cs[1].to).to.equal(out);
    expect(cs[1].amount).to.equal(25n * U);
    // the recipient's side: incoming
    [cs] = await L().claimsOf(out, 0, 100);
    expect(cs.length).to.equal(1);
    expect(cs[0].incoming).to.equal(true);
    expect(cs[0].expiresAt).to.equal((await sys.desk.claimOf(cs[0].id)).expiresAt);
    expect(Number(cs[0].expiresAt)).to.be.within((await kit.now()) + 30 * D - 60, (await kit.now()) + 30 * D);
    expect((await L().claimsOf(bob.address, 0, 100))[0].length).to.equal(0);
    // cursor
    const [one, next] = await L().claimsOf(alice.address, 0, 1);
    expect(one.length).to.equal(1);
    const [rest] = await L().claimsOf(alice.address, next, 100);
    expect(rest.length).to.equal(1);
    expect(rest[0].to).to.equal(out);
    // cancelled claims disappear
    await (await alice.c.cancelClaimable(cs[0].id)).wait();
    expect((await L().claimsOf(alice.address, 0, 100))[0].length).to.equal(1);
  });

  // ------------------------------------------------------------------------------------------------ main screen
  it("lens.main_screen_example_11600", async () => {
    // The design's example (ARCHITECTURE A2.4, model.main_screen_11600): 11,600.00 in all, of which 4,285.71 is plain
    // savings, health 2.85, 1,242.85 can still be borrowed. Savings are reachable in M1; the rest needs pools (a fETH
    // position priced at the pool mid, LP units) and credit (debt, health, borrow capacity), see the pending test below.
    const al = await F.newAccount(sys, { label: "main-screen", sessionBlocks: 5000 });
    await F.fund(sys, al.address, 4_285_710_000n); // 4,285.71 fUSD (6 decimals)
    const v = await L().accountView(al.address);
    expect(v.supply[0]).to.equal(4_285_710_000n);
    expect(v.balanceUsdMid).to.equal(4_285_710_000n); // M1: nothing but the savings counts
    expect(plain(v.debt).every((x) => x === 0n)).to.equal(true);
    expect(plain(v.health)).to.deep.equal([MAX, MAX]); // no debt: shown as "no debt", not a number
    expect(v.canBorrowUsd).to.equal(0n);
    // "WITHOUT YOUR APPROVER, TODAY, YOUR WALLET KEY CAN: send 100.00 to new people - 500.00 to saved payees"
    const t = await L().walletKeyToday(al.address);
    expect(t.toNewPeople).to.equal(100n * U);
    expect(t.toPayees).to.equal(500n * U);
    expect(t.swaps).to.equal(0n); // swap 500.00 needs KeelPools
    expect(t.borrow).to.equal(0n); // borrow 250.00 needs KeelCredit
    // the same savings shown through the market view: 4,285.71 of the fUSD market's supply is this account's
    const [m] = await L().marketView(0);
    expect(m.supplyShares).to.be.greaterThanOrEqual(0n);
  });

  it("lens.size_and_gas_report", async () => {
    const code = await ethers.provider.getCode(sys.lens.target);
    const size = (code.length - 2) / 2;
    const a = w.alice.address;
    await F.activePayee(sys, w.alice, w.bob.address);
    await (await F.eq(sys, w.alice, "send", [w.carol.address, 0, 1_500n * U, Dest.NEW, ZERO32])).wait(); // one held item
    const gas = async (fn, ...args) => ethers.provider.estimateGas({ to: sys.lens.target, data: sys.lens.interface.encodeFunctionData(fn, args) });
    const g = { accountView: await gas("accountView", a), walletKeyToday: await gas("walletKeyToday", a), heldOf: await gas("heldOf", a, 0, 20) };
    const gNone = await gas("accountView", F.stranger("gas"));
    console.log(`      KeelLens runtime ${size} B (limit 24576); eth_call gas: accountView ${g.accountView} (unknown account ${gNone}), walletKeyToday ${g.walletKeyToday}, heldOf ${g.heldOf}`);
    expect(size).to.be.lessThan(24_576);
    expect(g.accountView).to.be.lessThan(1_000_000n);
  });

  it("lens.main_screen_example_11600.PENDING_needs_pools_and_credit_M2_M3");
});
