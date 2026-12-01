"use strict";
// P13 A1: onboarding, sessions, the strong-key check (Q), relayed (QR) paths and key changes, against the real
// merged system (fixture.js). Every signature is real ML-DSA-87 registered with the base mock after verifying.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const rj = require("../../../sdk/keel/render");

const { Dest, EMPTY, U, ZERO32, rv } = F;

describe("accounts: onboarding, sessions, strong key", function () {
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
  const garbageAuth = async (n = 77n) => ({ nonce: n, deadlineBlock: BigInt((await kit.blockNumber()) + 50), sig: ethers.hexlify(ethers.randomBytes(4627)) });

  // ---------------------------------------------------------------- open
  it("accounts.open_pins_registered_key", async () => {
    const { carol } = w;
    const pk = kit.keyOf(carol.address).publicKey;
    const pkHash = ethers.keccak256(pk);
    expect(await A().isOpen(carol.address)).to.equal(false);
    const data = await F.sign(sys, carol, "open", [ZERO32, ethers.ZeroAddress]);
    const text = ethers.toUtf8String(await A().render(carol.address, data));
    expect(text).to.include(`KEEL v1 OPEN ACCOUNT`);
    expect(text).to.include(`Key ${pkHash}`);
    const r = await (await F.sendData(sys, carol.wallet, data)).wait();
    const ev = F.events(r, A(), "AccountOpened")[0];
    expect(ev.args.account).to.equal(carol.address);
    expect(ev.args.pkHash).to.equal(pkHash);
    expect(await A().isOpen(carol.address)).to.equal(true);
    expect(await A().pinnedKeyHash(carol.address)).to.equal(pkHash);
    expect(await A().sessionUntil(carol.address)).to.equal(0n);
    // limits pinned at open: KeelPolicy recorded them (LimitsChanged) at the defaults
    const lc = F.events(r, sys.policy, "LimitsChanged")[0];
    expect(lc.args.limits.eNewPerDayUsd).to.equal(100n * U);
    expect(lc.args.limits.dailyTotalUsd).to.equal(25_000n * U);
    // a later change of the registered key does not change the pin
    await sys.mocks.statusMock.registerKey(carol.address, 1, kit.sdk.keygen(ethers.getBytes(ethers.id("other"))).publicKey, true);
    expect(await A().pinnedKeyHash(carol.address)).to.equal(pkHash);
  });

  it("accounts.open_refuses_no_possession_or_alg", async () => {
    const { carol } = w;
    const pk = kit.keyOf(carol.address).publicKey;
    const send = async () => carol.wallet.sendTransaction({ to: A().target, data: A().interface.encodeFunctionData("open", [ZERO32, ethers.ZeroAddress, await garbageAuth()]) });
    // (1) algorithm 2 (not ML-DSA-87)
    await sys.mocks.statusMock.registerKey(carol.address, 2, pk, true);
    await rv(sys, send(), "NoPqKey");
    // (2) ML-DSA-87 without proof of possession
    await sys.mocks.statusMock.registerKey(carol.address, 1, pk, false);
    await rv(sys, send(), "NoPqKey");
    // (3) not registered at all, and a key of the wrong length
    await sys.mocks.statusMock.clearKey(carol.address);
    await rv(sys, send(), "NoPqKey");
    await sys.mocks.statusMock.registerKey(carol.address, 1, pk.slice(0, 2591), true);
    await rv(sys, send(), "NoPqKey");
    // and no signature at all
    await rv(sys, carol.c.open(ZERO32, ethers.ZeroAddress, EMPTY), "PhoneKeyRequired");
    expect(await A().isOpen(carol.address)).to.equal(false);
    // the honest path after a proper registration works
    await sys.mocks.statusMock.registerKey(carol.address, 1, pk, true);
    await (await F.eq(sys, carol, "open", [ZERO32, ethers.ZeroAddress])).wait();
    expect(await A().isOpen(carol.address)).to.equal(true);
  });

  it("accounts.open_refuses_already_open_or_closed", async () => {
    const { alice, carol } = w;
    await rv(sys, F.eq(sys, alice, "open", [ZERO32, ethers.ZeroAddress]), "AlreadyOpen");
    // closed by a recovery (A4): simulate the closed flag in the ERC-7201 layout (slot 1 of the account, bit 136)
    const base = BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [alice.address, "0x2236a0bce012f8e83cbd863a2ac9578a5187db38dd461ec1e1dddc9a835d0b00"])));
    const slot1 = ethers.toBeHex(base + 1n, 32);
    const cur = BigInt(await ethers.provider.getStorage(A().target, slot1));
    expect((cur >> 128n) & 0xffn).to.equal(1n); // opened (layout check)
    await kit.rpc("hardhat_setStorageAt", [A().target, slot1, ethers.toBeHex(cur | (1n << 136n), 32)]);
    expect(await A().isOpen(alice.address)).to.equal(false);
    await rv(sys, F.eq(sys, alice, "open", [ZERO32, ethers.ZeroAddress]), "AlreadyOpen");
    await rv(sys, sendE(alice, carol.address, 1n * U), "NotOpen"); // the old session is dead too
    await rv(sys, F.eq(sys, alice, "startSession", [(await kit.blockNumber()) + 100]), "NotOpen");
    // an address that holds a position but never opened may open (sheet/recovery destinations, IKeelAccounts.open)
    await (await F.eq(sys, carol, "open", [ZERO32, ethers.ZeroAddress])).wait();
    await rv(sys, F.eq(sys, carol, "open", [ZERO32, ethers.ZeroAddress]), "AlreadyOpen");
  });

  it("accounts.safe_account_opens_after_sheet_move", async () => {
    const safe = await F.keyedWallet(sys, "safe1");
    const user = await F.keyedWallet(sys, "sheetuser");
    const chain = F.sheetChain(user.address, "seed/safe1");
    await kit.acceptSafe(A(), safe.address, user.address); // the safe account accepts this account first
    await (await F.eq(sys, user, "open", [chain.tip, safe.address])).wait();
    const sh = await sys.policy.sheetOf(user.address);
    expect(sh.safeAccount).to.equal(safe.address);
    expect(sh.sheetTip).to.equal(chain.tip);
    expect(sh.usesLeft).to.equal(8n);
    await F.fund(sys, user.address, 777n * U);
    await (await sys.accounts.connect(sys.stranger).sheetMove(user.address, chain.pre(1))).wait();
    expect(await F.bal(sys, user.address)).to.equal(0n);
    expect(await F.bal(sys, safe.address)).to.equal(777n * U);
    expect(await A().isOpen(safe.address)).to.equal(false);
    // the safe account opens later with its own key and keeps the position, then uses it
    await (await F.eq(sys, safe, "open", [ZERO32, ethers.ZeroAddress])).wait();
    expect(await F.bal(sys, safe.address)).to.equal(777n * U);
    await F.login(sys, safe);
    await (await sendE(safe, w.bob.address, 5n * U)).wait();
    expect(await F.bal(sys, safe.address)).to.equal(772n * U);
  });

  it("accounts.open_requires_signature_by_key_being_pinned", async () => {
    const { carol, bob } = w;
    // signed by another registered key (bob's) over carol's own OPEN text
    await rv(sys, F.eq(sys, carol, "open", [ZERO32, ethers.ZeroAddress], { key: kit.keyOf(bob.address) }), "BadSignature");
    // signed by a key nobody registered
    const stray = kit.sdk.keygen(ethers.getBytes(ethers.id("stray-key")));
    await rv(sys, F.eq(sys, carol, "open", [ZERO32, ethers.ZeroAddress], { key: stray }), "BadSignature");
    // carol's valid OPEN signature submitted by another unopened address: its text names carol, not the sender
    const dave = await F.keyedWallet(sys, "dave");
    const data = await F.sign(sys, carol, "open", [ZERO32, ethers.ZeroAddress]);
    await rv(sys, F.sendData(sys, dave.wallet, data), "BadSignature");
    expect(await A().isOpen(dave.address)).to.equal(false);
    // the OPEN text carries the hash of the key on chain: after the key changes, the old signature cannot pin it
    const k2 = kit.sdk.keygen(ethers.getBytes(ethers.id("carol-k2")));
    await sys.mocks.statusMock.registerKey(carol.address, 1, k2.publicKey, true);
    await rv(sys, F.sendData(sys, carol.wallet, data), "BadSignature");
    expect(await A().isOpen(carol.address)).to.equal(false);
  });

  it("accounts.open_safe_account_must_be_registered", async () => {
    const { carol } = w;
    const tip = ethers.id("tip");
    const safeW = ethers.Wallet.createRandom().address;
    const pk = kit.sdk.keygen(ethers.getBytes(ethers.id("safe-k"))).publicKey;
    // never registered (a classical first registration could still be won by anyone holding its secp key)
    await rv(sys, F.eq(sys, carol, "open", [tip, safeW]), "NoPqKey");
    await sys.mocks.statusMock.registerKey(safeW, 1, pk, false);
    await rv(sys, F.eq(sys, carol, "open", [tip, safeW]), "NoPqKey");
    await sys.mocks.statusMock.registerKey(safeW, 2, pk, true);
    await rv(sys, F.eq(sys, carol, "open", [tip, safeW]), "NoPqKey");
    // not itself, not a Keel contract, and tip and safe come together
    await rv(sys, F.eq(sys, carol, "open", [tip, carol.address]), "BadDestination");
    await rv(sys, F.eq(sys, carol, "open", [tip, sys.ledger.target]), "BadDestination");
    await rv(sys, F.eq(sys, carol, "open", [tip, ethers.ZeroAddress]), "BadDestination");
    await sys.mocks.statusMock.registerKey(safeW, 1, pk, true);
    // registered, but it has not accepted carol (C1 fix): refused; after its own acceptAsSafe call, accepted
    await rv(sys, F.eq(sys, carol, "open", [tip, safeW]), "SafeNotAccepted");
    await kit.acceptSafe(A(), safeW, carol.address);
    await rv(sys, F.eq(sys, carol, "open", [ZERO32, safeW]), "BadSheet");
    expect(await A().acceptsAsSafe(safeW, carol.address)).to.equal(true);
    await (await F.eq(sys, carol, "open", [tip, safeW])).wait();
    expect((await sys.policy.sheetOf(carol.address)).safeAccount).to.equal(safeW);
  });

  // ---------------------------------------------------------------- sessions
  it("accounts.session_start_needs_strong_key", async () => {
    const { alice, bob, carol } = w;
    await (await alice.c.endSession()).wait();
    const until = (await kit.blockNumber()) + 200;
    await rv(sys, alice.c.startSession(until, EMPTY), "PhoneKeyRequired");
    await rv(sys, alice.c.startSession(until, await garbageAuth()), "BadSignature");
    await rv(sys, F.eq(sys, alice, "startSession", [until], { key: kit.keyOf(bob.address) }), "BadSignature");
    // a stranger relaying alice's valid START SESSION acts on its own (unopened) account, never on alice's
    const data = await F.sign(sys, alice, "startSession", [until]);
    await rv(sys, F.sendData(sys, sys.stranger, data), "NotOpen");
    await rv(sys, F.sendData(sys, bob.wallet, data), "BadSignature");
    expect(await A().sessionUntil(alice.address)).to.equal(0n);
    await rv(sys, sendE(alice, carol.address, 1n * U), "NoSession");
    // with the strong key the session starts and the wallet key may act
    const r = await (await F.sendData(sys, alice.wallet, data)).wait();
    expect(F.events(r, A(), "SessionStarted")[0].args.untilBlock).to.equal(BigInt(until));
    expect(await A().sessionUntil(alice.address)).to.equal(BigInt(until));
    await (await sendE(alice, carol.address, 1n * U)).wait();
  });

  it("accounts.session_end_le_17280", async () => {
    const { alice } = w;
    const X = (await kit.blockNumber()) + 17_400;
    const signed = await F.sign(sys, alice, "startSession", [X], { deadlineAhead: 2000 });
    // tx at X - 17,281: X is one block too far
    await kit.mineTo(X - 17_282);
    await rv(sys, F.sendData(sys, alice.wallet, signed), "BadSessionEnd");
    // tx at X - 17,280: exactly MAX_SESSION_BLOCKS ahead, accepted
    await kit.mineTo(X - 17_281);
    await (await F.sendData(sys, alice.wallet, signed)).wait();
    expect(await A().sessionUntil(alice.address)).to.equal(BigInt(X));
    // an end that is not in the future
    const b = await kit.blockNumber();
    const s2 = await F.sign(sys, alice, "startSession", [b + 2]);
    await kit.mineTo(b + 2 - 1 + 1); // tx would land at b + 3 > untilBlock
    await rv(sys, F.sendData(sys, alice.wallet, s2), "BadSessionEnd");
    const b3 = await kit.blockNumber();
    const s3 = await F.sign(sys, alice, "startSession", [b3 + 2]); // signing mines b3 + 1; tx lands at b3 + 2 == until
    await rv(sys, F.sendData(sys, alice.wallet, s3), "BadSessionEnd");
    await rv(sys, F.eq(sys, alice, "startSession", [0]), "BadSessionEnd");
  });

  it("accounts.e_without_session_refused_every_function", async () => {
    const { alice, bob, carol } = w;
    // the owner saved a payee earlier and has a held item; then logs out
    await F.activePayee(sys, alice, bob.address);
    const h = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 2_000n * U, Dest.NEW, ZERO32])).wait());
    await (await alice.c.endSession()).wait();
    const before = await F.bal(sys, alice.address);
    const lim = { eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 2500n * U, eSwapPerDayUsd: 5000n * U, eBorrowMaxUsd: 1000n * U, dailyTotalUsd: 250_000n * U };
    const t = alice.c;
    const cases = [
      ["send NEW", t.send(carol.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY), "NoSession"],
      ["send SAVED_PAYEE", t.send(bob.address, 0, 1n * U, Dest.SAVED_PAYEE, ZERO32, EMPTY), "NoSession"],
      ["withdraw SAVED_PAYEE", t.withdraw(bob.address, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "NoSession"],
      ["withdraw NEW", t.withdraw(carol.address, 0, 1n * U, Dest.NEW, EMPTY), "NoSession"],
      ["createLink", t.createLink(0, 2n * U, ethers.id("s"), EMPTY), "NoSession"],
      ["postMemo", t.postMemo(ethers.id("m"), "0x1234"), "NoSession"],
      ["cancel (E quota)", t.cancel(h.heldId, EMPTY), "NoSession"],
      ["startSession", t.startSession((await kit.blockNumber()) + 100, EMPTY), "PhoneKeyRequired"],
      ["unfreeze", t.unfreeze(EMPTY), "PhoneKeyRequired"],
      ["savePayee", t.savePayee(carol.address, ZERO32, EMPTY), "PhoneKeyRequired"],
      ["setSafeAccount", t.setSafeAccount(carol.address, ethers.id("t"), EMPTY), "PhoneKeyRequired"],
      ["freezeFor", t.freezeFor(alice.address, EMPTY), "PhoneKeyRequired"],
      ["cancelFor", t.cancelFor(alice.address, h.heldId, EMPTY), "PhoneKeyRequired"],
      ["setLimits raise", t.setLimits(lim, EMPTY), "BadLimits"],
      ["open", t.open(ZERO32, ethers.ZeroAddress, EMPTY), "AlreadyOpen"],
      ["sheetMove without the sheet", t.sheetMove(alice.address, ethers.id("x")), "NoSafeAccount"],
    ];
    for (const [name, p, err] of cases) {
      try { await rv(sys, p, err); } catch (e) { throw new Error(`${name}: ${e.message}`); }
    }
    // later-phase money functions are not deployed at all
    const I = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
    for (const [fn, args] of [["swap", [0, true, 1n, 0n, EMPTY]], ["borrow", [0, 1n, EMPTY]], ["repay", [0, 1n]], ["payRequest", [1n, 1, EMPTY]], ["agentRepay", [alice.address, 0, 1n]]]) {
      await rv(sys, alice.wallet.sendTransaction({ to: A().target, data: I.encodeFunctionData(fn, args) }), "PhaseNotDeployed");
    }
    // nothing moved; the held item is still pending; the shrink-only actions remain (they cannot move value)
    expect(await F.bal(sys, alice.address)).to.equal(before);
    expect((await sys.policy.heldItem(h.heldId)).state).to.equal(1n);
    await (await t.invalidateNonces(5, 1)).wait();
    await (await t.removePayee(bob.address)).wait();
    await (await t.freeze()).wait();
    expect(await F.bal(sys, alice.address)).to.equal(before);
  });

  it("accounts.e_after_session_expiry_refused", async () => {
    const { alice, carol } = w;
    const until = await F.login(sys, alice, 30);
    await (await sendE(alice, carol.address, 1n * U)).wait();
    await kit.mineTo(until - 1);
    await (await sendE(alice, carol.address, 1n * U)).wait(); // lands at block == sessionUntil: last block of the session
    await rv(sys, sendE(alice, carol.address, 1n * U), "NoSession");
    await rv(sys, alice.c.withdraw(carol.address, 0, 1n * U, Dest.SAVED_PAYEE, EMPTY), "NoSession");
    await rv(sys, alice.c.createLink(0, 2n * U, ethers.id("s"), EMPTY), "NoSession");
    await rv(sys, alice.c.postMemo(ZERO32, "0x"), "NoSession");
    // a transaction signed by the wallet key during the session and held back lands after it: still refused (W5)
    const late = await alice.wallet.populateTransaction({ to: A().target, data: A().interface.encodeFunctionData("send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY]), gasLimit: 500_000 });
    const raw = await alice.wallet.signTransaction(late);
    await kit.mine(10);
    await rv(sys, ethers.provider.broadcastTransaction(raw), "NoSession");
  });

  // ---------------------------------------------------------------- the strong-key check
  it("accounts.eq_wrong_key_refused", async () => {
    const { alice, bob, carol } = w;
    const args = [carol.address, 0, 5n * U, Dest.NEW, ZERO32, { nonce: 900n }];
    await rv(sys, F.eq(sys, alice, "send", args, { key: kit.keyOf(bob.address) }), "BadSignature");
    await rv(sys, F.eq(sys, alice, "send", args, { key: kit.sdk.keygen(ethers.getBytes(ethers.id("rand"))) }), "BadSignature");
    await rv(sys, alice.c.send(carol.address, 0, 5n * U, Dest.NEW, ZERO32, await garbageAuth(901n)), "BadSignature");
    expect(await A().nonceUsed(alice.address, 900n)).to.equal(false); // the revert undid the nonce
    await rv(sys, F.eq(sys, alice, "savePayee", [carol.address, ZERO32], { key: kit.keyOf(bob.address) }), "BadSignature");
    await rv(sys, F.eq(sys, alice, "unfreeze", [undefined], { key: kit.keyOf(bob.address) }), "BadSignature");
    await (await F.eq(sys, alice, "send", args)).wait();
    expect(await A().nonceUsed(alice.address, 900n)).to.equal(true);
  });

  it("accounts.eq_replay_refused_by_nonce", async () => {
    const { alice, carol } = w;
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 5n * U, Dest.NEW, ZERO32, { nonce: 1000n }]);
    await (await F.sendData(sys, alice.wallet, data)).wait();
    await rv(sys, F.sendData(sys, alice.wallet, data), "NonceUsed");
    // the nonce space is per account, across every function
    await rv(sys, F.eq(sys, alice, "savePayee", [carol.address, ZERO32, { nonce: 1000n }]), "NonceUsed");
    // a word above 0 works, and the bit layout is the PqNonces one (word = n >> 8, bit = n & 255)
    const n = (7n << 8n) | 200n;
    await (await F.eq(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, { nonce: n }])).wait();
    expect(await A().nonceUsed(alice.address, n)).to.equal(true);
    expect(await A().nonceUsed(alice.address, n + 1n)).to.equal(false);
    // a pending signed action can be killed by invalidateNonces (no session needed)
    const pending = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, { nonce: 3n << 8n | 9n }]);
    await (await alice.c.invalidateNonces(3, 1n << 9n)).wait();
    await rv(sys, F.sendData(sys, alice.wallet, pending), "NonceUsed");
    // cancel and cancelFor render the same CANCEL text, but one signature acts once
    const h = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 3_000n * U, Dest.NEW, ZERO32])).wait());
    const c1 = await F.sign(sys, alice, "cancel", [h.heldId, { nonce: 4242n }]);
    const auth = A().interface.decodeFunctionData("cancel", c1)[1];
    const c2 = A().interface.encodeFunctionData("cancelFor", [alice.address, h.heldId, auth]);
    expect(await A().render(alice.address, c2)).to.equal(await A().render(alice.address, c1));
    await (await F.sendData(sys, alice.wallet, c1)).wait();
    await rv(sys, F.sendData(sys, sys.stranger, c2), "NonceUsed");
  });

  it("accounts.eq_expired_refused", async () => {
    const { alice, carol } = w;
    const b = await kit.blockNumber();
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, { deadlineBlock: b + 3 }]); // signing mines b + 1
    await kit.mineTo(b + 3);
    await rv(sys, F.sendData(sys, alice.wallet, data), "Expired"); // lands at b + 4
    const b2 = await kit.blockNumber();
    const ok = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, { deadlineBlock: b2 + 3 }]);
    await kit.mineTo(b2 + 2);
    await (await F.sendData(sys, alice.wallet, ok)).wait(); // lands at the deadline block itself: valid
    await rv(sys, F.eq(sys, alice, "startSession", [b2 + 100, { deadlineBlock: 1 }]), "Expired");
  });

  it("accounts.eq_deadline_too_far_refused", async () => {
    const { alice, carol } = w;
    const D0 = (await kit.blockNumber()) + 2600;
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32, { deadlineBlock: D0 }]);
    await kit.mineTo(D0 - 2_522);
    await rv(sys, F.sendData(sys, alice.wallet, data), "DeadlineTooFar"); // lands at D0 - 2,521
    await kit.mineTo(D0 - 2_521);
    await (await F.sendData(sys, alice.wallet, data)).wait(); // lands at D0 - 2,520: exactly MAX_DEADLINE_AHEAD
    // the far-future deadline a thief would want for a "loaded gun" is refused for every EQ/QR function
    const far = (await kit.blockNumber()) + 1_000_000;
    await rv(sys, F.eq(sys, alice, "freezeFor", [alice.address, { deadlineBlock: far }], { from: sys.stranger }), "DeadlineTooFar");
    await rv(sys, F.eq(sys, alice, "startSession", [far, { deadlineBlock: far }]), "DeadlineTooFar");
  });

  it("accounts.eq_amount_tamper_refused", async () => {
    const { alice, carol } = w;
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 10n * U, Dest.NEW, ZERO32, { nonce: 555n }]);
    const [to, asset, amount, dest, memo, auth] = A().interface.decodeFunctionData("send", data);
    expect(amount).to.equal(10n * U);
    const re = (...a) => A().interface.encodeFunctionData("send", a);
    // sign 10, send 1,000
    await rv(sys, F.sendData(sys, alice.wallet, re(to, asset, 1_000n * U, dest, memo, auth)), "BadSignature");
    await rv(sys, F.sendData(sys, alice.wallet, re(w.bob.address, asset, amount, dest, memo, auth)), "BadSignature");
    await rv(sys, F.sendData(sys, alice.wallet, re(to, asset, amount, Dest.SAVED_PAYEE, memo, auth)), "BadSignature");
    await rv(sys, F.sendData(sys, alice.wallet, re(to, asset, amount, dest, ethers.id("memo"), auth)), "BadSignature");
    await rv(sys, F.sendData(sys, alice.wallet, re(to, asset, amount, dest, memo, { nonce: 556n, deadlineBlock: auth.deadlineBlock, sig: auth.sig })), "BadSignature");
    await rv(sys, F.sendData(sys, alice.wallet, re(to, asset, amount, dest, memo, { nonce: auth.nonce, deadlineBlock: auth.deadlineBlock + 1n, sig: auth.sig })), "BadSignature");
    // the same signature on the withdraw selector (different tag) is refused
    const wd = A().interface.encodeFunctionData("withdraw", [to, asset, amount, dest, auth]);
    await rv(sys, F.sendData(sys, alice.wallet, wd), "BadSignature");
    const before = await F.bal(sys, alice.address);
    await (await F.sendData(sys, alice.wallet, data)).wait();
    expect(await F.bal(sys, alice.address)).to.equal(before - 10n * U);
  });

  it("accounts.eq_signature_of_other_account_refused", async () => {
    const { alice, bob, carol } = w;
    const bobs = await F.sign(sys, bob, "send", [carol.address, 0, 10n * U, Dest.NEW, ZERO32]);
    await rv(sys, F.sendData(sys, alice.wallet, bobs), "BadSignature");
    const bobSession = await F.sign(sys, bob, "startSession", [(await kit.blockNumber()) + 50]);
    await rv(sys, F.sendData(sys, alice.wallet, bobSession), "BadSignature");
    // a QR call rendered for bob cannot be pointed at alice
    const bf = await F.sign(sys, bob, "freezeFor", [bob.address]);
    const auth = A().interface.decodeFunctionData("freezeFor", bf)[1];
    await rv(sys, F.sendData(sys, sys.stranger, A().interface.encodeFunctionData("freezeFor", [alice.address, auth])), "BadSignature");
    expect(await A().frozenUntil(alice.address)).to.equal(0n);
  });

  it("accounts.render_equals_verified_bytes", async () => {
    const { alice, bob, carol } = w;
    const ctx = {
      chainId: 31337,
      assetInfo: (id) => (id === 0 ? { symbol: "fUSD", decimals: 6, token: sys.fUSD.target } : null),
      keyHashOf: (a) => ethers.keccak256(kit.keyOf(a).publicKey),
    };
    const lim = { eNewPerDayUsd: 50n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 250n * U, dailyTotalUsd: 25_000n * U };
    const calls = [
      [carol, "open", [ethers.id("tip"), bob.address]],
      [alice, "startSession", [123456]],
      [alice, "freezeFor", [alice.address]],
      [alice, "unfreeze", [undefined]],
      [alice, "send", [carol.address, 0, 1_234_567n, Dest.NEW, ethers.id("memo")]],
      [alice, "withdraw", [carol.address, 0, 1n, Dest.SAVED_PAYEE]],
      [alice, "createLink", [0, 5n * U, ethers.id("secret")]],
      [alice, "savePayee", [carol.address, ZERO32]],
      [alice, "setLimits", [lim]],
      [alice, "cancel", [42n]],
      [alice, "cancelFor", [alice.address, 42n]],
      [alice, "setSafeAccount", [bob.address, ethers.id("tip2")]],
    ];
    const { verifyMock } = await kit.currentMocks();
    for (const [acct, fn, args] of calls) {
      const data = await F.sign(sys, acct, fn, args);
      const onchain = ethers.getBytes(await A().render(acct.address, data));
      // KeelAccounts.render == KeelRender.render(App = KeelAccounts) == the JS mirror (what the Approver checks)
      expect(ethers.hexlify(onchain), fn).to.equal(await sys.render.render(A().target, acct.address, data));
      expect(ethers.hexlify(onchain), fn).to.equal(ethers.hexlify(rj.render(ctx, A().target, acct.address, data)));
      expect(ethers.toUtf8String(onchain).split("\n")[2], fn).to.equal(`App ${A().target}`);
      // the bytes registered as verified are exactly these, and the empty-sig calldata renders the same
      const frag = A().interface.getFunction(fn);
      const dec = A().interface.decodeFunctionData(fn, data);
      const ai = frag.inputs.findIndex((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig"));
      const auth = dec[ai];
      const empty = [...dec]; empty[ai] = { nonce: auth.nonce, deadlineBlock: auth.deadlineBlock, sig: "0x" };
      expect(await A().render(acct.address, A().interface.encodeFunctionData(fn, empty))).to.equal(ethers.hexlify(onchain));
      const pk = kit.keyOf(acct.address).publicKey;
      expect(await verifyMock.verifiedTriple(kit.sdk.mock.tripleHash(pk, ethers.getBytes(auth.sig), onchain)), fn).to.equal(true);
    }
    // a verified send changes state exactly as the text says
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 1_234_567n, Dest.NEW, ethers.id("memo")]);
    const r = await (await F.sendData(sys, alice.wallet, data)).wait();
    const ev = F.events(r, A(), "Sent")[0];
    expect([ev.args.to, ev.args.amount, ev.args.memoHash]).to.deep.equal([carol.address, 1_234_567n, ethers.id("memo")]);
    // selectors that take no signature have no text
    await expect(A().render(alice.address, A().interface.encodeFunctionData("freeze", []))).to.be.reverted;
    await expect(A().render(alice.address, A().interface.encodeFunctionData("endSession", []))).to.be.reverted;
  });

  // ---------------------------------------------------------------- relayed and key change
  it("accounts.qr_relayed_by_stranger_freeze_and_cancel", async () => {
    const { alice, bob, carol } = w;
    const h = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 3_000n * U, Dest.NEW, ZERO32])).wait());
    const hb = F.held(sys, await (await (await F.eq(sys, bob, "savePayee", [carol.address, ZERO32]))).wait());
    const before = await F.bal(sys, alice.address);
    // a relayer with a registered key of its own cannot sign alice's QR texts with it
    await rv(sys, F.eq(sys, alice, "freezeFor", [alice.address], { key: kit.keyOf(bob.address), from: bob.wallet }), "BadSignature");
    await rv(sys, F.eq(sys, alice, "cancelFor", [alice.address, h.heldId], { key: kit.keyOf(bob.address), from: bob.wallet }), "BadSignature");
    expect(await A().frozenUntil(alice.address)).to.equal(0n);
    // QR cancel relayed by a stranger
    await (await F.eq(sys, alice, "cancelFor", [alice.address, h.heldId], { from: sys.stranger })).wait();
    expect((await sys.policy.heldItem(h.heldId)).state).to.equal(3n);
    expect(await F.bal(sys, alice.address)).to.equal(before + 3_000n * U);
    // alice's key cannot cancel bob's item through cancelFor(alice, ...)
    await rv(sys, F.eq(sys, alice, "cancelFor", [alice.address, hb.heldId], { from: sys.stranger }), "Unauthorized");
    // nor through cancel
    await rv(sys, F.eq(sys, alice, "cancel", [hb.heldId]), "Unauthorized");
    await rv(sys, alice.c.cancel(hb.heldId, EMPTY), "Unauthorized");
    expect((await sys.policy.heldItem(hb.heldId)).state).to.equal(1n);
    // QR freeze relayed by a stranger: frozen until unfrozen, session over
    const r = await (await F.eq(sys, alice, "freezeFor", [alice.address], { from: sys.stranger })).wait();
    expect(F.events(r, A(), "Frozen")[0].args.by).to.equal(3n);
    expect(await A().frozenUntil(alice.address)).to.equal(2n ** 64n - 1n);
    expect(await A().sessionUntil(alice.address)).to.equal(0n);
    await rv(sys, sendE(alice, carol.address, 1n * U), "AccountFrozen");
    // the stranger gains nothing else: freezing an unopened account is refused
    await rv(sys, F.eq(sys, carol, "freezeFor", [carol.address], { from: sys.stranger }), "NotOpen");
    await (await F.eq(sys, alice, "unfreeze", [undefined])).wait();
    expect(await A().frozenUntil(alice.address)).to.equal(0n);
  });

  it("accounts.keychange_stops_eq_qr_and_new_sessions", async () => {
    const { alice, carol } = w;
    const h = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 3_000n * U, Dest.NEW, ZERO32])).wait());
    const old = kit.keyOf(alice.address);
    const k2 = kit.sdk.keygen(ethers.getBytes(ethers.id("alice-new-chain-key")));
    await sys.mocks.statusMock.registerKey(alice.address, 1, k2.publicKey, true); // the chain key changed (W3 says the wallet key alone cannot do this)
    for (const key of [old, k2]) {
      await rv(sys, F.eq(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32], { key }), "KeyChanged");
      await rv(sys, F.eq(sys, alice, "startSession", [(await kit.blockNumber()) + 50], { key }), "KeyChanged");
      await rv(sys, F.eq(sys, alice, "freezeFor", [alice.address], { key, from: sys.stranger }), "KeyChanged");
      await rv(sys, F.eq(sys, alice, "cancelFor", [alice.address, h.heldId], { key, from: sys.stranger }), "KeyChanged");
      await rv(sys, F.eq(sys, alice, "savePayee", [carol.address, ZERO32], { key }), "KeyChanged");
      await rv(sys, F.eq(sys, alice, "setSafeAccount", [carol.address, ethers.id("t")], { key }), "KeyChanged");
    }
    // anyone can record the change; it never reverts on a mismatch
    const r = await (await A().connect(sys.stranger).noteKeyChange(alice.address)).wait();
    const ev = F.events(r, A(), "KeyChangeDetected")[0];
    expect(ev.args.pinnedHash).to.equal(ethers.keccak256(old.publicKey));
    expect(ev.args.chainHash).to.equal(ethers.keccak256(k2.publicKey));
    await sys.mocks.statusMock.clearKey(alice.address);
    expect(await A().noteKeyChange.staticCall(alice.address)).to.equal(true);
    await sys.mocks.statusMock.registerKey(alice.address, 1, old.publicKey, true);
    expect(await A().noteKeyChange.staticCall(alice.address)).to.equal(false);
    expect(await A().noteKeyChange.staticCall(carol.address)).to.equal(false); // not open
    // with the pinned key back, EQ works again
    await (await F.eq(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32])).wait();
  });

  it("accounts.keychange_session_runs_out", async () => {
    const { alice, carol } = w;
    const until = await F.login(sys, alice, 40);
    const k2 = kit.sdk.keygen(ethers.getBytes(ethers.id("alice-k2-session")));
    await sys.mocks.statusMock.registerKey(alice.address, 1, k2.publicKey, true);
    // the existing session continues (D39) within its limits
    await (await sendE(alice, carol.address, 10n * U)).wait();
    await kit.mineTo(until);
    await rv(sys, sendE(alice, carol.address, 1n * U), "NoSession");
    await rv(sys, F.eq(sys, alice, "startSession", [(await kit.blockNumber()) + 50], { key: k2 }), "KeyChanged");
    await rv(sys, F.eq(sys, alice, "startSession", [(await kit.blockNumber()) + 50]), "KeyChanged");
  });
});
