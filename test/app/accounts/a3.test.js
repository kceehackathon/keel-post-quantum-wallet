"use strict";
// P13 A3: borrow, setCollateral, repay, setAutoRepay, liquidate (pool sale; liquidator mode deleted, C2) through KeelAccounts ->
// KeelAccountsExt (delegatecall), and the health-after rule on every value-reducing path, against the REAL M3 system
// (fixture_m3.js: real KeelCredit, KeelPools, KeelLedger, KeelPolicy, KeelParams, KeelRender R3), with real
// ML-DSA-87 signatures. Rules: v2 (MODEL_FINDINGS F7 and the KeelCredit NatSpec), overriding A6.2 rows 6-8.
// Planned test names, adapted where the rule changed:
//   accounts.borrow_e_250_and_h2  -> accounts.borrow_wallet_key_refused (v2: the wallet key cannot borrow at all);
//   accounts.borrow_eq_h1, accounts.e_collateral_swap_or_send_needs_h2, accounts.liquidate_mode_a_needs_liquidator_mode,
//   accounts.repay_works_frozen_without_session: unchanged names.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const M = require("./fixture_m3");
const rj = require("../../../sdk/keel/render");

const { Dest, EMPTY, U, H, D, ZERO32, rv } = F;
const { ETH, WAD, P0, LIQ, MAXU } = M;
const BPS = 10_000n;

