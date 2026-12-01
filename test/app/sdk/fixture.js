"use strict";
// P15 SDK test fixture: a local system the SDK client can talk to end to end.
//   AssetRegistryMock (P03) -> KeelRender (real, local chain) -> AccountsClientMock (P15, contracts/test/keel/p15) and
//   MiniAccountsHarness (P03, exact IKeelAccounts.send). Real ML-DSA-87; the base precompile mock accepts a triple only
//   after noble verified it (registeringTransport below does that, as the test kit's signAction does).
const { ethers, sdk } = require("../../helpers");
const { keccak_256 } = require("@noble/hashes/sha3.js");
const keel = require("../../../sdk/keel");
const { createApprover, SeedHolder } = require("../../../sdk/keel/approver/core");

const det = (label) => keccak_256(new TextEncoder().encode("qday-app-test/p15/" + label));
const FUSD = "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB";

/** Deploy registry + render + accounts mock + mini harness; returns contracts and a parsed manifest. */
async function deployClientSystem() {
  const [deployer] = await ethers.getSigners();
  const reg = await (await ethers.getContractFactory("AssetRegistryMock")).deploy();
  await (await reg.list(FUSD, "fUSD", 6)).wait();
  const render = await (await ethers.getContractFactory("KeelRender")).deploy(await reg.getAddress());
  const accounts = await (await ethers.getContractFactory("AccountsClientMock")).deploy(await render.getAddress());
  const mini = await (await ethers.getContractFactory("MiniAccountsHarness")).deploy(await render.getAddress());
  const A = {
    accounts: await accounts.getAddress(), render: await render.getAddress(), reg: await reg.getAddress(), mini: await mini.getAddress(),
  };
  const manifestJson = {
    network: "local", chainId: 31337, milestone: "M1", deployer: deployer.address,
    contracts: { KeelAccounts: A.accounts, KeelLedger: A.reg, KeelRender: A.render, KeelPolicy: ethers.getAddress("0x" + "0".repeat(39) + "1"), KeelParams: ethers.getAddress("0x" + "0".repeat(39) + "2") },
    tokens: { fUSD: { address: FUSD, decimals: 6, assetId: 0 } },
    windowTargets: [A.accounts, A.render, A.reg, "0x0000000000000000000000000000000000000a01", "0x0000000000000000000000000000000000000a02"].map((a) => a.toLowerCase()),
    buildHash: "0x" + "ab".repeat(32), deployedAt: "2026-11-28T00:00:00Z",
  };
  const manifest = keel.deployments.parseManifest(manifestJson);
  return { reg, render, accounts, mini, A, manifest, manifestJson };
}

/** A funded wallet and a strong key registered with the status mock. */
async function user(label, mocks) {
  const wallet = new ethers.Wallet(ethers.hexlify(det("wallet/" + label)), ethers.provider);
  await ethers.provider.send("hardhat_setBalance", [wallet.address, "0x" + (10n ** 21n).toString(16)]);
  const seed = det("mldsa/" + label);
  const publicKey = keel.pqkey.publicKeyOf(seed);
  if (mocks) await sdk.mock.registerKey(mocks.statusMock, wallet.address, publicKey);
  return { wallet, address: wallet.address, seed, publicKey };
}

/**
 * An Approver core for `u` with an auto-approving screen (records every screen it was shown).
 * @returns {{core, screens: object[], seeds: SeedHolder}}
 */
function approverFor(u, manifest, { rpcs = [ethers.provider], confirm, sheet = null } = {}) {
  const screens = [];
  const seeds = new SeedHolder({ idleMs: 60_000 });
  seeds.set(u.seed.slice());
  const own = { sheet }; // the recovery sheet THIS Approver made (tests set it when they make one)
  const core = createApprover({
    manifest, account: u.address, publicKey: u.publicKey, rpcs, seeds, sheet: () => own.sheet,
    confirm: confirm ?? (async (s) => { screens.push(s); return true; }),
  });
  return { core, screens, seeds, own };
}

/**
 * Transport that forwards to the Approver core (same messages as the browser) and, for evm-call items, registers the
 * verified triple with the precompile mock so the contract's pqcVerify accepts it (the mock never accepts unverified
 * triples). `text` is fetched from the contract, i.e. exactly what the contract will verify.
 */
function registeringTransport(core, mocks, u) {
  const direct = new keel.protocol.DirectTransport(core);
  const calls = [];
  return {
    calls,
    async request(fields) {
      calls.push(fields);
      const sigs = await direct.request(fields);
      const items = fields.kind === "bundle" ? fields.items : [fields];
      for (const [i, it] of items.entries()) {
        if (it.kind !== "evm-call") continue;
        const c = new ethers.Contract(it.app, ["function render(address,bytes) view returns (bytes)"], ethers.provider);
        const text = ethers.getBytes(await c.render(u.address, it.calldata));
        await sdk.mock.registerVerified(mocks.verifyMock, u.publicKey, ethers.getBytes(sigs[i]), text);
      }
      return sigs;
    },
  };
}

module.exports = { det, FUSD, deployClientSystem, user, approverFor, registeringTransport };
