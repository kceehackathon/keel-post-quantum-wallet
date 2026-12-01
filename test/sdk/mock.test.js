"use strict";
const { expect } = require("chai");
const { ethers, sdk, det, testKey, withMocks, signAndRegister, flipBit } = require("../helpers");

const iface = new ethers.Interface([
  "function pqcVerify(bytes,bytes,bytes) view returns (bool)",
  "function pqcKeyStatus(address) view returns (bool,uint8,bytes,bool)",
]);
const call = (to, data) => ethers.provider.call({ to, data });
const verifyData = (pk, sig, m) => iface.encodeFunctionData("pqcVerify", [sdk.hex(pk), sdk.hex(sig), sdk.hex(m)]);

describe("sdk/mock + MockPqcPrecompile: the stand-in performs real verification, never accept-all", function () {
  const ctx = withMocks();
  const kp = testKey("mock-a");
  const other = testKey("mock-b");
  const msg = sdk.utf8("a message");
  const { A01, A02, Mode } = sdk.mock;

  it("answers true only for a triple verified off chain and registered; false for everything else", async () => {
    const sig = await signAndRegister(ctx, kp, msg);
    const word = (r) => BigInt(r);
    expect(word(await call(A01, verifyData(kp.publicKey, sig, msg)))).to.equal(1n);
    // same sig, one byte of message changed
    expect(word(await call(A01, verifyData(kp.publicKey, sig, sdk.utf8("a messagf"))))).to.equal(0n);
    // tampered signature
    expect(word(await call(A01, verifyData(kp.publicKey, flipBit(sig), msg)))).to.equal(0n);
    // other key
    expect(word(await call(A01, verifyData(other.publicKey, sig, msg)))).to.equal(0n);
    // arbitrary bytes of the right sizes
    expect(word(await call(A01, verifyData(new Uint8Array(2592).fill(7), new Uint8Array(4627).fill(9), msg)))).to.equal(0n);
  });

  it("registerVerified refuses a triple that does not verify off chain, and registers nothing", async () => {
    const sig = sdk.sign(msg, kp.secretKey, { deterministic: true });
    const bad = flipBit(sig, 7);
    let err;
    try { await sdk.mock.registerVerified(ctx.verifyMock, kp.publicKey, bad, msg); } catch (e) { err = e; }
    expect(err && err.message).to.match(/does not verify off chain/);
    expect(await ctx.verifyMock.verifiedTriple(sdk.mock.tripleHash(kp.publicKey, bad, msg))).to.equal(false);
    // a signature by another key over the same message also cannot be registered under the first key
    const sigOther = sdk.sign(msg, other.secretKey, { deterministic: true });
    let err2;
    try { await sdk.mock.registerVerified(ctx.verifyMock, kp.publicKey, sigOther, msg); } catch (e) { err2 = e; }
    expect(err2).to.not.equal(undefined);
  });

  it("a registered signature does not carry over to another message or key (triple-exact)", async () => {
    const m2 = sdk.utf8("second");
    const s = sdk.sign(m2, kp.secretKey, { deterministic: true });
    expect(BigInt(await call(A01, verifyData(kp.publicKey, s, m2)))).to.equal(0n); // verifies off chain, but never registered
    await sdk.mock.registerVerified(ctx.verifyMock, kp.publicKey, s, m2);
    expect(BigInt(await call(A01, verifyData(kp.publicKey, s, m2)))).to.equal(1n);
    expect(BigInt(await call(A01, verifyData(kp.publicKey, s, msg)))).to.equal(0n);
  });

  it("pqcKeyStatus: unregistered gives 160 zero-ish bytes; a registered key round-trips", async () => {
    const who = ethers.Wallet.createRandom().address;
    const raw = await call(A02, iface.encodeFunctionData("pqcKeyStatus", [who]));
    expect(ethers.dataLength(raw)).to.equal(160);
    const [reg0] = iface.decodeFunctionResult("pqcKeyStatus", raw);
    expect(reg0).to.equal(false);
    await sdk.mock.registerKey(ctx.statusMock, who, kp.publicKey);
    const raw2 = await call(A02, iface.encodeFunctionData("pqcKeyStatus", [who]));
    const [reg, alg, pk, proven] = iface.decodeFunctionResult("pqcKeyStatus", raw2);
    expect([reg, Number(alg), pk, proven]).to.deep.equal([true, 1, sdk.hex(kp.publicKey), true]);
    expect(ethers.dataLength(raw2)).to.equal(2752); // same size the live chain returns for a registered key
  });

  it("selectors are not isolated between the two precompiles, as measured on Diana", async () => {
    const who = ethers.Wallet.createRandom().address;
    expect(await call(A01, iface.encodeFunctionData("pqcKeyStatus", [who]))).to.equal("0x" + "00".repeat(32));
    expect(await call(A02, verifyData(kp.publicKey, new Uint8Array(4627), msg))).to.equal("0x" + "00".repeat(160));
  });

  it("unknown selectors revert", async () => {
    let err;
    try { await call(A01, "0xdeadbeef"); } catch (e) { err = e; }
    expect(err).to.not.equal(undefined);
  });

  it("failure modes: Empty, ZeroWord, Revert, NonBoolWord, Short31, Long64", async () => {
    const sig = await signAndRegister(ctx, kp, msg);
    const data = verifyData(kp.publicKey, sig, msg);
    await sdk.mock.setMode(ctx, Mode.Empty);
    expect(await call(A01, data)).to.equal("0x");
    await sdk.mock.setMode(ctx, Mode.ZeroWord);
    expect(await call(A01, data)).to.equal("0x" + "00".repeat(32));
    await sdk.mock.setMode(ctx, Mode.Revert);
    let err;
    try { await call(A01, data); } catch (e) { err = e; }
    expect(err).to.not.equal(undefined);
    await sdk.mock.setMode(ctx, Mode.NonBoolWord);
    expect(BigInt(await call(A01, data))).to.equal(2n);
    await sdk.mock.setMode(ctx, Mode.Short31);
    expect(ethers.dataLength(await call(A01, data))).to.equal(31);
    await sdk.mock.setMode(ctx, Mode.Long64);
    expect(ethers.dataLength(await call(A01, data))).to.equal(64);
  });

  it("with no code at the precompile address (mainnet), a call succeeds with empty return data", async () => {
    await sdk.mock.clearMocks(require("hardhat"));
    expect(await call(A01, verifyData(kp.publicKey, new Uint8Array(4627), msg))).to.equal("0x");
    Object.assign(ctx, await sdk.mock.installMocks(require("hardhat"))); // restore (storage was kept by hardhat)
  });
});