describe("accounts A3: borrowing through KeelAccounts (real M3 system)", function () {
  this.timeout(0);
  let sys, snap;
  before(async () => {
    sys = await M.deployM3();
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => {
    await kit.rpc("evm_revert", [snap]);
    snap = await kit.rpc("evm_snapshot");
  });
  const A = () => sys.accounts;
  let n = 0;
  /** A fresh account with deposits, collateral flags (EQ) and an EQ borrow. Its owner first switches borrowing on
   *  (borrow limit `o.limit`, default the hard maximum; held 48 h, P13 A3b); `o.limit === 0n` leaves it off. */
  async function borrower(o = {}) {
    const b = await F.newAccount(sys, { label: `a3-b-${o.label ?? ""}-${++n}`, sessionBlocks: 17_000 });
    if (o.limit !== 0n) await M.enableBorrowing(sys, b, o.limit ?? M.MAX_BORROW_LIMIT);
    if (o.u) await F.fund(sys, b.address, o.u, 0);
    if (o.x) await F.fund(sys, b.address, o.x, 1);
    if (o.lp) {
      const s = await M.spotWad(sys);
      await (await F.eq(sys, b, "addLiquidity", [0, o.lp, (o.lp * s) / WAD + 10n, 0n])).wait();
    }
    if (o.collU) await (await F.eq(sys, b, "setCollateral", [[0, false], true])).wait();
    if (o.collX) await (await F.eq(sys, b, "setCollateral", [[1, false], true])).wait();
    if (o.collLP) await (await F.eq(sys, b, "setCollateral", [[0, true], true])).wait();
    let d = o.borrowU;
    if (o.targetH) {
      // capacity before any debt = the weighted collateral value c (fUSD); an in-place fUSD borrow adds 0.8 of
      // itself to c when fUSD is collateral: H = (c + 0.8 D) / D, else H = c / D
      const c = (await sys.credit.borrowCapacity(b.address)).eqUsd;
      const h = BigInt(Math.round(o.targetH * 10_000));
      d = o.collU ? (c * BPS) / (h - 8_000n) : (c * BPS) / h;
    }
    if (d) await (await F.eq(sys, b, "borrow", [0, d])).wait();
    return b;
  }
  const hcf = async (a) => (await M.health(sys, a)).hCf;

  it("accounts.borrow_eq_h1", async () => {
    const b = await borrower({ x: 2n * ETH, collX: true });
    const cap = (await sys.credit.borrowCapacity(b.address)).eqUsd;
    expect(cap).to.be.greaterThan(2_000n * U);
    // more than the strong key's capacity: health after < 1.00, refused, nothing changes
    await rv(sys, F.eq(sys, b, "borrow", [0, cap + 10n * U]), "Unhealthy");
    expect(await M.debtOf(sys, b.address)).to.equal(0n);
    // within it: the borrowed fUSD lands in the account's own balance, health after >= 1.00
    const amt = cap - 5n * U;
    const r = await (await F.eq(sys, b, "borrow", [0, amt])).wait();
    expect(await F.bal(sys, b.address, 0)).to.equal(amt);
    expect(await M.debtOf(sys, b.address)).to.be.at.least(amt);
    const h = await hcf(b.address);
    expect(h).to.be.at.least(BPS);
    expect(h).to.be.below(10_300n);
    const ev = r.logs.map((l) => { try { return sys.credit.interface.parseLog(l); } catch (_) { return null; } }).find((e) => e && e.name === "Borrowed");
    expect(ev.args.by).to.equal(2n); // Authority.EQ
    // the wallet-key debt stock is untouched (v2: always 0)
    expect(await sys.policy.eDebtOf(b.address)).to.equal(0n);
    // refused while frozen; the signed text is the R3 BORROW text
    const data = await F.sign(sys, b, "borrow", [0, 1n * U]);
    expect(ethers.toUtf8String(await A().render(b.address, data)).split("\n")[0]).to.equal("KEEL v1 BORROW");
    await (await b.c.freeze()).wait();
    await rv(sys, F.sendData(sys, b.wallet, data), "AccountFrozen");
    await rv(sys, F.eq(sys, b, "borrow", [0, 1n * U]), "AccountFrozen");
  });

  it("accounts.borrow_wallet_key_refused (ADV)", async () => {
    // build plan: accounts.borrow_e_250_and_h2; v2 (F7): the wallet key cannot borrow any amount
    const b = await borrower({ x: 2n * ETH, u: 5_000n * U, collX: true, collU: true });
    for (const amt of [1n, 50n * U, 250n * U, 1_000n * U]) await rv(sys, b.c.borrow(0, amt, EMPTY), "PhoneKeyRequired");
    await rv(sys, b.c.borrow(1, ETH / 100n, EMPTY), "PhoneKeyRequired");
    // outside the session the answer is the same (no limit is learnt); while frozen the freeze answers first
    await (await b.c.endSession()).wait();
    await rv(sys, b.c.borrow(0, 50n * U, EMPTY), "PhoneKeyRequired");
    // a made-up signature is not a strong key
    await rv(sys, b.c.borrow(0, 50n * U, { nonce: 777n, deadlineBlock: (await kit.blockNumber()) + 5, sig: ethers.hexlify(ethers.randomBytes(4627)) }), "BadSignature");
    // a signature of ANOTHER account over this account's text does not verify
    const other = await F.newAccount(sys, { label: "a3-other", session: false });
    await rv(sys, F.sendData(sys, b.wallet, await F.sign(sys, b, "borrow", [0, 50n * U], { key: kit.keyOf(other.address) })), "BadSignature");
    await (await b.c.freeze()).wait();
    await rv(sys, b.c.borrow(0, 50n * U, EMPTY), "AccountFrozen");
    expect(await M.debtOf(sys, b.address)).to.equal(0n);
    expect(await sys.ledger.debtMask(b.address)).to.equal(0n);
    expect(await sys.policy.eDebtOf(b.address)).to.equal(0n);
    // KeelCredit refuses E as well (its own check, defence in depth): KeelAccounts never forwards E
    expect((await sys.credit.borrowCapacity(b.address)).eUsd).to.equal(0n);
  });

  it("accounts.set_collateral_wallet_key_refused (ADV)", async () => {
    const b = await borrower({ x: 2n * ETH, u: 3_000n * U, collU: true });
    const m0 = await sys.ledger.collateralMask(b.address);
    await rv(sys, b.c.setCollateral([1, false], true, EMPTY), "PhoneKeyRequired");
    await rv(sys, b.c.setCollateral([0, false], false, EMPTY), "PhoneKeyRequired");
    await rv(sys, b.c.setCollateral([0, true], true, EMPTY), "PhoneKeyRequired");
    await (await b.c.endSession()).wait();
    await rv(sys, b.c.setCollateral([1, false], true, EMPTY), "PhoneKeyRequired");
    expect(await sys.ledger.collateralMask(b.address)).to.equal(m0);
    // the strong key may: on (also while frozen, A6.2 row 8), off refused while frozen and below H_CF 1.00
    await (await F.eq(sys, b, "borrow", [0, 1_500n * U])).wait();
    await rv(sys, F.eq(sys, b, "setCollateral", [[0, false], false]), "Unhealthy");
    await (await b.c.freeze()).wait();
    await rv(sys, b.c.setCollateral([1, false], true, EMPTY), "PhoneKeyRequired"); // "on" is not paused by a freeze
    await rv(sys, b.c.setCollateral([0, false], false, EMPTY), "AccountFrozen");
    await (await F.eq(sys, b, "setCollateral", [[1, false], true])).wait();
    await rv(sys, F.eq(sys, b, "setCollateral", [[1, false], false]), "AccountFrozen");
    expect(await sys.ledger.collateralMask(b.address)).to.equal(m0 | 2n);
  });

  it("accounts.e_collateral_swap_or_send_needs_h2 (ADV, D20)", async () => {
    // fUSD collateral, 1,000 fUSD of debt, H_CF = 0.8 x 2,565 / 1,000 = 2.052
    const b = await borrower({ u: 1_565n * U, collU: true, borrowU: 1_000n * U });
    expect(await hcf(b.address)).to.be.within(20_400n, 20_600n);
    const thief = await F.newAccount(sys, { label: "a3-thief", session: false });
    // wallet-key sends / swaps that would leave H_CF below 2.00 are refused, nothing moves (80 fUSD: H 2.05 -> 1.99)
    const b0 = await F.bal(sys, b.address, 0);
    await rv(sys, b.c.send(thief.address, 0, 80n * U, Dest.NEW, ZERO32, EMPTY), "Unhealthy");
    await rv(sys, b.c.swap(0, true, 80n * U, 0n, EMPTY), "Unhealthy");
    await rv(sys, b.c.createLink(0, 80n * U, ethers.id("l"), EMPTY), "Unhealthy");
    expect(await F.bal(sys, b.address, 0)).to.be.at.least(b0);
    // small enough to stay >= 2.00: accepted, and the health after is >= 2.00
    await (await b.c.send(thief.address, 0, 5n * U, Dest.NEW, ZERO32, EMPTY)).wait();
    expect(await hcf(b.address)).to.be.at.least(20_000n);
    // the strong key may go down to 1.00 (and no further)
    await (await F.eq(sys, b, "send", [thief.address, 0, 500n * U, Dest.NEW, ZERO32])).wait();
    expect(await hcf(b.address)).to.be.within(BPS, 20_000n);
    // fETH collateral: an everyday sale of the collateral is a reduction too
    const x = await borrower({ x: ETH, collX: true, targetH: 2.02 });
    expect(await hcf(x.address)).to.be.within(20_000n, 20_400n);
    await rv(sys, x.c.swap(0, false, ETH / 25n, 0n, EMPTY), "Unhealthy");
    await rv(sys, x.c.send(thief.address, 1, ETH / 34n, Dest.NEW, ZERO32, EMPTY), "Unhealthy");
    await (await x.c.swap(0, false, ETH / 10_000n, 0n, EMPTY)).wait();
    expect(await hcf(x.address)).to.be.at.least(20_000n);
    // the borrowed fUSD itself is not collateral here: spending it does not lower H_CF and is allowed
    await (await x.c.send(thief.address, 0, 50n * U, Dest.NEW, ZERO32, EMPTY)).wait();
  });

  it("accounts.held_outflow_checks_health_at_queue_and_execute (ADV)", async () => {
    // fETH collateral (2 fETH), 2,000 fUSD borrowed and spent down to 200 left: the strong key's held outflows of fETH
    const b = await borrower({ x: 2n * ETH, collX: true, borrowU: 2_000n * U });
    const carol = await F.newAccount(sys, { label: "a3-carol", session: false });
    const out = ethers.Wallet.createRandom().address;
    // use up qStranger so every further strong-key outflow is held (24 h, escrowed)
    await (await F.eq(sys, b, "send", [carol.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    // at queue time: a held send / withdraw of the collateral that would leave H_CF < 1.00 is refused, nothing escrowed
    await rv(sys, F.eq(sys, b, "send", [carol.address, 1, ETH, Dest.NEW, ZERO32]), "Unhealthy");
    await rv(sys, F.eq(sys, b, "withdraw", [out, 1, ETH, Dest.NEW]), "Unhealthy");
    expect((await sys.ledger.supplyOf(1, sys.policy.target)).amount).to.equal(0n);
    // one that leaves H_CF just above 1.00 is queued
    const hs = F.held(sys, await (await F.eq(sys, b, "send", [carol.address, 1, ETH / 4n, Dest.NEW, ZERO32])).wait());
    const hw = F.held(sys, await (await F.eq(sys, b, "withdraw", [out, 1, ETH / 20n, Dest.NEW])).wait());
    expect(hs.kind).to.equal(1); expect(hw.kind).to.equal(2);
    const hq = await hcf(b.address);
    expect(hq).to.be.at.least(BPS);
    console.log(`      after queueing: H_CF ${Number(hq) / 1e4}`);
    // 24 h later the price has fallen 25% and stayed (pO followed): the account is below 1.00 without the escrow;
    // executing either item would move value out of an account that no longer backs its debt: refused, both pending
    await M.reach(sys, (P0 * 75n) / 100n);
    await M.holdFor(sys, (P0 * 75n) / 100n, 24 * H + 60);
    expect(await hcf(b.address)).to.be.below(BPS);
    await rv(sys, A().connect(sys.keeper).execute(hs.heldId, hs.content), "Unhealthy");
    await rv(sys, A().connect(sys.keeper).execute(hw.heldId, hw.content), "Unhealthy");
    expect(Number((await sys.policy.heldItem(hs.heldId)).state)).to.equal(1);
    expect(Number((await sys.policy.heldItem(hw.heldId)).state)).to.equal(1);
    // the owner cancels (wallet key, quota): the escrow returns and is collateral again
    const x0 = await F.bal(sys, b.address, 1);
    await (await b.c.cancel(hs.heldId, EMPTY)).wait();
    expect((await F.bal(sys, b.address, 1)) - x0).to.be.at.least(ETH / 4n - 1n);
    // after repaying, the remaining item executes (the rule passes again)
    await F.fund(sys, b.address, 2_000n * U, 0);
    await (await A().connect(b.wallet).repay(0, MAXU)).wait();
    expect(await sys.ledger.debtMask(b.address)).to.equal(0n);
    await (await A().connect(sys.keeper).execute(hw.heldId, hw.content)).wait();
    expect(await sys.fETH.balanceOf(out)).to.equal(ETH / 20n);
  });

  // every value-reducing path of an account with debt, with the authority that can take it: an amount that would
  // drop H_CF below that authority's threshold is refused (Unhealthy), a small one is accepted and leaves H_CF at or
  // above the threshold. The table is the audit table of the P13 A3 report.
  it("accounts.every_value_reducing_path_checks_health (ADV)", async () => {
    const thief = await F.newAccount(sys, { label: "a3-path-thief", session: false });
    const out = ethers.Wallet.createRandom().address;
    let base = await kit.rpc("evm_snapshot");
    // account shapes: [label, deposits/flags, threshold]
    const E2 = 20_000n, Q1 = BPS;
    const shapes = {
      // fUSD collateral only (fETH held, not collateral): H_CF 2.05 / 1.03
      uE: { u: 1_565n * U, x: ETH / 10n, collU: true, targetH: 2.05, th: E2 },
      uQ: { u: 300n * U, x: ETH / 10n, collU: true, targetH: 1.03, th: Q1 },
      // fETH collateral only (the borrowed fUSD is not collateral)
      xE: { x: ETH, collX: true, targetH: 2.02, th: E2 },
      xQ: { x: ETH, collX: true, targetH: 1.02, th: Q1 },
      // LP collateral only (X and fUSD not collateral)
      lpE: { x: 2n * ETH, u: 7_000n * U, lp: 2n * ETH, collLP: true, targetH: 2.05, th: E2 },
      lpQ: { x: ETH / 2n, u: 2_000n * U, lp: ETH / 2n, collLP: true, targetH: 1.03, th: Q1 },
      // fETH collateral, fUSD held but not collateral, LP not collateral (adding liquidity lowers H_CF)
      addQ: { u: 3_000n * U, x: ETH, collX: true, targetH: 1.03, th: Q1 },
    };
    const payee = ethers.Wallet.createRandom().address;
    const lpOf = (a) => sys.pools.lpOf(0, a.address);
    // [path, shape, (account, big) => tx]
    const paths = [
      ["E send to a Keel account (fUSD)", "uE", (a, big) => a.c.send(thief.address, 0, big ? 80n * U : 1n * U, Dest.NEW, ZERO32, EMPTY)],
      ["E send claimable (fUSD)", "uE", (a, big) => a.c.send(out, 0, big ? 80n * U : 2n * U, Dest.NEW, ZERO32, EMPTY)],
      ["E createLink (fUSD)", "uE", (a, big) => a.c.createLink(0, big ? 80n * U : 2n * U, ethers.id(`l${big}`), EMPTY)],
      ["E withdraw to saved payee (fUSD)", "uE", (a, big) => a.c.withdraw(payee, 0, big ? 80n * U : 1n * U, Dest.SAVED_PAYEE, EMPTY), "payee"],
      ["E swap buy (spends fUSD collateral)", "uE", (a, big) => a.c.swap(0, true, big ? 80n * U : 1n * U, 0n, EMPTY)],
      ["E send fETH collateral", "xE", (a, big) => a.c.send(thief.address, 1, big ? ETH / 40n : ETH / 100_000n, Dest.NEW, ZERO32, EMPTY)],
      ["E swap sell fETH collateral", "xE", (a, big) => a.c.swap(0, false, big ? ETH / 25n : ETH / 100_000n, 0n, EMPTY)],
      ["E removeLiquidity of LP collateral", "lpE", async (a, big) => a.c.removeLiquidity(0, (await lpOf(a)) / (big ? 20n : 10_000n), 0n, 0n, EMPTY)],
      ["EQ send instant (fUSD)", "uQ", (a, big) => F.eq(sys, a, "send", [thief.address, 0, big ? 80n * U : 1n * U, Dest.NEW, ZERO32])],
      ["EQ send held (fUSD)", "uQ", (a, big) => F.eq(sys, a, "send", [thief.address, 0, big ? 80n * U : 1n * U, Dest.NEW, ZERO32]), "stranger"],
      ["EQ withdraw instant (fUSD)", "uQ", (a, big) => F.eq(sys, a, "withdraw", [out, 0, big ? 80n * U : 1n * U, Dest.NEW])],
      ["EQ withdraw held (fUSD)", "uQ", (a, big) => F.eq(sys, a, "withdraw", [out, 0, big ? 80n * U : 1n * U, Dest.NEW]), "stranger"],
      ["EQ send held (fETH collateral)", "xQ", (a, big) => F.eq(sys, a, "send", [thief.address, 1, big ? ETH / 20n : ETH / 100_000n, Dest.NEW, ZERO32]), "stranger"],
      ["EQ createLink (fUSD)", "uQ", (a, big) => F.eq(sys, a, "createLink", [0, big ? 80n * U : 2n * U, ethers.id(`q${big}`)])],
      ["EQ swap sell fETH collateral", "xQ", (a, big) => F.eq(sys, a, "swap", [0, false, big ? ETH / 20n : ETH / 100_000n, 0n])],
      ["EQ swap buy (spends fUSD collateral)", "uQ", (a, big) => F.eq(sys, a, "swap", [0, true, big ? 80n * U : 1n * U, 0n])],
      ["EQ removeLiquidity of LP collateral", "lpQ", async (a, big) => F.eq(sys, a, "removeLiquidity", [0, (await lpOf(a)) / (big ? 12n : 10_000n), 0n, 0n])],
      ["EQ addLiquidity of fUSD/fETH collateral", "addQ", async (a, big) => { const s = await M.spotWad(sys); const xx = big ? ETH / 10n : ETH / 10_000n; return F.eq(sys, a, "addLiquidity", [0, xx, (xx * s) / WAD + 10n, 0n]); }],
      ["EQ zapIn of fETH collateral", "addQ", (a, big) => F.eq(sys, a, "zapIn", [0, true, big ? ETH / 10n : ETH / 10_000n, 0n])],
      ["EQ setCollateral off (KeelCredit, 1.00)", "addQ", (a, big) => F.eq(sys, a, "setCollateral", [[big ? 1 : 0, false], false]), "noUsd"],
    ];
    const rows = [];
    const bad = [];
    for (const [label, shape, fn, extra] of paths) {
      await kit.rpc("evm_revert", [base]);
      base = await kit.rpc("evm_snapshot");
      const s = shapes[shape];
      const a = await borrower({ ...s, label: shape });
      if (extra === "payee") await F.activePayee(sys, a, payee);
      if (extra === "stranger") { await F.fund(sys, a.address, 1_000n * U, 0); await (await F.eq(sys, a, "send", [thief.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait(); }
      if (extra === "noUsd") { /* the fUSD flag is on but the balance is 0 after the borrow? keep as is */ }
      await F.login(sys, a, 5_000);
      const h0 = await hcf(a.address);
      let big = "ok", small = "ok", hAfter = 0n;
      try { await (await fn(a, true)).wait(); big = "ACCEPTED"; } catch (e) { big = (String(e.message).match(/custom error '([A-Za-z]+)/) || [])[1] ?? "revert"; }
      try { await (await fn(a, false)).wait(); hAfter = await hcf(a.address); } catch (e) { small = (String(e.message).match(/custom error '([A-Za-z]+)/) || [])[1] ?? "revert"; }
      rows.push([label, Number(s.th) / 1e4, (Number(h0) / 1e4).toFixed(3), big, small, (Number(hAfter) / 1e4).toFixed(3)]);
      if (big !== "Unhealthy") bad.push(`${label}: large reduction ${big}`);
      if (small !== "ok") bad.push(`${label}: small reduction refused ${small}`);
      else if (hAfter < s.th) bad.push(`${label}: health after ${hAfter} below ${s.th}`);
    }
    await kit.rpc("evm_revert", [base]);
    console.log(`      ${"path".padEnd(42)} min  H before  large      small  H after`);
    for (const r of rows) console.log(`      ${r[0].padEnd(42)} ${String(r[1]).padEnd(4)} ${r[2].padEnd(9)} ${r[3].padEnd(10)} ${r[4].padEnd(6)} ${r[5]}`);
    expect(bad, bad.join("\n")).to.deep.equal([]);
  });

  it("accounts.liquidate_pool_sale_only_liquidator_balance_untouched (ADV, C2 fix)", async () => {
    // FORMAL_SAFETY C2: liquidator mode and the repay-and-take mode were deleted. The only liquidation is the pool
    // sale: anyone may call it, the borrower's collateral is sold, and the caller's own balance never repays anyone.
    const b = await borrower({ x: 2n * ETH, collX: true, borrowU: 2_700n * U });
    const plain = await F.newAccount(sys, { label: "a3-plain", sessionBlocks: 17_000 });
    await F.fund(sys, plain.address, 50_000n * U, 0);
    await F.fund(sys, plain.address, 1n * ETH, 1);
    await M.reach(sys, (P0 * 70n) / 100n);
    expect((await M.health(sys, b.address)).hLt).to.be.below(BPS);
    await (await sys.credit.connect(sys.keeper).noteUnhealthy(b.address)).wait();
    await kit.increaseTime(1801);
    await M.keeperPoke(sys);
    await M.pushTo(sys, (P0 * 70n) / 100n);
    // the old selectors do not exist any more: setLiquidatorMode(bool, PQAuth) and the five-argument liquidate
    const old = new ethers.Interface(["function setLiquidatorMode(bool on, (uint256 nonce, uint64 deadlineBlock, bytes sig) a)",
      "function liquidate(address account, uint8 debt, (uint8 id, bool isPool) c, uint256 maxRepay, uint8 mode)"]);
    for (const data of [old.encodeFunctionData("setLiquidatorMode", [true, EMPTY]), old.encodeFunctionData("liquidate", [b.address, 0, [1, false], MAXU, 0])]) {
      await expect(plain.wallet.sendTransaction({ to: A().target, data })).to.be.revertedWithCustomError(A(), "PhaseNotDeployed");
    }
    expect(A().interface.getFunction("setLiquidatorMode")).to.equal(null);
    // KeelCredit itself is not callable
    await rv(sys, sys.credit.connect(sys.stranger).liquidate(sys.stranger.address, b.address, 0, [1, false], MAXU), "Unauthorized");
    // an open account liquidates: its fUSD and fETH supply do not fall (it may only gain the keeper fee)
    const d0 = await M.debtOf(sys, b.address);
    const u0 = await F.bal(sys, plain.address, 0), x0 = await F.bal(sys, plain.address, 1);
    await (await plain.c.liquidate(b.address, 0, [1, false], MAXU)).wait();
    expect(d0 - (await M.debtOf(sys, b.address)), "debt repaid by the sale").to.be.greaterThan(0n);
    expect(await F.bal(sys, plain.address, 0), "liquidator fUSD").to.be.at.least(u0);
    expect(await F.bal(sys, plain.address, 1), "liquidator fETH").to.equal(x0);
    // anyone (an unopened address) may liquidate too, the fee paid as tokens
    await M.pushTo(sys, (P0 * 60n) / 100n);
    await M.reach(sys, (P0 * 60n) / 100n);
    await (await sys.credit.connect(sys.keeper).noteUnhealthy(b.address)).wait();
    await kit.increaseTime(1801);
    await M.keeperPoke(sys);
    await M.pushTo(sys, (P0 * 60n) / 100n);
    if ((await M.health(sys, b.address)).hLt < BPS) {
      const f0 = await sys.fUSD.balanceOf(sys.stranger.address);
      await (await A().connect(sys.stranger).liquidate(b.address, 0, [1, false], MAXU)).wait();
      expect(await sys.fUSD.balanceOf(sys.stranger.address)).to.be.greaterThan(f0);
    }
  });

  it("accounts.repay_works_frozen_without_session", async () => {
    const b = await borrower({ x: 2n * ETH, u: 3_000n * U, collX: true, borrowU: 1_000n * U });
    const d0 = await M.debtOf(sys, b.address);
    // no session, frozen: repay still works (msg.sender only). (There is no pause any more: KeelParams has no setter.)
    await (await b.c.endSession()).wait();
    await (await b.c.freeze()).wait();
    await (await A().connect(b.wallet).repay(0, 100n * U)).wait();
    expect(await M.debtOf(sys, b.address)).to.be.below(d0);
    await (await A().connect(b.wallet).repay(0, 100n * U)).wait();
    // nobody can repay someone else's debt from their balance (D29): repay has no account argument; a stranger's
    // call touches only its own (empty) position
    const other = await F.newAccount(sys, { label: "a3-other-repayer", session: false }).catch(() => null);
    void other;
    const d1 = await M.debtOf(sys, b.address);
    await expect(A().connect(sys.stranger).repay(0, 100n * U)).to.be.reverted;
    expect(await M.debtOf(sys, b.address)).to.equal(d1);
    // the whole debt (type(uint256).max = all, rounded up)
    await (await A().connect(b.wallet).repay(0, MAXU)).wait();
    expect(await sys.ledger.debtMask(b.address)).to.equal(0n);
    expect(await sys.policy.eDebtOf(b.address)).to.equal(0n);
  });

  it("accounts.auto_repay_switch", async () => {
    const b = await borrower({ x: 2n * ETH, collX: true, borrowU: 1_000n * U });
    await (await b.c.setAutoRepay(true)).wait();
    expect((await sys.policy.flagsOf(b.address)).autoRepay).to.equal(true);
    const d0 = await M.debtOf(sys, b.address);
    await F.fund(sys, b.address, 300n * U, 0); // a box deposit repays first
    expect(await M.debtOf(sys, b.address)).to.be.below(d0 - 290n * U);
    await (await b.c.setAutoRepay(false)).wait();
    expect((await sys.policy.flagsOf(b.address)).autoRepay).to.equal(false);
    await (await b.c.endSession()).wait();
    await rv(sys, b.c.setAutoRepay(true), "NoSession");
  });

  it("accounts.sheet_move_refused_with_debt_moves_balances_only", async () => {
    // C1 fix (docs/FORMAL_SAFETY.md): a sheet move never carries debt or collateral switches. While the account has
    // any debt the move is refused (Unhealthy; repay always works); afterwards only balances and pool units move, and
    // nothing of the safe account other than its balances changes.
    const safe = await F.newAccount(sys, { label: "a3-safe" }); // an open, funded Keel account with its own debt
    await M.enableBorrowing(sys, safe, 2_000n * U);
    await F.fund(sys, safe.address, 1n * ETH, 1);
    await (await F.eq(sys, safe, "setCollateral", [[1, false], true])).wait();
    await (await F.eq(sys, safe, "borrow", [0, 300n * U])).wait();
    const v = await F.keyedWallet(sys, "a3-sheet");
    const chain = F.sheetChain(v.address, "a3/sheet");
    await rv(sys, F.eq(sys, v, "open", [chain.tip, safe.address]), "SafeNotAccepted");
    await (await A().connect(safe.wallet).acceptAsSafe(v.address, true)).wait();
    await (await F.eq(sys, v, "open", [chain.tip, safe.address])).wait();
    await M.enableBorrowing(sys, v, 2_000n * U);
    await F.fund(sys, v.address, 2n * ETH, 1);
    await F.fund(sys, v.address, 500n * U, 0);
    await (await F.eq(sys, v, "setCollateral", [[1, false], true])).wait();
    await (await F.eq(sys, v, "setCollateral", [[0, false], true])).wait();
    await (await F.eq(sys, v, "borrow", [0, 1_500n * U])).wait();
    const snap = async (a) => ({ s0: (await sys.ledger.supplyOf(0, a)).shares, s1: (await sys.ledger.supplyOf(1, a)).shares,
      d0: (await sys.ledger.debtOf(0, a)).shares, d1: (await sys.ledger.debtOf(1, a)).shares, mask: await sys.ledger.collateralMask(a),
      dmask: await sys.ledger.debtMask(a), limits: (await sys.policy.limitsOf(a)).map((x) => x) });
    const before = await snap(safe.address);
    await rv(sys, A().connect(sys.stranger).sheetMove(v.address, chain.pre(1)), "Unhealthy");
    expect(await snap(safe.address)).to.deep.equal(before);
    // repay works (no session, no signature) and then the move goes through, balances only
    await (await A().connect(v.wallet).repay(0, MAXU)).wait();
    expect(await sys.ledger.debtMask(v.address)).to.equal(0n);
    const vLimits = (await sys.policy.limitsOf(v.address)).map((x) => x);
    const vs = await snap(v.address);
    await (await A().connect(sys.stranger).sheetMove(v.address, chain.pre(1))).wait();
    const after = await snap(safe.address);
    expect(after.d0).to.equal(before.d0);
    expect(after.d1).to.equal(before.d1);
    expect(after.dmask).to.equal(before.dmask);
    expect(after.mask, "the safe account's collateral mask is never written").to.equal(before.mask);
    expect(after.limits).to.deep.equal(before.limits);
    expect(after.s0).to.equal(before.s0 + vs.s0);
    expect(after.s1).to.equal(before.s1 + vs.s1);
    // the moved-from account keeps its limits (never reset to the defaults by a move)
    expect((await sys.policy.limitsOf(v.address)).map((x) => x)).to.deep.equal(vLimits);
    // the safe account stops accepting: later sheet moves into it are refused
    await (await A().connect(safe.wallet).acceptAsSafe(v.address, false)).wait();
    await kit.increaseTime(73 * H);
    await rv(sys, A().connect(sys.stranger).sheetMove(v.address, chain.pre(2)), "SafeNotAccepted");
  });

  // ---------------------------------------------------------------- P13 A3b: the borrow limit
  const limitsWith = async (acct, borrowLimit) => {
    const cur = await sys.policy.limitsOf(acct.address);
    return { eNewPerDayUsd: cur.eNewPerDayUsd, ePayeePerDayUsd: cur.ePayeePerDayUsd, eSwapPerDayUsd: cur.eSwapPerDayUsd, eBorrowMaxUsd: borrowLimit, dailyTotalUsd: cur.dailyTotalUsd };
  };

  it("accounts.borrow_limit_default_0_refuses_every_borrow (ADV)", async () => {
    const b = await borrower({ x: 2n * ETH, u: 5_000n * U, collX: true, collU: true, limit: 0n });
    expect((await sys.params.defaultLimits()).eBorrowMaxUsd).to.equal(0n);
    expect((await sys.policy.limitsOf(b.address)).eBorrowMaxUsd).to.equal(0n);
    // every strong-key borrow, fUSD or fETH, any size the other rules accept: LimitExceeded(5)
    for (const [asset, amt] of [[0, 50n * U], [0, 1_000n * U], [1, ETH / 40n], [1, ETH / 4n]]) {
      await rv(sys, F.eq(sys, b, "borrow", [asset, amt]), "LimitExceeded", 5);
    }
    expect(await sys.ledger.debtMask(b.address)).to.equal(0n);
    // collateral on / off stays allowed; the wallet key still answers PhoneKeyRequired first
    await (await F.eq(sys, b, "setCollateral", [[1, false], false])).wait();
    await (await F.eq(sys, b, "setCollateral", [[1, false], true])).wait();
    await rv(sys, b.c.borrow(0, 50n * U, EMPTY), "PhoneKeyRequired");
    // nobody can give new accounts a borrow limit: the default is a constant 0 and KeelParams has no setter
    expect(sys.params.interface.getFunction("setDefaultLimits"), "KeelParams.setDefaultLimits").to.equal(null);
  });

  it("accounts.borrow_limit_raise_held_48h_cancellable_then_enforced", async () => {
    const b = await borrower({ x: 2n * ETH, collX: true, limit: 0n });
    // the wallet key alone cannot raise it; above the hard maximum is refused
    await rv(sys, b.c.setLimits(await limitsWith(b, 1_000n * U), EMPTY), "BadLimits");
    await rv(sys, F.eq(sys, b, "setLimits", [await limitsWith(b, M.MAX_BORROW_LIMIT + 1n)]), "BadLimits");
    // the signed text states the new limit and that it takes effect only after 48 hours
    const data = await F.sign(sys, b, "setLimits", [await limitsWith(b, 1_000n * U)]);
    const text = ethers.toUtf8String(await A().render(b.address, data)).split("\n");
    expect(text).to.include("Borrowing limit (all debt) 1000.00 fUSD");
    expect(text).to.include("Any raise takes effect only after 48 hours, cancellable");
    // a raise is a RAISE_LIMITS item held 48 h, cancellable by the wallet key (E) and by the Approver key (EQ)
    const q = async (v) => F.held(sys, await (await F.eq(sys, b, "setLimits", [await limitsWith(b, v)])).wait());
    const h1 = await q(1_000n * U);
    expect(h1.kind).to.equal(F.Kind.RAISE_LIMITS);
    expect(h1.readyAt - (await kit.now())).to.be.within(48 * H - 5, 48 * H);
    await (await b.c.cancel(h1.heldId, EMPTY)).wait();
    const h2 = await q(1_000n * U);
    await (await F.eq(sys, b, "cancel", [h2.heldId])).wait();
    for (const h of [h1, h2]) expect(Number((await sys.policy.heldItem(h.heldId)).state)).to.equal(3); // CANCELLED
    // not before 48 h: the item is not executable and borrowing stays off
    const h3 = await q(1_000n * U);
    await M.warm(sys, h3.readyAt - (await kit.now()) - 120, 6 * H);
    await rv(sys, A().execute(h3.heldId, h3.content), "HeldNotExecutable");
    await rv(sys, F.eq(sys, b, "borrow", [0, 100n * U]), "LimitExceeded", 5);
    await M.warm(sys, 240, 120);
    await (await A().connect(sys.stranger).execute(h3.heldId, h3.content)).wait();
    expect((await sys.policy.limitsOf(b.address)).eBorrowMaxUsd).to.equal(1_000n * U);
    // enforced on the whole debt after the borrow
    await (await F.eq(sys, b, "borrow", [0, 900n * U])).wait();
    await rv(sys, F.eq(sys, b, "borrow", [0, 101n * U]), "LimitExceeded", 5);
    await (await F.eq(sys, b, "borrow", [0, 95n * U])).wait();
    expect(await M.debtOf(sys, b.address)).to.be.at.most(1_000n * U);
  });

  it("accounts.borrow_limit_lowering_instant_voids_pending_raise", async () => {
    const b = await borrower({ x: 2n * ETH, collX: true, limit: 2_000n * U });
    const h = F.held(sys, await (await F.eq(sys, b, "setLimits", [await limitsWith(b, 5_000n * U)])).wait());
    // lowering: no signature, no session needed, instant
    await (await b.c.endSession()).wait();
    await (await b.c.setLimits(await limitsWith(b, 500n * U), EMPTY)).wait();
    expect((await sys.policy.limitsOf(b.address)).eBorrowMaxUsd).to.equal(500n * U);
    await M.warm(sys, 49 * H, 6 * H);
    // the raise queued before the lowering can never apply (it would overwrite the lowering)
    await rv(sys, A().execute(h.heldId, h.content), "HeldNotExecutable");
    expect((await sys.policy.limitsOf(b.address)).eBorrowMaxUsd).to.equal(500n * U);
    await rv(sys, F.eq(sys, b, "borrow", [0, 600n * U]), "LimitExceeded", 5);
    await (await F.eq(sys, b, "borrow", [0, 450n * U])).wait();
  });

  it("accounts.borrow_limit_counts_volatile_debt_at_pHi", async () => {
    // the pool is pushed to 1.2 x P0 until pO follows, then back to P0: pHi keeps the peak, so fETH debt counts at
    // the peak, never at today's lower price
    const b = await borrower({ u: 6_000n * U, collU: true, limit: 1_000n * U });
    await M.reach(sys, (P0 * 12n) / 10n);
    await M.reach(sys, P0);
    const pHi = (await sys.pools.oracleExt(0)).pHiWad;
    expect(pHi).to.be.above((P0 * 115n) / 100n);
    const x = (800n * U * WAD) / P0; // 800 fUSD of fETH at P0, about 960 at pHi
    await (await F.eq(sys, b, "borrow", [1, x])).wait();
    const xv = ((await M.debtOf(sys, b.address, 1)) * pHi + WAD - 1n) / WAD;
    expect(xv).to.be.above(900n * U);
    // at P0 the whole debt would be 800 + 100 = 900 (within 1,000); at pHi it is above 1,000: refused
    await rv(sys, F.eq(sys, b, "borrow", [0, 100n * U]), "LimitExceeded", 5);
    const room = 1_000n * U - xv - 1n * U;
    if (room >= 50n * U) await (await F.eq(sys, b, "borrow", [0, room])).wait();
  });

  it("accounts.render_r3_equals_verified_bytes", async () => {
    const b = await borrower({ x: 2n * ETH, u: 1_000n * U });
    const ctx = {
      chainId: 31337,
      assetInfo: (id) => [{ symbol: "fUSD", decimals: 6, token: sys.fUSD.target }, { symbol: "fETH", decimals: 18, token: sys.fETH.target }][id],
      poolAsset: (p) => (p === 0 ? 1 : null),
    };
    const calls = [["borrow", [0, 1_234_567n]], ["borrow", [1, 10n ** 15n + 7n]], ["setCollateral", [[1, false], true]], ["setCollateral", [[0, true], false]],
      ["setCollateral", [[0, false], true]], ["setCollateral", [[0, false], false]]];
    for (const [fn, args] of calls) {
      const data = await F.sign(sys, b, fn, args);
      const text = await A().render(b.address, data);
      expect(text, fn).to.equal(ethers.hexlify(rj.render(ctx, A().target, b.address, data)));
      expect(ethers.toUtf8String(text).split("\n")[2]).to.equal(`App ${A().target}`);
    }
    const bt = ethers.toUtf8String(await A().render(b.address, await F.sign(sys, b, "borrow", [0, 1_500_000_000n]))).split("\n");
    expect(bt.slice(4, 7)).to.deep.equal(["Borrow 1500.00 fUSD", `Token ${sys.fUSD.target}`, "If this account's health falls below 1.00, its collateral can be sold to repay the debt"]);
    // and the verified bytes are these: each strong-key A3 action lands with a signature over exactly this text
    for (const [fn, args] of [["setCollateral", [[1, false], true]], ["borrow", [0, 1_000n * U]], ["setCollateral", [[0, true], true]]]) {
      await (await F.sendData(sys, b.wallet, await F.sign(sys, b, fn, args))).wait();
    }
    expect(await M.debtOf(sys, b.address)).to.be.at.least(1_000n * U);
    // a signature over the text of another A3 function (same nonce and deadline) does not verify
    const d1 = await F.sign(sys, b, "borrow", [0, 1n * U, { nonce: 99_999n, deadlineBlock: (await kit.blockNumber()) + 50 }]);
    const wrong = sys.accounts.interface.encodeFunctionData("setCollateral", [[1, false], false, sys.accounts.interface.decodeFunctionData("borrow", d1)[2]]);
    await rv(sys, F.sendData(sys, b.wallet, wrong), "BadSignature");
  });

  it("accounts.a3_selectors_reach_the_extension_only_with_credit", async () => {
    // M3: the A3 selectors run in the extension (their own errors, not PhaseNotDeployed)
    const b = await F.newAccount(sys, { label: "a3-sel" });
    await rv(sys, A().connect(b.wallet).repay(0, 0n), "BadAmount");
    await rv(sys, b.c.borrow(0, 1n, EMPTY), "PhoneKeyRequired");
    // the extension refuses to run as itself, for every A3 function
    const E = sys.ext;
    await expect(E.borrow(0, 1n, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.setCollateral([0, false], true, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.repay(0, 1n)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.setAutoRepay(true)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.liquidate(b.address, 0, [1, false], 1n)).to.be.revertedWithCustomError(E, "Unauthorized");
    expect(await E.CREDIT()).to.equal(sys.credit.target);
    // later phases are still refused
    const I = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
    await rv(sys, b.wallet.sendTransaction({ to: A().target, data: I.encodeFunctionData("setAgent", [b.address, EMPTY]) }), "PhaseNotDeployed");
  });

  it("accounts.gas_report_A3", async () => {
    const rows = [];
    const g = async (label, p) => { const r = await (await p).wait(); rows.push([label, Number(r.gasUsed)]); return r; };
    // P13 A3b: switching borrowing on (raise of the borrow limit, held 48 h) and its execution
    const gl = await F.newAccount(sys, { label: "a3-gas-limit", session: false });
    const hh = F.held(sys, await g("EQ setLimits raise borrow limit (queued)", F.eq(sys, gl, "setLimits", [await limitsWith(gl, 1_000n * U)])));
    await M.warm(sys, hh.readyAt - (await kit.now()) + 1, 6 * H);
    await g("execute RAISE_LIMITS (ANY)", A().connect(sys.stranger).execute(hh.heldId, hh.content));
    await g("M setLimits lower borrow limit (instant)", gl.c.setLimits(await limitsWith(gl, 500n * U), EMPTY));
    const b = await borrower({ x: 2n * ETH, u: 2_000n * U });
    await g("EQ setCollateral on (fETH)", F.eq(sys, b, "setCollateral", [[1, false], true]));
    await g("EQ borrow fUSD (first)", F.eq(sys, b, "borrow", [0, 1_000n * U]));
    await kit.increaseTime(H);
    await g("EQ borrow fUSD (second)", F.eq(sys, b, "borrow", [0, 100n * U]));
    await kit.increaseTime(H);
    await g("repay (M, partial)", A().connect(b.wallet).repay(0, 100n * U));
    await g("E setAutoRepay", b.c.setAutoRepay(true));
    await (await b.c.setAutoRepay(false)).wait();
    await g("E send with debt (health rule)", b.c.send(sys.saver.address, 0, 10n * U, Dest.NEW, ZERO32, EMPTY));
    // liquidations end to end
    const v2 = await borrower({ x: ETH, collX: true, targetH: 1.04, label: "gv2" });
    await M.reach(sys, (P0 * 70n) / 100n);
    for (const v of [v2]) await (await sys.credit.connect(sys.keeper).noteUnhealthy(v.address)).wait();
    await kit.increaseTime(1801);
    await M.keeperPoke(sys);
    await M.pushTo(sys, (P0 * 70n) / 100n);
    await g("liquidate (ANY, pool sale)", A().connect(sys.keeper).liquidate(v2.address, 0, [1, false], MAXU));
    await F.fund(sys, b.address, 2_000n * U, 0);
    await g("repay (M, all)", A().connect(b.wallet).repay(0, MAXU));
    for (const [l, v] of rows) console.log(`      ${l.padEnd(40)} ${String(v).padStart(8)}`);
    const get = (l) => rows.find((r) => r[0] === l)[1];
    // A10 + 25%: borrow EQ 600k -> 750k; liquidate mode B 650k -> 812.5k (repay's 90k is below the ledger's own
    // repay plus the refresh A8.5 requires: reported, see the credit gas test)
    expect(get("EQ borrow fUSD (second)")).to.be.at.most(750_000);
    expect(get("liquidate (ANY, pool sale)")).to.be.at.most(812_500);
  });
});
