"use strict";
// Shared test helpers. Test key material is derived from public labels: it is NOT secret and must never be used on a live network.
const hre = require("hardhat");
const { ethers } = hre;
const { keccak_256 } = require("@noble/hashes/sha3.js");
const sdk = require("../sdk");

const rpc = (m, p = []) => hre.network.provider.send(m, p);
const det = (label, n = 32) => keccak_256(sdk.utf8("qday-app-test/" + label)).slice(0, n);

/** A key pair from a public label (reproducible). */
const testKey = (label) => sdk.keygen(det("mldsa/" + label));

/**
 * Mocha helper: snapshot the chain, install the precompile mocks, and restore everything afterwards, so test files do
 * not leak chain state or precompile code into each other. Returns a live object with {verifyMock, statusMock}.
 */
function withMocks() {
  const ctx = {};
  let snap;
  before(async () => {
    snap = await rpc("evm_snapshot");
    Object.assign(ctx, await sdk.mock.installMocks(hre));
  });
  afterEach(async () => {
    if (ctx.verifyMock) await sdk.mock.setMode(ctx, sdk.mock.Mode.Normal);
  });
  after(async () => {
    await rpc("evm_revert", [snap]);
  });
  return ctx;
}

/** Sign `msg` with `kp` (hedged unless deterministic) and register the verified triple with the mock. Returns the signature. */
async function signAndRegister(ctx, kp, msg, opts) {
  const sig = sdk.sign(msg, kp.secretKey, opts);
  await sdk.mock.registerVerified(ctx.verifyMock, kp.publicKey, sig, msg);
  return sig;
}

const flipBit = (u8, i = 100) => { const c = u8.slice(); c[i] ^= 1; return c; };

module.exports = { hre, ethers, rpc, det, testKey, withMocks, signAndRegister, flipBit, sdk };
