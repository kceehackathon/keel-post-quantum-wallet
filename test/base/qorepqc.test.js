"use strict";
const { expect } = require("chai");
const { ethers, sdk, testKey, withMocks, signAndRegister, flipBit } = require("../helpers");

const { Mode } = sdk.mock;

describe("base/QorePQC: fail-closed verifier library", function () {
  const ctx = withMocks();
  let H;
  const kp = testKey("pqc-a");
  const msg = sdk.utf8("pqc library test message");
  before(async () => { H = await (await ethers.getContractFactory("PqcHarness")).deploy(); });

  it("constants: addresses, lengths, gas floor, selectors", async () => {
    const c = await H.constants();
    expect(c.v.toLowerCase()).to.equal("0x0000000000000000000000000000000000000a01");
    expect(c.ks.toLowerCase()).to.equal("0x0000000000000000000000000000000000000a02");
    expect([c.pkLen, c.sigLen, c.minGas]).to.deep.equal([2592n, 4627n, 260000n]);
    expect(c.sv).to.equal(ethers.id("pqcVerify(bytes,bytes,bytes)").slice(0, 10));
    expect(c.sk).to.equal(ethers.id("pqcKeyStatus(address)").slice(0, 10));
    expect(c.sv).to.equal("0xf52bde0a");
    expect(c.sk).to.equal("0x850dfe51");
  });

  describe("valid and invalid signatures", () => {
    it("accepts a valid deterministic signature and a valid hedged signature", async () => {
      for (const deterministic of [true, false]) {
        const sig = await signAndRegister(ctx, kp, msg, { deterministic });
        expect(await H.verify(sdk.hex(kp.publicKey), sdk.hex(sig), sdk.hex(msg))).to.equal(true);
        await H.requireValid(sdk.hex(kp.publicKey), sdk.hex(sig), sdk.hex(msg)); // does not revert
      }
    });

    it("rejects a tampered signature", async () => {
      const sig = await signAndRegister(ctx, kp, msg);
      const bad = flipBit(sig, 4000);
      expect(await H.verify(sdk.hex(kp.publicKey), sdk.hex(bad), sdk.hex(msg))).to.equal(false);
      await expect(H.requireValid(sdk.hex(kp.publicKey), sdk.hex(bad), sdk.hex(msg))).to.be.revertedWithCustomError(H, "InvalidSignature");
    });

    it("rejects the wrong key and the wrong message", async () => {
      const sig = await signAndRegister(ctx, kp, msg);
      expect(await H.verify(sdk.hex(testKey("pqc-b").publicKey), sdk.hex(sig), sdk.hex(msg))).to.equal(false);
      expect(await H.verify(sdk.hex(kp.publicKey), sdk.hex(sig), sdk.hex(sdk.utf8("another message")))).to.equal(false);
    });

    it("rejects wrong lengths before calling the precompile", async () => {
      const sig = await signAndRegister(ctx, kp, msg);
      await expect(H.verify(sdk.hex(kp.publicKey.slice(1)), sdk.hex(sig), sdk.hex(msg))).to.be.revertedWithCustomError(H, "BadLength");
      await expect(H.verify(sdk.hex(kp.publicKey), sdk.hex(sig.slice(1)), sdk.hex(msg))).to.be.revertedWithCustomError(H, "BadLength");
      await expect(H.verify("0x", "0x", sdk.hex(msg))).to.be.revertedWithCustomError(H, "BadLength");
    });

    it("reverts with LowGas when less than 260,000 gas would remain", async () => {
      const sig = await signAndRegister(ctx, kp, msg);
      await expect(H.verify(sdk.hex(kp.publicKey), sdk.hex(sig), sdk.hex(msg), { gasLimit: 200_000 })).to.be.revertedWithCustomError(H, "LowGas");
    });
  });

  describe("precompile failure modes: every one is rejected even for a triple that is registered as valid", () => {
    let sig;
    before(async () => { sig = await signAndRegister(ctx, kp, msg); });
    const args = () => [sdk.hex(kp.publicKey), sdk.hex(sig), sdk.hex(msg)];

    it("empty return data with success (mainnet behaviour) reverts PrecompileUnavailable", async () => {
      await sdk.mock.setMode(ctx, Mode.Empty);
      await expect(H.verify(...args())).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
      await expect(H.requireValid(...args())).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
    });

    it("no code at the precompile address (mainnet: success, empty data) reverts PrecompileUnavailable", async () => {
      const hre = require("hardhat");
      await sdk.mock.clearMocks(hre);
      await expect(H.verify(...args())).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
      Object.assign(ctx, await sdk.mock.installMocks(hre));
    });

    it("a 32-byte zero word is the clean answer false: verify returns false, requireValid reverts InvalidSignature", async () => {
      await sdk.mock.setMode(ctx, Mode.ZeroWord);
      expect(await H.verify(...args())).to.equal(false);
      await expect(H.requireValid(...args())).to.be.revertedWithCustomError(H, "InvalidSignature");
    });

    it("a reverting precompile reverts PrecompileUnavailable (never read as true or false)", async () => {
      await sdk.mock.setMode(ctx, Mode.Revert);
      await expect(H.verify(...args())).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
    });

    it("malformed answers (the word 2, 31 bytes, 64 bytes) revert PrecompileUnavailable", async () => {
      for (const m of [Mode.NonBoolWord, Mode.Short31, Mode.Long64]) {
        await sdk.mock.setMode(ctx, m);
        await expect(H.verify(...args()), `mode ${m}`).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
      }
    });

    it("back in Normal mode the same call is accepted again", async () => {
      await sdk.mock.setMode(ctx, Mode.Normal);
      expect(await H.verify(...args())).to.equal(true);
    });
  });

  describe("registeredKey (pqcKeyStatus)", () => {
    const who = () => ethers.Wallet.createRandom().address;

    it("returns the key when registered, ML-DSA-87, possession proven, 2,592 bytes", async () => {
      const a = who();
      await sdk.mock.registerKey(ctx.statusMock, a, kp.publicKey);
      expect(await H.registeredKey(a)).to.equal(sdk.hex(kp.publicKey));
    });

    it("rejects an unregistered address", async () => {
      await expect(H.registeredKey(who())).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("rejects possessionProven = false", async () => {
      const a = who();
      await sdk.mock.registerKey(ctx.statusMock, a, kp.publicKey, { possessionProven: false });
      await expect(H.registeredKey(a)).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("rejects an unexpected algorithm id", async () => {
      const a = who();
      await sdk.mock.registerKey(ctx.statusMock, a, kp.publicKey, { algorithmId: 2 });
      await expect(H.registeredKey(a)).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("rejects a key that is not 2,592 bytes", async () => {
      const a = who();
      await sdk.mock.registerKey(ctx.statusMock, a, kp.publicKey.slice(0, 2591));
      await expect(H.registeredKey(a)).to.be.revertedWithCustomError(H, "NoPqKey");
    });

    it("rejects every precompile failure mode (empty, zero word, revert, malformed)", async () => {
      const a = who();
      await sdk.mock.registerKey(ctx.statusMock, a, kp.publicKey);
      for (const m of [Mode.Empty, Mode.ZeroWord, Mode.Revert, Mode.NonBoolWord, Mode.Short31, Mode.Long64]) {
        await sdk.mock.setMode(ctx, m);
        await expect(H.registeredKey(a), `mode ${m}`).to.be.revertedWithCustomError(H, "PrecompileUnavailable");
      }
    });
  });
});
