"use strict";
// Helpers for the local precompile stand-in (contracts/test/MockPqcPrecompile.sol) under Hardhat.
// The mock answers true ONLY for (pubkey, signature, message) triples registered here, and this module registers a
// triple only after verifying it off chain with noble ML-DSA-87. There is no accept-anything path.
const { AbiCoder, keccak256 } = require("ethers");
const { hex } = require("./bytes");
const pq = require("./pq");

const A01 = "0x0000000000000000000000000000000000000a01";
const A02 = "0x0000000000000000000000000000000000000a02";
const Mode = Object.freeze({ Normal: 0, Empty: 1, ZeroWord: 2, Revert: 3, NonBoolWord: 4, Short31: 5, Long64: 6 });
const coder = AbiCoder.defaultAbiCoder();

/** keccak256(abi.encode(pubkey, signature, message)): the key the mock stores. @returns {string} 0x hex */
const tripleHash = (pk, sig, msg) => keccak256(coder.encode(["bytes", "bytes", "bytes"], [hex(pk), hex(sig), hex(msg)]));

/**
 * Install the mock runtime code at both precompile addresses.
 * @param {object} hre Hardhat runtime environment.
 * @returns {Promise<{verifyMock: import("ethers").Contract, statusMock: import("ethers").Contract}>}
 *   verifyMock = contract at 0xa01 (register triples here), statusMock = contract at 0xa02 (register keys here).
 */
async function installMocks(hre) {
  const art = await hre.artifacts.readArtifact("MockPqcPrecompile");
  for (const a of [A01, A02]) await hre.network.provider.send("hardhat_setCode", [a, art.deployedBytecode]);
  const verifyMock = await hre.ethers.getContractAt("MockPqcPrecompile", A01);
  const statusMock = await hre.ethers.getContractAt("MockPqcPrecompile", A02);
  return { verifyMock, statusMock };
}

/** Remove the precompile code (an address with no code behaves like mainnet: success with empty return data). */
async function clearMocks(hre) {
  for (const a of [A01, A02]) await hre.network.provider.send("hardhat_setCode", [a, "0x"]);
}

/**
 * Verify (pk, sig, msg) off chain with noble and, only if it verifies, register the triple with the mock.
 * @returns {Promise<void>} @throws {Error} if the signature does not verify off chain (nothing is registered).
 */
async function registerVerified(verifyMock, pk, sig, msg) {
  if (!pq.verify(sig, msg, pk)) throw new Error("registerVerified: signature does not verify off chain; not registered");
  await (await verifyMock.allowTriple(tripleHash(pk, sig, msg))).wait();
}

/** Register a pqcKeyStatus answer for `account`. algorithmId 1 = ML-DSA-87. */
async function registerKey(statusMock, account, pk, { algorithmId = 1, possessionProven = true } = {}) {
  await (await statusMock.registerKey(account, algorithmId, hex(pk), possessionProven)).wait();
}

/** Set the failure mode on both mocks. @param {{verifyMock: object, statusMock: object}} mocks @param {number} mode one of Mode */
async function setMode(mocks, mode) {
  await (await mocks.verifyMock.setMode(mode)).wait();
  await (await mocks.statusMock.setMode(mode)).wait();
}

module.exports = { A01, A02, Mode, tripleHash, installMocks, clearMocks, registerVerified, registerKey, setMode };
