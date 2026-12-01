"use strict";
// P02: PQGate (A2.1). Real ML-DSA-87 signatures (noble), registered with the base mock only after off-chain
// verification (test/helpers.js signAndRegister). The mock never accepts an unregistered triple.
const { expect } = require("chai");
const { ethers, sdk, testKey, withMocks, signAndRegister, flipBit } = require("../../helpers");
const ct = require("../../../sdk/keel/cleartext");

const { Mode } = sdk.mock;
const A01_40 = "0000000000000000000000000000000000000a01";
const A02_40 = "0000000000000000000000000000000000000a02";

/** A real signing text, so the gate is exercised with the format it will carry. */
const textFor = (account, n = 7) =>
  ct.begin("FREEZE", 31337, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", account).finish(n, 123456);

/** Resolve a call into "ok" (returned true), the custom error name, or "revert-no-data" (e.g. out of gas). */
async function outcome(H, p) {
  try {
    const r = await p;
    return r === true ? "ok" : `returned ${r}`;
  } catch (e) {
    const data = e.data ?? e.error?.data;
    if (!data || data === "0x") return "revert-no-data";
    const parsed = H.interface.parseError(data);
    return parsed ? parsed.name : `revert ${data.slice(0, 10)}`;
  }
}

describe("P02 PQGate", function () {
  const ctx = withMocks();
  let H;
  const kpA = testKey("p02/pqgate/A");
  const kpB = testKey("p02/pqgate/B");
  const hA = ethers.keccak256(kpA.publicKey);
  const hB = ethers.keccak256(kpB.publicKey);
  const fresh = () => ethers.Wallet.createRandom().address;
  const h = sdk.hex;

  before(async () => {
    H = await (await ethers.getContractFactory("PQGateHarness")).deploy();
  });

  it("pqgate.verifies_registered_pinned_key", async () => {
    const acct = fresh();
    await sdk.mock.registerKey(ctx.statusMock, acct, kpA.publicKey);
    const text = textFor(acct);
    const sig = await signAndRegister(ctx, kpA, text, { deterministic: true });
    expect(await H.verifyAccount(acct, hA, h(text), h(sig))).to.equal(true);
    expect(await H.pinnedKey(acct, hA)).to.equal(h(kpA.publicKey));
    // a hedged signature of the same text also verifies (signatures are not unique; uniqueness is the nonce)
    const hedged = await signAndRegister(ctx, kpA, text);
    expect(await H.verifyAccount(acct, hA, h(text), h(hedged))).to.equal(true);
    // and the negative space: other text, tampered signature, signature over another account's text
    const other = textFor(acct, 8);
    await expect(H.verifyAccount(acct, hA, h(other), h(sig))).to.be.revertedWithCustomError(H, "BadSignature");
    await expect(H.verifyAccount(acct, hA, h(text), h(flipBit(sig, 2000)))).to.be.revertedWithCustomError(H, "BadSignature");
    const acct2 = fresh();
    await sdk.mock.registerKey(ctx.statusMock, acct2, kpA.publicKey);
    await expect(H.verifyAccount(acct2, hA, h(textFor(acct2)), h(sig))).to.be.revertedWithCustomError(H, "BadSignature");
  });

  it("pqgate.keychanged_when_chain_key_differs (ADV)", async () => {
    const acct = fresh();
    const text = textFor(acct);
    // pinned A, chain now shows B; B's signature is a registered valid triple and still refused
    await sdk.mock.registerKey(ctx.statusMock, acct, kpB.publicKey);
    const sigB = await signAndRegister(ctx, kpB, text, { deterministic: true });
    const sigA = await signAndRegister(ctx, kpA, text, { deterministic: true });
    await expect(H.verifyAccount(acct, hA, h(text), h(sigB))).to.be.revertedWithCustomError(H, "KeyChanged");
    await expect(H.verifyAccount(acct, hA, h(text), h(sigA))).to.be.revertedWithCustomError(H, "KeyChanged");
    await expect(H.pinnedKey(acct, hA)).to.be.revertedWithCustomError(H, "KeyChanged");
    // an unopened account (pinned hash 0) never matches any key
    await expect(H.verifyAccount(acct, ethers.ZeroHash, h(text), h(sigB))).to.be.revertedWithCustomError(H, "KeyChanged");
    // control: with the matching pin the same call passes
    expect(await H.verifyAccount(acct, hB, h(text), h(sigB))).to.equal(true);
  });

  it("pqgate.refuses_unregistered_alg2_or_no_possession (ADV, three cases)", async () => {
    const cases = [
      ["unregistered", null],
      ["algorithm 2", { algorithmId: 2 }],
      ["no possession", { possessionProven: false }],
    ];
    for (const [name, opts] of cases) {
      const acct = fresh();
      if (opts) await sdk.mock.registerKey(ctx.statusMock, acct, kpA.publicKey, opts);
      const text = textFor(acct);
      const sig = await signAndRegister(ctx, kpA, text, { deterministic: true }); // the triple itself is valid
      await expect(H.verifyAccount(acct, hA, h(text), h(sig)), name).to.be.revertedWithCustomError(H, "NoPqKey");
    }
  });

  it("pqgate.failclosed_Empty_Short31_Long64_NonBoolWord_ZeroWord_Revert (ADV, L5)", async () => {
    const acct = fresh();
    await sdk.mock.registerKey(ctx.statusMock, acct, kpA.publicKey);
    const text = textFor(acct);
    const sig = await signAndRegister(ctx, kpA, text, { deterministic: true });
    const args = [acct, hA, h(text), h(sig)];
    const keyArgs = [h(kpA.publicKey), hA, h(text), h(sig)];
    expect(await H.verifyAccount(...args)).to.equal(true); // valid in Normal mode
    const modes = { Empty: Mode.Empty, Short31: Mode.Short31, Long64: Mode.Long64, NonBoolWord: Mode.NonBoolWord, ZeroWord: Mode.ZeroWord, Revert: Mode.Revert };
    const seen = [];
    for (const [name, m] of Object.entries(modes)) {
      // both precompiles failing: the key read fails first
      await sdk.mock.setMode(ctx, m);
      expect(await outcome(H, H.verifyAccount(...args)), `both ${name}`).to.equal("PrecompileUnavailable");
      // only pqcVerify failing: the key read succeeds, the verify answer is refused
      await sdk.mock.setMode(ctx, Mode.Normal);
      await (await ctx.verifyMock.setMode(m)).wait();
      const want = m === Mode.ZeroWord ? "BadSignature" : "PrecompileUnavailable";
      expect(await outcome(H, H.verifyAccount(...args)), `verify ${name}`).to.equal(want);
      expect(await outcome(H, H.verifyWithKey(...keyArgs)), `withKey ${name}`).to.equal(want);
      await (await ctx.verifyMock.setMode(Mode.Normal)).wait();
      // only pqcKeyStatus failing
      await (await ctx.statusMock.setMode(m)).wait();
      expect(await outcome(H, H.verifyAccount(...args)), `status ${name}`).to.equal("PrecompileUnavailable");
      await (await ctx.statusMock.setMode(Mode.Normal)).wait();
      seen.push(name);
    }
    // no code at all at the precompiles (mainnet behaviour: success with empty data)
    const hre = require("hardhat");
    await sdk.mock.clearMocks(hre);
    expect(await outcome(H, H.verifyAccount(...args))).to.equal("PrecompileUnavailable");
    expect(await outcome(H, H.verifyWithKey(...keyArgs))).to.equal("PrecompileUnavailable");
    Object.assign(ctx, await sdk.mock.installMocks(hre));
    expect(seen).to.have.length(6);
  });

  it("pqgate.lowgas_below_260k (ADV)", async () => {
    const acct = fresh();
    await sdk.mock.registerKey(ctx.statusMock, acct, kpA.publicKey);
    const text = textFor(acct);
    const sig = await signAndRegister(ctx, kpA, text, { deterministic: true });
    const args = [acct, hA, h(text), h(sig)];
    const keyArgs = [h(kpA.publicKey), hA, h(text), h(sig)];
    for (const [fn, a] of [["verifyAccount", args], ["verifyWithKey", keyArgs]]) {
      const results = [];
      for (let g = 300_000; g <= 900_000; g += 10_000) results.push([g, await outcome(H, H[fn](...a, { gasLimit: g }))]);
      const kinds = new Set(results.map((r) => r[1]));
      // gas starvation never yields acceptance, never a false "invalid", never PrecompileUnavailable
      for (const k of kinds) expect(["ok", "LowGas", "revert-no-data"], `${fn}: ${k}`).to.include(k);
      expect(kinds.has("LowGas"), `${fn} reports LowGas somewhere`).to.equal(true);
      expect(kinds.has("ok"), `${fn} succeeds with enough gas`).to.equal(true);
      // monotone: once it succeeds, more gas always succeeds
      const firstOk = results.findIndex((r) => r[1] === "ok");
      expect(results.slice(firstOk).every((r) => r[1] === "ok"), fn).to.equal(true);
      expect(results.slice(0, firstOk).every((r) => r[1] !== "ok"), fn).to.equal(true);
    }
    // the floor is the library's: QorePQC.MIN_GAS = 260,000 is checked right before the staticcall
    const used = await H.verifyAccountGas(...args);
    expect(used).to.be.greaterThan(0n);
  });

  it("pqgate.verifyWithKey_hash_mismatch_refused (ADV)", async () => {
    const acct = fresh();
    const text = textFor(acct);
    const sigA = await signAndRegister(ctx, kpA, text, { deterministic: true });
    const sigB = await signAndRegister(ctx, kpB, text, { deterministic: true });
    expect(await H.verifyWithKey(h(kpA.publicKey), hA, h(text), h(sigA))).to.equal(true);
    // a different key with its own valid signature, presented against A's pinned hash
    await expect(H.verifyWithKey(h(kpB.publicKey), hA, h(text), h(sigB))).to.be.revertedWithCustomError(H, "KeyChanged");
    // A's key with a one-byte-altered key body (hash differs) is refused before any verify
    await expect(H.verifyWithKey(h(flipBit(kpA.publicKey, 5)), hA, h(text), h(sigA))).to.be.revertedWithCustomError(H, "KeyChanged");
    // the right key with a signature by another key
    await expect(H.verifyWithKey(h(kpA.publicKey), hA, h(text), h(sigB))).to.be.revertedWithCustomError(H, "BadSignature");
    // pinned hash 0 matches nothing
    await expect(H.verifyWithKey(h(kpA.publicKey), ethers.ZeroHash, h(text), h(sigA))).to.be.revertedWithCustomError(H, "KeyChanged");
  });

  it("pqgate.full_width_addresses_in_runtime_code", async () => {
    const code = (await ethers.provider.getCode(await H.getAddress())).toLowerCase();
    expect(code.includes(A01_40), "0x...0a01 in runtime code").to.equal(true);
    expect(code.includes(A02_40), "0x...0a02 in runtime code").to.equal(true);
    expect((await H.PQC_VERIFY()).toLowerCase()).to.equal("0x" + A01_40);
    expect((await H.PQC_KEY_STATUS()).toLowerCase()).to.equal("0x" + A02_40);
    // the immutables are what puts them there: the artifact (immutables unfilled) has neither, the base
    // library's constants alone compile to PUSH2 0x0a01 / 0x0a02
    const art = await require("hardhat").artifacts.readArtifact("PQGateHarness");
    expect(art.deployedBytecode.toLowerCase().includes(A01_40)).to.equal(false);
  });
});
