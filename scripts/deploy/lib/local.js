"use strict";
// Local (Hardhat, chain 31337) deployment: installs the base precompile mock, registers the known-answer vector with
// it (verified off chain first), then runs the shared M1 deployment with Hardhat account #0.
const { join } = require("node:path");
const { deployM1 } = require("./core");
const { katVector, installLocalKat } = require("./kat");
const { compileDeployContracts } = require("./compile");

const REPO = join(__dirname, "..", "..", "..");

/** Hardhat artifact by name (sync), or null. */
const artifactLoader = (hre) => (name) => { try { return hre.artifacts.readArtifactSync(name); } catch (_) { return null; } };

/**
 * @param {object} hre Hardhat runtime environment (network hardhat or localhost).
 * @param {object} [opts] overrides for core.deployM1 (paths, tokenArtifact, failAt, log, dryRun, signer, ...).
 */
async function deployLocal(hre, opts = {}) {
  const kat = katVector();
  let mocks = null;
  const signer = opts.signer ?? (await hre.ethers.getSigners())[0];
  const ephemeral = hre.network.name === "hardhat";
  const result = await deployM1({
    network: "local",
    provider: hre.ethers.provider,
    signer,
    artifact: artifactLoader(hre),
    tokenArtifact: compileDeployContracts().KeelTestFUSD,
    manifestPath: join(REPO, "deployments", "local.json"),
    journalPath: join(REPO, "deployments", "local.journal.json"),
    manifestNetwork: "local",
    kat,
    prepare: async () => { mocks = await installLocalKat(hre, kat); },
    fresh: ephemeral && opts.fresh !== false, // the in-process chain starts empty every run
    ...opts,
  });
  return { ...result, kat, mocks };
}

module.exports = { deployLocal, artifactLoader, REPO };

/**
 * Local FULL deployment (milestone M4: modules, listings, optional --seed-liquidity stage, the seal as the last step).
 * The deployer's ML-DSA key is generated deterministically here and registered with the base precompile mock; on Diana
 * it comes from the env file.
 * @param {object} hre
 * @param {object} [opts] overrides for full.deployFull (manifestPath, journalPath, seedLiquidity, ...)
 */
async function deployLocalFull(hre, opts = {}) {
  const { deployFull } = require("./full");
  const { keccak_256 } = require("@noble/hashes/sha3.js");
  const sdk = require("../../../sdk");
  const kat = katVector();
  const signer = opts.signer ?? (await hre.ethers.getSigners())[0];
  const ephemeral = hre.network.name === "hardhat";
  const tok = compileDeployContracts();
  const key = sdk.keygen(keccak_256(sdk.utf8("keel-deploy/deployer-mldsa/v1")));
  const out = { kat, key, mocks: null };
  const o = {
    network: "local",
    provider: hre.ethers.provider,
    signer,
    artifact: artifactLoader(hre),
    tokenArtifacts: { fUSD: tok.KeelTestFUSD, asset: tok.KeelTestAsset },
    manifestPath: join(REPO, "deployments", "local.json"),
    journalPath: join(REPO, "deployments", "local.journal.json"),
    manifestNetwork: "local",
    kat,
    actor: { key, registerSig: async (pk, sig, text) => sdk.mock.registerVerified(out.mocks.verifyMock, pk, sig, text) },
    fresh: ephemeral && opts.fresh !== false,
    fallbackGas: require("./diana").localFallbackGas(),
    ...opts,
  };
  o.prepare = async () => {
    // mock registrations come from a helper signer (not the deployer): a resumed run must not move the deployer's nonce
    const helper = (await hre.ethers.getSigners())[9];
    out.mocks = await installLocalKat(hre, kat, helper);
    await sdk.mock.registerKey(out.mocks.statusMock, await signer.getAddress(), key.publicKey, { algorithmId: 1, possessionProven: true });
    if (opts.prepare) await opts.prepare();
  };
  const result = await deployFull(o);
  return { ...result, ...out };
}

module.exports.deployLocalFull = deployLocalFull;
