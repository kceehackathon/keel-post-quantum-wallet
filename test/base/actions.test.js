"use strict";
const { expect } = require("chai");
const { ethers, sdk, testKey, withMocks, signAndRegister, flipBit, det } = require("../helpers");

const { Mode } = sdk.mock;
const TYPE = sdk.actionType("WITHDRAW");

describe("base/PqSignedActions + PqNonces + PqMessage: signed actions end to end (mock precompile, real ML-DSA-87)", function () {
  const ctx = withMocks();
  let H, chainId, H2, user, other;
  const kp = testKey("act-a"); // the user's PQ key
  const kpB = testKey("act-b"); // some other key
  const payload = sdk.hex(det("payload-1"));

  before(async () => {
    [user, other] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    const F = await ethers.getContractFactory("PqAuthHarness");
    H = await F.deploy();
    H2 = await F.deploy(); // a second verifying contract
    await H.bind(user.address, ethers.keccak256(sdk.hex(kp.publicKey)));
    await H2.bind(user.address, ethers.keccak256(sdk.hex(kp.publicKey)));
    await H.bind(other.address, ethers.keccak256(sdk.hex(kp.publicKey))); // same key bound to a second account
  });

  const head = async () => BigInt(await ethers.provider.getBlockNumber());
  const fields = async (over = {}) => ({
    chainId, verifyingContract: await H.getAddress(), account: user.address, actionType: TYPE, payloadHash: payload,
    nonce: 1n, deadlineBlock: (await head()) + 100n, ...over,
  });
  /** sign the message for `f` with `key`, register it with the mock, return the signature */
  const signFor = (f, key = kp, opts) => signAndRegister(ctx, key, sdk.encodeMessage(f), opts);
  const submit = (f, sig, pk = kp.publicKey, c = H) =>
    c.act(f.account, f.actionType, f.payloadHash, f.nonce, f.deadlineBlock, sdk.hex(pk), sdk.hex(sig));

  it("accepts a valid deterministic signature, emits, and consumes the nonce", async () => {
    const f = await fields({ nonce: 1n });
    const sig = await signFor(f, kp, { deterministic: true });
    await expect(submit(f, sig)).to.emit(H, "Acted").withArgs(user.address, TYPE, payload, 1n);
    expect(await H.nonceUsed(user.address, 1n)).to.equal(true);
  });

  it("accepts a valid hedged signature", async () => {
    const f = await fields({ nonce: 2n });
    await expect(submit(f, await signFor(f, kp))).to.emit(H, "Acted");
  });

  it("anyone may submit (the signature, not msg.sender, authorises)", async () => {
    const f = await fields({ nonce: 3n });
    const sig = await signFor(f);
    await expect(H.connect(other).act(f.account, f.actionType, f.payloadHash, f.nonce, f.deadlineBlock, sdk.hex(kp.publicKey), sdk.hex(sig))).to.emit(H, "Acted");
  });

  it("rejects a tampered signature (and does not burn the nonce)", async () => {
    const f = await fields({ nonce: 10n });
    const sig = await signFor(f);
    await expect(submit(f, flipBit(sig, 3000))).to.be.revertedWithCustomError(H, "BadSignature");
    expect(await H.nonceUsed(user.address, 10n)).to.equal(false);
    await expect(submit(f, sig)).to.emit(H, "Acted"); // the genuine signature still works with the same nonce
  });

  it("rejects a signature by the wrong key (supplied key hash-mismatch, and matching key with foreign signature)", async () => {
    const f = await fields({ nonce: 11n });
    const sigB = await signFor(f, kpB);
    await expect(submit(f, sigB, kpB.publicKey)).to.be.revertedWithCustomError(H, "BadKey"); // key not bound to the account
    await expect(submit(f, sigB, kp.publicKey)).to.be.revertedWithCustomError(H, "BadSignature"); // bound key, signature by someone else
  });

  it("rejects an account with no bound key", async () => {
    const stranger = ethers.Wallet.createRandom().address;
    const f = await fields({ nonce: 12n, account: stranger });
    const sig = await signFor(f);
    await expect(submit(f, sig)).to.be.revertedWithCustomError(H, "BadKey");
  });

  it("rejects a signature over a different message (wrong payload, wrong action type, wrong account, wrong nonce, wrong deadline)", async () => {
    const f = await fields({ nonce: 13n });
    const sig = await signFor(f);
    const dl = f.deadlineBlock;
    // every variation reuses the signature for f; each is a message the signer never signed
    await expect(submit({ ...f, payloadHash: sdk.hex(det("other")) }, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit({ ...f, actionType: sdk.actionType("SEND") }, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit({ ...f, account: other.address }, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit({ ...f, nonce: 14n }, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit({ ...f, deadlineBlock: dl + 1n }, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    expect(await H.nonceUsed(user.address, 13n)).to.equal(false);
  });

  it("rejects a signature made for another chain id", async () => {
    const f = await fields({ nonce: 20n });
    const sig = await signFor({ ...f, chainId: 9800n }); // a perfectly valid signature, but for chain 9800
    await expect(submit(f, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit(f, await signFor(f))).to.emit(H, "Acted"); // the right chain id passes
  });

  it("rejects a signature made for another verifying contract (cross-contract replay)", async () => {
    const f2 = await fields({ nonce: 21n, verifyingContract: await H2.getAddress() });
    const sig = await signFor(f2);
    await expect(submit({ ...f2, verifyingContract: await H.getAddress() }, sig, kp.publicKey, H)).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(submit(f2, sig, kp.publicKey, H2)).to.emit(H2, "Acted");
  });

  it("rejects a replayed nonce, even with a fresh valid hedged signature over the same fields", async () => {
    const f = await fields({ nonce: 30n });
    await submit(f, await signFor(f));
    await expect(submit(f, await signFor(f))).to.be.revertedWithCustomError(H, "NonceUsed");
  });

  it("nonces are a bitmap: any order, independent per account, word boundaries work", async () => {
    for (const n of [200n, 100n, 255n, 256n, 257n]) {
      const f = await fields({ nonce: n });
      await submit(f, await signFor(f));
      expect(await H.nonceUsed(user.address, n)).to.equal(true);
    }
    expect(await H.nonceUsed(user.address, 101n)).to.equal(false);
    expect(await H.nonceUsed(other.address, 200n)).to.equal(false);
    expect(await H.nonceWord(user.address, 1n)).to.equal(0b11n); // nonces 256 and 257
    const fo = await fields({ nonce: 200n, account: other.address });
    await submit(fo, await signFor(fo)); // same nonce number, different account: allowed
  });

  it("deadline is a block number: valid through the deadline block, expired after", async () => {
    const h = await head();
    const ok = await fields({ nonce: 40n, deadlineBlock: h + 2n }); // registering the signature mines block h + 1; the action lands in h + 2 == deadline
    await expect(submit(ok, await signFor(ok))).to.emit(H, "Acted");
    const late = await fields({ nonce: 41n, deadlineBlock: (await head()) + 1n }); // registration mines head + 1; the action lands in head + 2 > deadline
    await expect(submit(late, await signFor(late))).to.be.revertedWithCustomError(H, "Expired");
    const ancient = await fields({ nonce: 42n, deadlineBlock: 1n });
    await expect(submit(ancient, await signFor(ancient))).to.be.revertedWithCustomError(H, "Expired");
    expect(await H.nonceUsed(user.address, 41n)).to.equal(false);
  });

  describe("key registered with the chain (pqcKeyStatus)", () => {
    const account = ethers.Wallet.createRandom().address;
    const regFields = (over) => fields({ account, nonce: 50n, ...over });
    const actReg = (f, sig) => H.actRegistered(f.account, f.actionType, f.payloadHash, f.nonce, f.deadlineBlock, sdk.hex(sig));

    it("rejects an unregistered key", async () => {
      const f = await regFields();
      const sig = await signFor(f);
      await expect(actReg(f, sig)).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("rejects a registered key whose possession is not proven", async () => {
      await sdk.mock.registerKey(ctx.statusMock, account, kp.publicKey, { possessionProven: false });
      const f = await regFields();
      await expect(actReg(f, await signFor(f))).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("accepts a registered key with proven possession, and then rejects a replay and a foreign signature", async () => {
      await sdk.mock.registerKey(ctx.statusMock, account, kp.publicKey, { possessionProven: true });
      const f = await regFields({ nonce: 51n });
      await expect(actReg(f, await signFor(f))).to.emit(H, "Acted");
      await expect(actReg(f, await signFor(f))).to.be.revertedWithCustomError(H, "NonceUsed");
      const g = await regFields({ nonce: 52n });
      await expect(actReg(g, await signFor(g, kpB))).to.be.revertedWithCustomError(H, "BadSignature");
    });
  });

  describe("precompile failure modes through a full action (a valid, registered signature is still rejected)", () => {
    let f, sig;
    before(async () => { f = await fields({ nonce: 60n }); sig = await signFor(f); });

    it("empty return data (mainnet behaviour)", async () => {
      await sdk.mock.setMode(ctx, Mode.Empty);
      await expect(submit(f, sig)).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
    });
    it("32-byte zero word", async () => {
      await sdk.mock.setMode(ctx, Mode.ZeroWord);
      await expect(submit(f, sig)).to.be.revertedWithCustomError(H, "BadSignature");
    });
    it("revert", async () => {
      await sdk.mock.setMode(ctx, Mode.Revert);
      await expect(submit(f, sig)).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
    });
    it("none of the failures consumed the nonce, and the action then succeeds in Normal mode", async () => {
      expect(await H.nonceUsed(user.address, 60n)).to.equal(false);
      await sdk.mock.setMode(ctx, Mode.Normal);
      await expect(submit(f, sig)).to.emit(H, "Acted");
    });
  });
});
