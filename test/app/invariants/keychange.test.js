"use strict";
// Item 6 of the hardening pass: the campaign's liveness probes logged "withdraw(1 fUSD to payee): KeyChanged" and
// "owner's cancel(9) failed: KeyChanged". KeyChanged is raised only by PQGate.pinnedKey when the chain's registered
// ML-DSA key of the account no longer hashes to the key pinned at open. In the campaign the only writer of that
// registry is the mock MockPqcPrecompile.registerKey, driven by the "chain.rotate" move (and "owner.restoreKey").
// The mock accepts a registration from anyone; QoreChain refuses a rotation without the account's ML-DSA key
// (docs/LIVE_GATES.md W3, measured). This file pins down what is real:
//   (1) nothing a third party can do through Keel changes the pinned key or the registered key: the owner's
//       strong-key cancel and withdraw keep working;
//   (2) after a rotation (possible on the real chain only with the ML-DSA key, i.e. a thief holding both keys), every
//       strong-key path of the owner refuses KeyChanged (FORMAL_SAFETY C11, by design until key adoption exists); the
//       owner still has: the wallet-key cancel (3 per 30 days, while a session runs), freeze (which stops every held
//       execution), and the recovery sheet.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("../accounts/fixture");

const { U, H, Dest, EMPTY, ZERO32 } = F;
const errName = (e) => (String(e?.message).match(/custom error '([A-Za-z0-9_]+)/) || [])[1] || "revert";
const tryTx = async (p) => { try { await (await p).wait(); return "ok"; } catch (e) { return errName(e); } };

describe("invariants: owner liveness under chain-key changes (item 6)", function () {
  this.timeout(0);
  let sys, alice, bob, mallory;
  beforeEach(async () => {
    sys = await F.deploySystem();
    alice = await F.newAccount(sys, { label: "kc-alice", sessionBlocks: 5000 });
    bob = await F.newAccount(sys, { label: "kc-bob", sessionBlocks: 5000 });
    mallory = await F.newAccount(sys, { label: "kc-mallory", sessionBlocks: 5000 });
    await F.fund(sys, alice.address, 10_000n * U);
    await F.activePayee(sys, alice, bob.address);
  });
  const heldSend = async () => F.held(sys, await (await F.eq(sys, alice, "send", [ethers.Wallet.createRandom().address, 0, 2_000n * U, Dest.NEW, ZERO32])).wait());

  it("invariants.keychange_third_parties_cannot_lock_the_owner_out (strict)", async () => {
    const h = await heldSend();
    const pinned = await sys.accounts.pinnedKeyHash(alice.address);
    // everything a keyless third party can aim at alice through Keel
    const m = sys.accounts.connect(mallory.wallet);
    await tryTx(m.noteKeyChange(alice.address));
    await tryTx(m.freezeFor(alice.address, EMPTY));
    await tryTx(m.cancelFor(alice.address, h.heldId, EMPTY));
    await tryTx(F.eq(sys, mallory, "freezeFor", [alice.address]));
    await tryTx(m.execute(h.heldId, h.content));
    expect(await sys.accounts.pinnedKeyHash(alice.address)).to.equal(pinned);
    expect(await sys.accounts.noteKeyChange.staticCall(alice.address)).to.equal(false);
    // the owner's strong-key withdraw to its payee and strong-key cancel both work
    expect(await tryTx(F.eq(sys, alice, "withdraw", [bob.address, 0, 1n * U, Dest.SAVED_PAYEE]))).to.equal("ok");
    expect(await tryTx(F.eq(sys, alice, "cancel", [h.heldId]))).to.equal("ok");
  });

  it("invariants.keychange_after_a_rotation_strong_key_paths_refuse_but_freeze_and_e_cancel_remain (C11, by design)", async () => {
    const h1 = await heldSend();
    const h2 = await heldSend();
    // a rotation of alice's chain key (on QoreChain only possible with alice's ML-DSA key)
    const other = kit.sdk.keygen(ethers.getBytes(ethers.id("kc-rotated-key")));
    await (await sys.mocks.statusMock.registerKey(alice.address, 1, other.publicKey, true)).wait();
    expect(await sys.accounts.noteKeyChange.staticCall(alice.address)).to.equal(true);
    const out = {
      strongCancel: await tryTx(F.eq(sys, alice, "cancel", [h1.heldId])),
      strongWithdraw: await tryTx(F.eq(sys, alice, "withdraw", [bob.address, 0, 1n * U, Dest.SAVED_PAYEE])),
      walletKeyCancel: await tryTx(alice.c.cancel(h1.heldId, EMPTY)),
      freeze: await tryTx(alice.c.freeze()),
    };
    await kit.increaseTime(25 * H);
    out.executeWhileFrozen = await tryTx(sys.accounts.connect(sys.keeper).execute(h2.heldId, h2.content));
    console.log(`      after a chain-key rotation: ${JSON.stringify(out)}`);
    expect(out.strongCancel).to.equal("KeyChanged");
    expect(out.strongWithdraw).to.equal("KeyChanged");
    expect(out.walletKeyCancel).to.equal("ok");
    expect(out.freeze).to.equal("ok");
    expect(out.executeWhileFrozen).to.equal("AccountFrozen");
  });
});
