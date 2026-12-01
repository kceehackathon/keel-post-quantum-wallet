"use strict";
// Installing the precompile stand-ins. Both are TEST ONLY and never accept an unverified triple:
// a triple is registered only through sdk.mock.registerVerified, which verifies with noble ML-DSA-87 first.
const hre = require("hardhat");
const sdk = require("../../../sdk");
const { keccak_256 } = require("@noble/hashes/sha3.js");

const { A01, A02 } = sdk.mock;

/**
 * Install a mock at both precompile addresses.
 * @param {"MockPqcPrecompile"|"MockPqcGas"} [name] which contract's runtime code to install (default the base mock).
 * @returns {Promise<{verifyMock: import("ethers").Contract, statusMock: import("ethers").Contract, name: string}>}
 *   Both MockPqcPrecompile and MockPqcGas share the registry ABI, so the base mock's ABI is used for the handles
 *   (plus `setBurnGas` for the gas variant).
 */
async function installPrecompiles(name = "MockPqcPrecompile") {
  if (name === "MockPqcPrecompile") return { ...(await sdk.mock.installMocks(hre)), name };
  const art = await hre.artifacts.readArtifact(name);
  for (const a of [A01, A02]) await hre.network.provider.send("hardhat_setCode", [a, art.deployedBytecode]);
  return {
    verifyMock: await hre.ethers.getContractAt(name, A01),
    statusMock: await hre.ethers.getContractAt(name, A02),
    name,
  };
}

/** Handles to whichever mock is installed (the registry ABI is common to both). */
async function currentMocks() {
  return {
    verifyMock: await hre.ethers.getContractAt("MockPqcPrecompile", A01),
    statusMock: await hre.ethers.getContractAt("MockPqcPrecompile", A02),
  };
}

/**
 * The known-answer vector the Keel constructors check: a valid (pk, sig, msg) registered with the mock, and the same
 * vector with one bit of `msg` flipped, which is NOT registered (so it must verify false).
 * @param {{verifyMock: import("ethers").Contract}} mocks
 */
async function registerKat(mocks) {
  const seed = keccak_256(sdk.utf8("qday-app-test/kat/seed"));
  const kp = sdk.keygen(seed);
  const msg = sdk.utf8("KEEL KNOWN ANSWER TEST v1");
  const sig = sdk.sign(msg, kp.secretKey, { deterministic: true });
  await sdk.mock.registerVerified(mocks.verifyMock, kp.publicKey, sig, msg);
  const bad = msg.slice();
  bad[0] ^= 1;
  return { katPk: sdk.hex(kp.publicKey), katSig: sdk.hex(sig), katMsg: sdk.hex(msg), katMsgFlipped: sdk.hex(bad) };
}

module.exports = { A01, A02, installPrecompiles, currentMocks, registerKat };
