"use strict";
// P13 A1: freeze, sends, withdrawals, holds and execution, non-fUSD valuation, the recovery sheet,
// against the real merged system (fixture.js).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");

const { Dest, EMPTY, U, H, D, ZERO32, rv } = F;
const MAXU64 = 2n ** 64n - 1n;

/** I17: KeelPolicy's ledger shares equal the sum of its recorded escrows (per asset). */
async function expectI17(sys, asset = 0) {
  const [shares] = await sys.ledger.supplyOf(asset, sys.policy.target);
  expect(shares, "I17").to.equal(await sys.policy.escrowTotal(asset));
}

describe("accounts: money, holds, freeze, sheet", function () {
  let sys, w, snap;
  before(async () => {
    sys = await F.deploySystem();
    w = await F.world(sys);
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => {
    await kit.rpc("evm_revert", [snap]);
    snap = await kit.rpc("evm_snapshot");
  });

  const A = () => sys.accounts;
  const sendE = (acct, to, amount, dest = Dest.NEW) => acct.c.send(to, 0, amount, dest, ZERO32, EMPTY);
  const heldSend = async (acct, to, amount) => F.held(sys, await (await F.eq(sys, acct, "send", [to, 0, amount, Dest.NEW, ZERO32])).wait());
  const toReady = async (h) => { const n = await kit.now(); if (h.readyAt > n) await kit.increaseTime(h.readyAt - n); };

  // ---------------------------------------------------------------- freeze
  it("accounts.freeze_blocks_outflows_and_held_execution", async () => {
    const { alice, bob, carol } = w;
    await F.activePayee(sys, alice, bob.address);
    const h = await heldSend(alice, carol.address, 2_000n * U);
    const hw = F.held(sys, await (await F.eq(sys, alice, "withdraw", [carol.address, 0, 2_000n * U, Dest.NEW])).wait());
    const hl = F.held(sys, await (await F.eq(sys, alice, "setLimits", [{ eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 250n * U, dailyTotalUsd: 25_000n * U }])).wait());
    await (await alice.c.freeze()).wait();
    expect(await A().frozenUntil(alice.address)).to.equal(MAXU64);
    expect(await A().sessionUntil(alice.address)).to.equal(0n);
    const lim = { eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 250n * U, dailyTotalUsd: 25_000n * U };
    // E (the session is gone, and the freeze is checked first)
    await rv(sys, sendE(alice, carol.address, 1n * U), "AccountFrozen");
    await rv(sys, alice.c.withdraw(bob.address, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "AccountFrozen");
    await rv(sys, alice.c.createLink(0, 2n * U, ethers.id("s"), EMPTY), "AccountFrozen");
    await rv(sys, alice.c.postMemo(ZERO32, "0x"), "AccountFrozen");
    // EQ that moves value or raises authority: even with both keys
    await rv(sys, F.eq(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "send", [bob.address, 0, 1n * U, Dest.SAVED_PAYEE, ZERO32]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "withdraw", [bob.address, 0, 1n * U, Dest.SAVED_PAYEE]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "createLink", [0, 2n * U, ethers.id("s")]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "savePayee", [carol.address, ZERO32]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "setLimits", [lim]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "setSafeAccount", [bob.address, ethers.id("t")]), "AccountFrozen");
    await rv(sys, F.eq(sys, alice, "startSession", [(await kit.blockNumber()) + 50]), "AccountFrozen");
    await rv(sys, alice.c.startSession((await kit.blockNumber()) + 50, EMPTY), "AccountFrozen");
    // matured held outflows and raises do not execute; they stay pending and cancellable
    await kit.increaseTime(2 * D + 10);
    await rv(sys, A().connect(sys.keeper).execute(h.heldId, h.content), "AccountFrozen");
    await rv(sys, A().connect(sys.keeper).execute(hw.heldId, hw.content), "AccountFrozen");
    await rv(sys, A().connect(sys.keeper).execute(hl.heldId, hl.content), "AccountFrozen");
    for (const x of [h, hw, hl]) expect((await sys.policy.heldItem(x.heldId)).state).to.equal(1n);
    expect(await sys.ledger.connect(sys.keeper).supplyOf(0, carol.address)).to.deep.equal([0n, 0n]);
    // after unfreeze (EQ) the owner decides: execution works again
    await (await F.eq(sys, alice, "unfreeze", [undefined])).wait();
    await (await A().connect(sys.keeper).execute(h.heldId, h.content)).wait();
    expect((await sys.policy.heldItem(h.heldId)).state).to.equal(2n);
    await expectI17(sys);
  });

  it("accounts.freeze_allows_cancel_repay_sheet_shrink", async () => {
    const safe = await F.keyedWallet(sys, "safe-fz");
    const user = await F.keyedWallet(sys, "user-fz");
    const chain = F.sheetChain(user.address, "seed/fz");
    await kit.acceptSafe(A(), safe.address, user.address);
    await (await F.eq(sys, user, "open", [chain.tip, safe.address])).wait();
    await F.login(sys, user);
    await F.fund(sys, user.address, 5_000n * U);
    const { bob, carol } = w;
    await F.activePayee(sys, user, bob.address);
    const h1 = await heldSend(user, carol.address, 1_500n * U); // 1,000 qStranger is free: the whole 1,500 is held
    const h2 = await heldSend(user, carol.address, 1_200n * U);
    const r = await (await sendE(user, ethers.Wallet.createRandom().address, 10n * U)).wait(); // a claimable
    const claimId = F.events(r, sys.desk, "ClaimableCreated")[0].args.id;
    await (await user.c.freeze()).wait();
    // every cancel works while frozen: EQ cancel, QR cancel, cancelClaimable
    await (await F.eq(sys, user, "cancel", [h1.heldId])).wait();
    await (await F.eq(sys, user, "cancelFor", [user.address, h2.heldId], { from: sys.stranger })).wait();
    await (await user.c.cancelClaimable(claimId)).wait();
    expect(await F.bal(sys, user.address)).to.equal(5_000n * U);
    // shrink-only actions: no session needed
    await (await user.c.removePayee(bob.address)).wait();
    await (await user.c.setLimits({ eNewPerDayUsd: 10n * U, ePayeePerDayUsd: 10n * U, eSwapPerDayUsd: 10n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 1_000n * U }, EMPTY)).wait();
    await (await user.c.invalidateNonces(9, 1)).wait();
    await (await user.c.endSession()).wait();
    await (await user.c.freeze()).wait(); // idempotent
    // deposits keep working while frozen
    await F.fund(sys, user.address, 1n * U);
    // repay is phase A3 (no debt can exist in M1); it is never refused for freeze reasons there
    const I = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
    await rv(sys, user.wallet.sendTransaction({ to: A().target, data: I.encodeFunctionData("repay", [0, 1n]) }), "PhaseNotDeployed");
    // the sheet works while frozen
    await (await A().connect(sys.stranger).sheetMove(user.address, chain.pre(1))).wait();
    expect(await F.bal(sys, safe.address)).to.equal(5_001n * U);
    // and the owner can unfreeze with the strong key (owner freeze is max; the sheet's 72 h is folded into it)
    await (await F.eq(sys, user, "unfreeze", [undefined])).wait();
    expect(await A().frozenUntil(user.address)).to.equal(0n);
  });

  // ---------------------------------------------------------------- withdrawals and sends
  it("accounts.withdraw_e_to_unsaved_refused", async () => {
    const { alice, bob, carol } = w;
    const out = ethers.Wallet.createRandom().address;
    await rv(sys, alice.c.withdraw(out, 0, 1n * U, Dest.NEW, EMPTY), "OutsideNeedsPayee");
    await rv(sys, alice.c.withdraw(out, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "NotSavedPayee");
    // a pending (not yet active) payee does not count
    await (await F.eq(sys, alice, "savePayee", [out, ZERO32])).wait();
    await rv(sys, alice.c.withdraw(out, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "NotSavedPayee");
    await kit.increaseTime(24 * H);
    await (await alice.c.withdraw(out, 0, 7n * U, Dest.SAVED_PAYEE, EMPTY)).wait();
    expect(await sys.fUSD.balanceOf(out)).to.equal(7n * U);
    // within ePayee (500/day)
    await rv(sys, alice.c.withdraw(out, 0, 494n * U, Dest.SAVED_PAYEE, EMPTY), "LimitExceeded", 2);
    // the wallet key cannot make it a payee faster, nor route NEW through a send to a non-Keel address as tokens
    await rv(sys, alice.c.savePayee(carol.address, ZERO32, EMPTY), "PhoneKeyRequired");
    // EQ may withdraw to an unsaved address (qStranger)
    await (await F.eq(sys, alice, "withdraw", [carol.address, 0, 3n * U, Dest.NEW])).wait();
    expect(await sys.fUSD.balanceOf(carol.address)).to.equal(3n * U);
    void bob;
  });

  it("accounts.withdraw_to_self_or_system_refused", async () => {
    const { alice, bob } = w;
    await F.activePayee(sys, alice, bob.address);
    const sysAddrs = [ethers.ZeroAddress, alice.address, A().target, sys.ledger.target, sys.policy.target, sys.render.target, sys.params.target, sys.desk.target];
    for (const to of sysAddrs) {
      for (const dest of [Dest.SAVED_PAYEE, Dest.NEW]) {
        await rv(sys, F.eq(sys, alice, "withdraw", [to, 0, 1n * U, dest]), "BadDestination");
        await rv(sys, F.eq(sys, alice, "send", [to, 0, 1n * U, dest, ZERO32]), "BadDestination");
      }
      await rv(sys, alice.c.withdraw(to, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "BadDestination");
      await rv(sys, alice.c.send(to, 0, 1n * U, Dest.NEW, ZERO32, EMPTY), "BadDestination");
    }
    // zero amounts are refused
    await rv(sys, F.eq(sys, alice, "withdraw", [bob.address, 0, 0n, Dest.SAVED_PAYEE]), "BadAmount");
    await rv(sys, alice.c.send(bob.address, 0, 0n, Dest.NEW, ZERO32, EMPTY), "BadAmount");
    // a deposit box is allowed: it is a deposit for its owner
    const box = await sys.factory.boxOf(bob.address);
    await (await F.eq(sys, alice, "withdraw", [box, 0, 25n * U, Dest.NEW])).wait();
    expect(await sys.fUSD.balanceOf(box)).to.equal(25n * U);
    await (await sys.ledger.connect(sys.keeper).flush(bob.address, 0)).wait();
    expect(await F.bal(sys, bob.address)).to.equal(25n * U);
  });

  it("accounts.send_new_eq_over_1000_held_and_escrowed", async () => {
    const { alice, carol } = w;
    const out = ethers.Wallet.createRandom().address;
    // 1,000 fUSD to new people goes now (qStranger)
    await (await F.eq(sys, alice, "send", [out, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    expect(await F.bal(sys, alice.address)).to.equal(9_000n * U);
    // the next unit is held: the whole send, with its shares escrowed in KeelPolicy
    const r = await (await F.eq(sys, alice, "send", [carol.address, 0, 2_500n * U, Dest.NEW, ethers.id("m")])).wait();
    const h = F.held(sys, r);
    expect(h.kind).to.equal(1);
    expect(h.readyAt - (await kit.now())).to.equal(24 * H);
    expect(h.expiresAt - h.readyAt).to.equal(7 * D);
    expect(F.events(r, A(), "Sent")).to.have.length(0);
    expect(await F.bal(sys, alice.address)).to.equal(6_500n * U);
    const [, esc] = await sys.policy.escrowOf(h.heldId);
    expect(esc).to.equal(await sys.ledger.toShares(0, 2_500n * U, true));
    expect(await F.bal(sys, sys.policy.target)).to.equal(2_500n * U);
    await expectI17(sys);
    const [to, asset, amount, dest, memo] = ethers.AbiCoder.defaultAbiCoder().decode(["address", "uint8", "uint256", "uint8", "bytes32"], h.content);
    expect([to, asset, amount, dest, memo]).to.deep.equal([carol.address, 0n, 2_500n * U, 1n, ethers.id("m")]);
    // it counted against the daily total at queue time
    const al = await sys.policy.allowancesOf(alice.address);
    expect(al.totalDay).to.equal(25_000n * U - 3_500n * U);
    expect(al.qStrangerDay).to.equal(0n);
    // more held items, an E cancel returns the escrow (not the total charge)
    const h2 = await heldSend(alice, carol.address, 1n * U);
    await (await alice.c.cancel(h2.heldId, EMPTY)).wait();
    expect(await F.bal(sys, alice.address)).to.equal(6_500n * U);
    await expectI17(sys);
    // the wallet key alone can never create a hold: E above eNew is refused outright
    await rv(sys, sendE(alice, carol.address, 101n * U), "LimitExceeded", 1);
  });

  it("accounts.execute_by_stranger_after_24h", async () => {
    const { alice, bob } = w;
    await (await F.eq(sys, alice, "send", [bob.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait(); // use up qStranger
    const outsider = ethers.Wallet.createRandom().connect(ethers.provider);
    await kit.rpc("hardhat_setBalance", [outsider.address, "0x" + (10n ** 20n).toString(16)]);
    const hs = await heldSend(alice, outsider.address, 1_200n * U); // to a non-Keel address: a claimable at execution
    const hb = await heldSend(alice, bob.address, 300n * U); // to a Keel account: shares
    const tokenDest = ethers.Wallet.createRandom().address;
    const hw = F.held(sys, await (await F.eq(sys, alice, "withdraw", [tokenDest, 0, 400n * U, Dest.NEW])).wait());
    const K = A().connect(sys.stranger);
    await rv(sys, K.execute(hs.heldId, hs.content), "HeldNotExecutable");
    await kit.rpc("evm_setNextBlockTimestamp", ["0x" + (hs.readyAt - 1).toString(16)]);
    await rv(sys, K.execute(hs.heldId, hs.content), "HeldNotExecutable"); // one second early
    await toReady(hs);
    // wrong content (another recipient) is refused
    const bad = ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint8", "uint256", "uint8", "bytes32"], [sys.stranger.address, 0, 1_200n * U, 1, ZERO32]);
    await rv(sys, K.execute(hs.heldId, bad), "HeldNotExecutable");
    const r = await (await K.execute(hs.heldId, hs.content)).wait();
    const cid = F.events(r, sys.desk, "ClaimableCreated")[0].args.id;
    await rv(sys, K.execute(hs.heldId, hs.content), "HeldNotExecutable");
    await (await sys.desk.connect(outsider).claim(cid)).wait();
    expect(await sys.fUSD.balanceOf(outsider.address)).to.equal(1_200n * U);
    await (await K.execute(hb.heldId, hb.content)).wait();
    expect(await F.bal(sys, bob.address)).to.equal(1_300n * U);
    await (await K.execute(hw.heldId, hw.content)).wait();
    expect(await sys.fUSD.balanceOf(tokenDest)).to.equal(400n * U);
    expect(await F.bal(sys, sys.policy.target)).to.equal(0n);
    await expectI17(sys);
    // a cancelled item cannot execute (qStranger has rolled over: use it up again first)
    await (await F.eq(sys, alice, "send", [bob.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    const hx = await heldSend(alice, bob.address, 5n * U);
    await (await F.eq(sys, alice, "cancel", [hx.heldId])).wait();
    await kit.increaseTime(25 * H);
    await rv(sys, K.execute(hx.heldId, hx.content), "HeldNotExecutable");
    // expired: 7 days after readyAt, execution is refused and anyone returns the escrow
    await (await F.eq(sys, alice, "send", [bob.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    const he = await heldSend(alice, bob.address, 6n * U);
    await kit.increaseTime(24 * H + 7 * D + 1);
    await rv(sys, K.execute(he.heldId, he.content), "HeldNotExecutable");
    const b0 = await F.bal(sys, alice.address);
    await (await sys.policy.connect(sys.stranger).expire(he.heldId)).wait();
    expect(await F.bal(sys, alice.address)).to.equal(b0 + 6n * U);
    await expectI17(sys);
  });

  // ---------------------------------------------------------------- sheet
  it("accounts.sheet_moves_whole_position_freezes_72h", async () => {
    const safe = await F.keyedWallet(sys, "safe-mv");
    const user = await F.keyedWallet(sys, "user-mv");
    const chain = F.sheetChain(user.address, "seed/mv");
    await kit.acceptSafe(A(), safe.address, user.address);
    await (await F.eq(sys, user, "open", [chain.tip, safe.address])).wait();
    await F.login(sys, user);
    await F.fund(sys, user.address, 9_000n * U);
    await F.activePayee(sys, user, w.bob.address);
    await (await F.eq(sys, user, "send", [w.carol.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    const h = await heldSend(user, w.carol.address, 2_000n * U); // escrowed
    const r = await (await A().connect(sys.stranger).sheetMove(user.address, chain.pre(1))).wait();
    const ev = F.events(r, A(), "SheetMoved")[0];
    expect([ev.args.account, ev.args.safeAccount, ev.args.usesLeft]).to.deep.equal([user.address, safe.address, 7n]);
    // the whole position, including the escrow of the cancelled held item, is at the safe account
    expect(await F.bal(sys, user.address)).to.equal(0n);
    expect(await F.bal(sys, safe.address)).to.equal(8_000n * U);
    expect((await sys.policy.heldItem(h.heldId)).state).to.equal(3n);
    await expectI17(sys);
    // session over, frozen 72 h, payees cleared
    expect(await A().sessionUntil(user.address)).to.equal(0n);
    const fz = await A().frozenUntil(user.address);
    expect(fz).to.equal(BigInt(await kit.now()) + 72n * 3600n);
    expect(await sys.policy.isActivePayee(user.address, w.bob.address)).to.equal(false);
    await rv(sys, sendE(user, w.bob.address, 1n * U), "AccountFrozen");
    await rv(sys, F.eq(sys, user, "startSession", [(await kit.blockNumber()) + 40]), "AccountFrozen");
    // a second use of the sheet freezes again and never shortens
    await (await F.fund(sys, user.address, 3n * U));
    await kit.increaseTime(H);
    await (await A().connect(sys.stranger).sheetMove(user.address, chain.pre(2))).wait();
    expect(await A().frozenUntil(user.address)).to.equal(BigInt(await kit.now()) + 72n * 3600n);
    expect(await F.bal(sys, safe.address)).to.equal(8_003n * U);
    // after 72 h the account works again (with no balance)
    await kit.increaseTime(72 * H + 1);
    await F.login(sys, user);
    await rv(sys, sendE(user, w.bob.address, 1n * U), "InsufficientBalance");
  });

  it("accounts.sheet_frontrun_cannot_redirect", async () => {
    const safe = await F.keyedWallet(sys, "safe-fr");
    const user = await F.keyedWallet(sys, "user-fr");
    const chain = F.sheetChain(user.address, "seed/fr");
    await kit.acceptSafe(A(), safe.address, user.address);
    await (await F.eq(sys, user, "open", [chain.tip, safe.address])).wait();
    await F.login(sys, user);
    await F.fund(sys, user.address, 2_000n * U);
    const thief = sys.stranger;
    // wrong preimages: a random one, the tip itself, and one that skips a step
    await rv(sys, A().connect(thief).sheetMove(user.address, ethers.id("guess")), "BadSheet");
    await rv(sys, A().connect(thief).sheetMove(user.address, chain.tip), "BadSheet");
    await rv(sys, A().connect(thief).sheetMove(user.address, chain.pre(2)), "BadSheet");
    // the preimage is bound to the account: it cannot move another account's position (bob has no sheet; dave has his own)
    const dave = await F.keyedWallet(sys, "dave-fr");
    const dchain = F.sheetChain(dave.address, "seed/fr"); // same seed words, different account
    await kit.acceptSafe(A(), safe.address, dave.address);
    await (await F.eq(sys, dave, "open", [dchain.tip, safe.address])).wait();
    await rv(sys, A().connect(thief).sheetMove(dave.address, chain.pre(1)), "BadSheet");
    await rv(sys, A().connect(thief).sheetMove(w.bob.address, chain.pre(1)), "NoSafeAccount");
    // whoever submits the revealed preimage first, the destination is the committed safe account
    await (await A().connect(thief).sheetMove(user.address, chain.pre(1))).wait();
    expect(await F.bal(sys, safe.address)).to.equal(2_000n * U);
    expect(await F.bal(sys, thief.address)).to.equal(0n);
    // the revealed preimage is spent: a replay fails, and the wallet key cannot re-point the sheet
    await rv(sys, A().connect(thief).sheetMove(user.address, chain.pre(1)), "BadSheet");
    await rv(sys, user.c.setSafeAccount(thief.address, ethers.id("t"), EMPTY), "AccountFrozen");
  });

  it("accounts.e_send_nonfusd_valued_high", async () => {
    const s2 = await F.deploySystem({ pools: true });
    const al = await F.newAccount(s2, { label: "nonfusd" });
    const to = await F.newAccount(s2, { label: "nonfusd-to", session: false });
    const ETH = 10n ** 8n; // fETH has 8 decimals here
    await F.fund(s2, al.address, 10n * ETH, 1);
    // fUSD base units per fETH base unit, x 1e18: spot 2,000, pO 2,500, high24 3,000 fUSD per fETH
    const px = (usd) => (usd * U * 10n ** 18n) / ETH;
    await (await s2.pools.setOracle(1, px(2000n), px(2500n), px(3000n))).wait();
    // 0.04 fETH = 80 fUSD at spot, 120 at high24: refused (eNew 100)
    await rv(s2, al.c.send(to.address, 1, 4n * ETH / 100n, Dest.NEW, ZERO32, EMPTY), "LimitExceeded", 1);
    // 0.03 fETH = 90 fUSD at high24: accepted, and charged as 90
    await (await al.c.send(to.address, 1, 3n * ETH / 100n, Dest.NEW, ZERO32, EMPTY)).wait();
    expect((await s2.policy.allowancesOf(al.address)).eNewDay).to.equal(10n * U);
    expect((await s2.ledger.supplyOf(1, to.address)).amount).to.equal(3n * ETH / 100n);
    // the maximum is taken whichever input is highest (spot pumped above the 24 h high)
    await (await s2.pools.setOracle(1, px(5000n), px(2500n), px(3000n))).wait();
    await rv(s2, al.c.send(to.address, 1, ETH / 400n, Dest.NEW, ZERO32, EMPTY), "LimitExceeded", 1); // 12.5 at 5,000
    // value rounds up: one base unit of fETH is worth > 0 fUSD base units, so it is charged (never free)
    await (await s2.pools.setOracle(1, px(1n), px(1n), px(1n))).wait();
    const before = (await s2.policy.allowancesOf(al.address)).eNewDay;
    await (await al.c.send(to.address, 1, 1n, Dest.NEW, ZERO32, EMPTY)).wait();
    expect((await s2.policy.allowancesOf(al.address)).eNewDay).to.equal(before - 1n);
    // a claimable or link of a non-fUSD asset must be worth >= 1 fUSD (KeelAccounts enforces it; ClaimDesk cannot value it)
    const outsider = ethers.Wallet.createRandom().address;
    await rv(s2, al.c.send(outsider, 1, ETH / 2n, Dest.NEW, ZERO32, EMPTY), "BadAmount"); // 0.5 fUSD at price 1
    await rv(s2, al.c.createLink(1, ETH / 2n, ethers.id("s"), EMPTY), "BadAmount");
    await (await al.c.send(outsider, 1, 2n * ETH, Dest.NEW, ZERO32, EMPTY)).wait(); // 2 fUSD
    // an asset without a pool cannot be valued
    await expect(al.c.send(to.address, 3, 1n, Dest.NEW, ZERO32, EMPTY)).to.be.revertedWithCustomError(s2.pools, "NoLiquidity");
    // in an M1 deployment (no pools) every non-fUSD outflow is UnknownAsset (D69)
    await rv(sys, w.alice.c.send(w.bob.address, 1, 1n, Dest.NEW, ZERO32, EMPTY), "UnknownAsset");
  });
});
