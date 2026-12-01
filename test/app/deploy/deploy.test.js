"use strict";
// P17 acceptance tests: the real deployment script (scripts/deploy) against the in-process Hardhat chain.
const { expect } = require("chai");
const { mkdtempSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");
const sdk = require("../../../sdk");
const { parseManifest } = require("../../../sdk/keel/deployments");
const { deployLocal, artifactLoader } = require("../../../scripts/deploy/lib/local");
const { deployM1, DEAD, SEED_UNITS, RESERVE_SEED_FUSD } = require("../../../scripts/deploy/lib/core");
const { katVector } = require("../../../scripts/deploy/lib/kat");
const { compileDeployContracts } = require("../../../scripts/deploy/lib/compile");
const schema = require("../../../deployments/schema.json");

const U = 10n ** 6n;
const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };
const quiet = () => {};

/** Fresh temp paths for one deployment's manifest and journal. */
function paths(tag) {
  const d = mkdtempSync(join(tmpdir(), `keel-deploy-${tag}-`));
  return { manifestPath: join(d, "local.json"), journalPath: join(d, "local.journal.json") };
}
const run = (p, extra = {}) => deployLocal(hre, { ...p, log: quiet, ...extra });
const at = (name, addr) => ethers.getContractAt(name, addr);
const nonceOf = async (a) => ethers.provider.getTransactionCount(a, "pending");

/** Minimal JSON-schema check of deployments/schema.json's rules that the SDK parser does not repeat. */
function checkAgainstSchema(m) {
  for (const k of Object.keys(m)) expect(Object.keys(schema.properties), `unknown top-level field ${k}`).to.include(k);
  for (const k of schema.required) expect(m, `missing ${k}`).to.have.property(k);
  for (const k of schema.properties.contracts.required) expect(m.contracts, `contract ${k}`).to.have.property(k);
  for (const t of Object.values(m.tokens)) for (const k of Object.keys(t)) expect(["address", "decimals", "assetId"]).to.include(k);
  expect(m.buildHash).to.match(new RegExp(schema.properties.buildHash.pattern));
  for (const a of m.windowTargets) expect(a).to.match(/^0x[0-9a-f]{40}$/);
  expect(schema.properties.chainId.enum).to.include(m.chainId);
}

describe("P17 deployment (scripts/deploy)", function () {
  let snap;
  before(async () => { snap = await kit.rpc("evm_snapshot"); });
  after(async () => { await kit.rpc("evm_revert", [snap]); });

  it("deploy.local_full_system_wired_once", async () => {
    const p = paths("full");
    const { manifest, journal } = await run(p);
    const c = manifest.contracts;
    // every wiring getter (the script's own read-back is recorded too and must be all true)
    expect(Object.values(journal.checks).every((v) => v === true), JSON.stringify(journal.checks)).to.equal(true);
    const ledger = await at("KeelLedger", c.KeelLedger);
    const policy = await at("KeelPolicy", c.KeelPolicy);
    const params = await at("KeelParams", c.KeelParams);
    const desk = await at("ClaimDesk", c.ClaimDesk);
    expect(await ledger.accounts()).to.equal(c.KeelAccounts);
    expect(await ledger.policy()).to.equal(c.KeelPolicy);
    expect(await ledger.claimDesk()).to.equal(c.ClaimDesk);
    expect(await ledger.boxFactory()).to.equal(c.DepositBoxFactory);
    expect(await ledger.params()).to.equal(c.KeelParams);
    expect(await ledger.pools()).to.equal(ethers.ZeroAddress);
    expect(await ledger.credit()).to.equal(ethers.ZeroAddress);
    expect(await policy.accounts()).to.equal(c.KeelAccounts);
    expect(await params.fusdUnit()).to.equal(U);
    expect(await ledger.isSealed(), "the M1 run seals as its last step").to.equal(true);
    expect(await desk.accounts()).to.equal(c.KeelAccounts);
    // each wire ran exactly once, as one recorded tx
    for (const id of ["wire.ledger", "wire.policy", "seal.ledger"]) {
      expect(journal.steps[id].status).to.equal("done");
      expect(journal.steps[id].tx).to.match(/^0x[0-9a-f]{64}$/);
    }
    expect(Object.keys(journal.steps).filter((k) => k.startsWith("wire.")).length).to.equal(2); // KeelParams has no wiring

    // the deployed system works end to end: open, session, deposit through the box, send, withdraw
    const accounts = await at("KeelAccounts", c.KeelAccounts);
    const sys = { contracts: { KeelAccounts: accounts } };
    const alice = await kit.freshAccount(sys, { label: "p17/alice" });
    const bob = await kit.freshAccount(sys, { label: "p17/bob" });
    const fusd = new ethers.Contract(manifest.tokens.fUSD.address, compileDeployContracts().KeelTestFUSD.abi, (await ethers.getSigners())[5]);
    const factory = await at("DepositBoxFactory", c.DepositBoxFactory);
    await (await fusd.mint(await factory.boxOf(alice.address), 300n * U)).wait();
    await (await ledger.flush(alice.address, 0)).wait();
    expect((await ledger.supplyOf(0, alice.address)).amount).to.equal(300n * U);
    await (await accounts.connect(alice.wallet).send(bob.address, 0, 40n * U, 1, ethers.ZeroHash, EMPTY)).wait();
    expect((await ledger.supplyOf(0, bob.address)).amount).to.equal(40n * U);
    const out = ethers.Wallet.createRandom().address;
    const data = await kit.signAction(alice.wallet, accounts, "withdraw", [out, 0, 25n * U, 1]);
    await (await alice.wallet.sendTransaction({ to: c.KeelAccounts, data })).wait();
    expect(await fusd.balanceOf(out)).to.equal(25n * U);
  });

  it("deploy.manifest_complete_and_targets_exact", async () => {
    const p = paths("manifest");
    await run(p);
    const m = JSON.parse(readFileSync(p.manifestPath, "utf8"));
    checkAgainstSchema(m);
    const parsed = parseManifest(m); // the SDK's validator (rejects unknown fields)
    expect(parsed.chainId).to.equal(31337);
    expect(parsed.milestone).to.equal("M1");
    // ADV: exactly [KeelAccounts, ClaimDesk], lower case, nothing else (A2.2 amendment: the window checks the
    // recipient only; claiming is a direct ClaimDesk call, and ClaimDesk moves no caller value: LIVE_DEPLOYMENT.md)
    expect(m.windowTargets).to.deep.equal([m.contracts.KeelAccounts.toLowerCase(), m.contracts.ClaimDesk.toLowerCase()]);
    const others = [...Object.entries(m.contracts).filter(([n]) => n !== "KeelAccounts" && n !== "ClaimDesk").map(([, a]) => a), ...Object.values(m.tokens).map((t) => t.address),
      "0x0000000000000000000000000000000000000a01", "0x0000000000000000000000000000000000000a02"];
    for (const a of others) expect(m.windowTargets).to.not.include(a.toLowerCase());
    // every M1 contract is present and has code; nothing that M1 does not deploy is named
    for (const n of ["KeelAccounts", "KeelLedger", "KeelRender", "KeelPolicy", "KeelParams", "ClaimDesk", "DepositBoxFactory", "WQOR"]) {
      expect(m.contracts, n).to.have.property(n);
      expect(await ethers.provider.getCode(m.contracts[n])).to.not.equal("0x");
    }
    for (const n of ["KeelPools", "KeelCredit", "Guardians", "AdminQuorum", "PriceBrake", "Tripwire"]) expect(m.contracts).to.not.have.property(n);
    // KeelLens (its artifact exists in this build): deployed, pointing at this KeelAccounts, not a window target
    expect(m.contracts, "KeelLens").to.have.property("KeelLens");
    expect(await (await at("KeelLens", m.contracts.KeelLens)).ACCOUNTS()).to.equal(m.contracts.KeelAccounts);
    // every token carries the assetId the ledger gave it (the SDK needs it); D69: M1 lists fUSD only
    expect(Object.keys(m.tokens)).to.deep.equal(["fUSD"]);
    const ledger = await at("KeelLedger", m.contracts.KeelLedger);
    const info = await ledger.assetInfo(m.tokens.fUSD.assetId);
    expect(info.token).to.equal(m.tokens.fUSD.address);
    expect(info.symbol).to.equal("fUSD");
    expect(Number(info.decimals)).to.equal(m.tokens.fUSD.decimals);
    expect(m.tokens.fUSD.decimals).to.equal(6);
    // build hash = keccak256 over the runtime code of the listed contracts in name order
    let codes = "0x";
    for (const n of Object.keys(m.contracts).sort()) codes = ethers.concat([codes, await ethers.provider.getCode(m.contracts[n])]);
    expect(m.buildHash).to.equal(ethers.keccak256(codes));
    // creation tx hashes of every contract, and they created what the manifest says
    for (const [n, a] of Object.entries(m.contracts)) {
      const rc = await ethers.provider.getTransactionReceipt(m.txHashes[n]);
      expect(rc.contractAddress, n).to.equal(a);
    }
  });

  it("deploy.stops_on_fee_on_transfer_token", async () => {
    const p = paths("fot");
    const fot = await hre.artifacts.readArtifact("FeeOnTransferToken");
    let err;
    try { await run(p, { tokenArtifact: fot }); } catch (e) { err = e; }
    expect(err?.code, String(err)).to.equal("FeeOnTransfer");
    expect(existsSync(p.manifestPath)).to.equal(false);
    const j = JSON.parse(readFileSync(p.journalPath, "utf8"));
    expect(j.steps["fusd.seed"].status).to.equal("feeOnTransfer");
    expect(j.steps["list.fUSD"]).to.equal(undefined);
    const ledger = await at("KeelLedger", j.steps["deploy.KeelLedger"].address);
    expect(Number(await ledger.marketCount())).to.equal(0);
    // ADV: rerunning does not get past the check either
    let err2;
    try { await run(p, { tokenArtifact: fot, fresh: false }); } catch (e) { err2 = e; }
    expect(err2?.code).to.equal("FeeOnTransfer");
    expect(Number(await ledger.marketCount())).to.equal(0);
  });

  it("deploy.refuses_wrong_chain", async () => {
    const [deployer] = await ethers.getSigners();
    const base = { provider: ethers.provider, signer: deployer, artifact: artifactLoader(hre), tokenArtifact: compileDeployContracts().KeelTestFUSD, kat: katVector(), manifestNetwork: "diana-m1", log: quiet };
    const n0 = await nonceOf(deployer.address);
    // ADV: a "diana" deployment on chain 31337
    const p = paths("chain");
    let e1; try { await deployM1({ ...base, ...p, network: "diana" }); } catch (e) { e1 = e; }
    expect(e1?.code).to.equal("WrongChain");
    // ADV: mainnet 9801 is refused whatever network is asked for
    const mainnet = new Proxy(ethers.provider, { get: (t, k) => (k === "getNetwork" ? async () => ({ chainId: 9801n }) : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    for (const network of ["diana", "local"]) {
      let e2; try { await deployM1({ ...base, ...p, network, provider: mainnet }); } catch (e) { e2 = e; }
      expect(e2?.code).to.equal("WrongChain");
      expect(e2.message).to.match(/MAINNET/);
    }
    // ADV: a journal written on another chain is not resumed here
    writeFileSync(p.journalPath, JSON.stringify({ network: "diana-m1", chainId: 9800, milestone: "M1", deployer: deployer.address, steps: {} }));
    let e3; try { await deployM1({ ...base, ...p, network: "local", manifestNetwork: "local" }); } catch (e) { e3 = e; }
    expect(e3?.code).to.equal("WrongChain");
    expect(await nonceOf(deployer.address)).to.equal(n0); // nothing was sent
    expect(existsSync(p.manifestPath)).to.equal(false);
  });

  it("deploy.seeds_dead_and_reserve", async () => {
    const p = paths("seed");
    const { manifest } = await run(p);
    const ledger = await at("KeelLedger", manifest.contracts.KeelLedger);
    const unit = 10n ** BigInt(manifest.tokens.fUSD.decimals);
    const dead = await ledger.supplyOf(0, DEAD);
    expect(dead.shares).to.equal(SEED_UNITS); // D63: 1,000 base units to DEAD
    expect(dead.amount).to.equal(SEED_UNITS);
    const m = await ledger.market(0);
    expect(m.reserve).to.equal(RESERVE_SEED_FUSD * unit); // D63: 2,000 fUSD reserve
    expect(m.cash).to.equal(SEED_UNITS + RESERVE_SEED_FUSD * unit);
    expect(m.supplyShares).to.equal(SEED_UNITS); // the reserve credits no holder (amendment 1)
    const fusd = new ethers.Contract(manifest.tokens.fUSD.address, ["function balanceOf(address) view returns (uint256)"], ethers.provider);
    expect(await fusd.balanceOf(manifest.contracts.KeelLedger)).to.equal(m.cash); // I2 with nothing unattributed
    expect((await ledger.supplyOf(0, manifest.deployer)).shares).to.equal(0n);
    expect(await ledger.live()).to.equal(false); // no deposit yet: nothing but seeds
  });

  it("deploy.reserve_seed_override", async () => {
    const p = paths("reserve");
    const { manifest, journal } = await run(p, { reserveSeedFusd: 5n });
    const ledger = await at("KeelLedger", manifest.contracts.KeelLedger);
    const m = await ledger.market(0);
    expect(m.reserve).to.equal(5n * U);
    expect(m.cash).to.equal(SEED_UNITS + 5n * U);
    expect(Object.values(journal.checks).every((v) => v === true), JSON.stringify(journal.checks)).to.equal(true);
    // zero: listed with only the 1,000 seed units, no reserve transfer or sweep
    const p0 = paths("reserve0");
    const r0 = await run(p0, { reserveSeedFusd: 0n });
    const m0 = await (await at("KeelLedger", r0.manifest.contracts.KeelLedger)).market(0);
    expect(m0.reserve).to.equal(0n);
    expect(m0.cash).to.equal(SEED_UNITS);
    expect(r0.journal.steps["fusd.reserve"]).to.equal(undefined);
    expect(r0.journal.steps["reserve.sweep"]).to.equal(undefined);
  });

  it("deploy.dry_run_with_existing_token (KEEL_FUSD path)", async () => {
    // Found by the official-fUSD dry run on Diana: with an existing token the first creation is KeelParams, so the dry
    // run's KeelPolicy constructor check (an eth_call creation) landed on the stubbed KeelParams address when it was
    // sent from the deployer. It now creates from a scratch sender.
    const [deployer] = await ethers.getSigners();
    const tok = await (await new ethers.ContractFactory(compileDeployContracts().KeelTestFUSD.abi, compileDeployContracts().KeelTestFUSD.bytecode, deployer).deploy()).waitForDeployment();
    const p = paths("drytoken");
    const r = await run(p, { dryRun: true, fusdAddress: await tok.getAddress() });
    expect(r.dryRun).to.equal(true);
    expect(r.lines.find((l) => l.id === "check.KeelPolicy").result).to.match(/^succeeds/);
    expect(r.lines.some((l) => l.id === "deploy.fUSD")).to.equal(false);
    expect(existsSync(p.journalPath)).to.equal(false); // a dry run records nothing
  });

  it("deploy.idempotent_rerun_refused", async () => {
    const p = paths("rerun");
    const { manifest } = await run(p);
    const [deployer] = await ethers.getSigners();
    const n0 = await nonceOf(deployer.address);
    // ADV: the script refuses to run again on a complete deployment and sends nothing
    let err; try { await run(p, { fresh: false }); } catch (e) { err = e; }
    expect(err?.code).to.equal("AlreadyDeployed");
    expect(await nonceOf(deployer.address)).to.equal(n0);
    // ADV: and the contracts themselves refuse a second wiring, even by the deployer
    const c = manifest.contracts, Z = ethers.ZeroAddress, x = ethers.Wallet.createRandom().address;
    const ledger = await at("KeelLedger", c.KeelLedger), policy = await at("KeelPolicy", c.KeelPolicy), params = await at("KeelParams", c.KeelParams);
    await expect(ledger.wire(x, x, Z, Z, x, x, x)).to.be.revertedWithCustomError(ledger, "AlreadyWired");
    await expect(policy.wire(x, Z, Z)).to.be.revertedWithCustomError(policy, "AlreadyWired");
    expect(params.interface.getFunction("wire"), "KeelParams has no wire").to.equal(null);
    await expect(ledger.listMarket(manifest.tokens.fUSD.address, "fUSD")).to.be.revertedWithCustomError(ledger, "Sealed"); // sealed: no listing at all
    expect(await ledger.accounts()).to.equal(c.KeelAccounts);
  });

  it("deploy.resumes_after_failed_step", async () => {
    const p = paths("resume");
    let err; try { await run(p, { failAt: "wire.policy" }); } catch (e) { err = e; }
    expect(err?.code).to.equal("InjectedFailure");
    const j1 = JSON.parse(readFileSync(p.journalPath, "utf8"));
    expect(j1.complete).to.equal(undefined);
    expect(j1.steps["wire.ledger"].status).to.equal("done");
    expect(j1.steps["wire.policy"]).to.equal(undefined);
    const { manifest, journal } = await run(p, { fresh: false });
    for (const n of ["KeelAccounts", "KeelLedger", "KeelPolicy", "KeelParams", "ClaimDesk"]) expect(manifest.contracts[n]).to.equal(j1.steps[`deploy.${n}`].address);
    expect(journal.steps["wire.ledger"].tx).to.equal(j1.steps["wire.ledger"].tx); // not redone
    expect(journal.steps["wire.policy"].status).to.equal("done");
    expect(journal.complete).to.equal(true);
  });

  it("deploy.resume_redeploys_stale_claimdesk_pair", async () => {
    const p = paths("pair");
    let err; try { await run(p, { failAt: "deploy.KeelAccounts" }); } catch (e) { err = e; }
    expect(err?.code).to.equal("InjectedFailure");
    const stale = JSON.parse(readFileSync(p.journalPath, "utf8")).steps["deploy.ClaimDesk"].address;
    // the nonce moves before the rerun (on Diana: a window open), so the desk's predicted KeelAccounts is unreachable
    const [deployer] = await ethers.getSigners();
    await (await deployer.sendTransaction({ to: deployer.address, value: 0 })).wait();
    const { manifest, journal } = await run(p, { fresh: false });
    expect(manifest.contracts.ClaimDesk).to.not.equal(stale);
    expect(await (await at("ClaimDesk", manifest.contracts.ClaimDesk)).accounts()).to.equal(manifest.contracts.KeelAccounts);
    expect(journal.notes.join(" ")).to.match(/abandoned/);
  });

  it("deploy.test_token_faucet_capped", async () => {
    const p = paths("faucet");
    const { manifest } = await run(p);
    const [, , user] = await ethers.getSigners();
    const t = new ethers.Contract(manifest.tokens.fUSD.address, compileDeployContracts().KeelTestFUSD.abi, user);
    expect(await t.decimals()).to.equal(6n);
    expect(await t.name()).to.match(/TEST/);
    await (await t.faucet(10_000n * U)).wait();
    expect(await t.balanceOf(user.address)).to.equal(10_000n * U);
    await expect(t.faucet(10_000n * U + 1n)).to.be.revertedWithCustomError(t, "FaucetCapExceeded");
    await expect(t.mint(user.address, 10_000n * U + 1n)).to.be.revertedWithCustomError(t, "FaucetCapExceeded");
  });

  it("deploy.kat_vector_is_real_mldsa87", async () => {
    const k = katVector();
    expect(sdk.verify(ethers.getBytes(k.katSig), ethers.getBytes(k.katMsg), ethers.getBytes(k.katPk))).to.equal(true);
    expect(sdk.verify(ethers.getBytes(k.katSig), ethers.getBytes(k.katMsgFlipped), ethers.getBytes(k.katPk))).to.equal(false);
    expect(ethers.getBytes(k.katPk).length).to.equal(2592);
    expect(ethers.getBytes(k.katSig).length).to.equal(4627);
  });
});

// =====================================================================================================================
// FULL deployment (milestone M4): scripts/deploy/lib/full.js. Local only; no network.
// =====================================================================================================================
const { deployFull, reportDry } = require("../../../scripts/deploy/lib/full");
const { deployLocalFull } = require("../../../scripts/deploy/lib/local");
const { mergedAccountsAbi } = require("../../../scripts/deploy/lib/actor");
const { verifySealed } = require("../../../scripts/deploy/lib/full");
const { creationBound } = require("../../../scripts/deploy/lib/gas");

const ETH = 10n ** 18n;
const H = 3600;

describe("P17 FULL deployment (scripts/deploy full.js, local only)", function () {
  this.timeout(0);
  let snap;
  beforeEach(async () => { snap = await kit.rpc("evm_snapshot"); });
  afterEach(async () => { await kit.rpc("evm_revert", [snap]); });

  /** one full run on the in-process chain (no governance inputs exist any more) */
  const runFull = (p, extra = {}) => deployLocalFull(hre, { ...p, log: quiet, ...extra });
  const accountsOf = (m) => new ethers.Contract(m.contracts.KeelAccounts, mergedAccountsAbi(artifactLoader(hre)), ethers.provider);
  const roleOf = (manifest) => { const r = {}; for (const [n, a] of Object.entries(manifest.contracts)) r[a.toLowerCase()] = n; for (const [n, t] of Object.entries(manifest.tokens)) r[t.address.toLowerCase()] = n; r[ethers.ZeroAddress] = "ZERO"; return (a) => r[String(a).toLowerCase()] ?? `UNKNOWN(${a})`; };

  /** every wiring getter of the system, as role names (so two deployments at different addresses can be compared) */
  async function wiring(manifest) {
    const c = manifest.contracts, role = roleOf(manifest);
    const get = async (name, addr, fns) => { const k = await ethers.getContractAt(name, addr); const o = {}; for (const f of fns) o[`${name}.${f}`] = role(await k[f]()); return o; };
    const out = {
      ...(await get("KeelLedger", c.KeelLedger, ["accounts", "policy", "pools", "credit", "claimDesk", "boxFactory", "params"])),
      ...(await get("KeelPolicy", c.KeelPolicy, ["accounts", "credit", "guardians"])),
      ...(await get("KeelPools", c.KeelPools, ["accounts", "credit"])),
      ...(await get("KeelCredit", c.KeelCredit, ["accounts"])),
      ...(await get("ClaimDesk", c.ClaimDesk, ["accounts"])),
    };
    const acc = await ethers.getContractAt("KeelAccounts", c.KeelAccounts);
    for (const f of ["LEDGER", "POLICY", "DESK", "PARAMS", "POOLS", "CREDIT", "GUARDIANS"]) out[`KeelAccounts.${f}`] = role(await acc[f]());
    out["KeelAccounts.EXT.hasCode"] = (await ethers.provider.getCode(await acc.EXT())) !== "0x";
    const ledger = await ethers.getContractAt("KeelLedger", c.KeelLedger);
    out.markets = [];
    for (let i = 0; i < Number(await ledger.marketCount()); i++) { const m = await ledger.assetInfo(i); out.markets.push(`${i}:${m.symbol}:${role(m.token)}:${m.decimals}`); }
    const pools = await ethers.getContractAt("KeelPools", c.KeelPools);
    out.pools = [];
    for (let i = 0; i < Number(await pools.poolCount()); i++) out.pools.push(`${i}:asset${(await pools.pool(i)).x}`);
    out["KeelLedger.isSealed"] = await ledger.isSealed();
    return out;
  }

  const stepIds = (j) => Object.keys(j.steps).filter((k) => !k.includes(".abandoned."));

  it("deploy_full.local_from_scratch_wired_once", async () => {
    const p = paths("fullscratch");
    const { journal } = await runFull(p, { seedLiquidity: true });
    expect(Object.values(journal.checks).every((v) => v === true), JSON.stringify(journal.checks)).to.equal(true);
    expect(Object.values(journal.sealChecks).every((v) => v === true), JSON.stringify(journal.sealChecks)).to.equal(true);
    expect(journal.stages).to.deep.equal({ core: true, seedLiquidity: true, sealed: true });
    const m = JSON.parse(readFileSync(p.manifestPath, "utf8"));
    checkAgainstSchema(m);
    const parsed = parseManifest(m);
    expect(parsed.milestone).to.equal("M4");
    // windowTargets: KeelAccounts and ClaimDesk only (W4: only the tx recipient is checked), nothing else of the new modules
    expect(m.windowTargets).to.deep.equal([m.contracts.KeelAccounts.toLowerCase(), m.contracts.ClaimDesk.toLowerCase()]);
    for (const n of ["KeelPools", "KeelCredit", "KeelLedger", "KeelParams"]) expect(m.windowTargets).to.not.include(m.contracts[n].toLowerCase());
    for (const n of ["AdminQuorum", "PriceBrake", "Tripwire"]) expect(m.contracts, `${n} no longer exists`).to.not.have.property(n);
    for (const n of ["KeelAccounts", "KeelLedger", "KeelRender", "KeelPolicy", "KeelParams", "ClaimDesk", "DepositBoxFactory", "WQOR", "KeelPools", "KeelCredit", "KeelLens"]) {
      expect(m.contracts, n).to.have.property(n);
      const code = await ethers.provider.getCode(m.contracts[n]);
      expect(code, n).to.not.equal("0x");
      expect((code.length - 2) / 2, `${n} runtime size`).to.be.at.most(24576);
    }
    expect(Object.keys(m.tokens)).to.deep.equal(["fUSD", "fETH", "fBTC"]);
    expect(Object.values(m.tokens).map((t) => [t.decimals, t.assetId])).to.deep.equal([[6, 0], [18, 1], [8, 2]]);
    expect(m.pools).to.deep.equal([{ id: 0, asset: "fETH", assetId: 1 }, { id: 1, asset: "fBTC", assetId: 2 }]);
    // wiring, as role names
    const w = await wiring(m);
    expect(w).to.deep.include({
      "KeelLedger.accounts": "KeelAccounts", "KeelLedger.policy": "KeelPolicy", "KeelLedger.pools": "KeelPools", "KeelLedger.credit": "KeelCredit",
      "KeelLedger.claimDesk": "ClaimDesk", "KeelLedger.boxFactory": "DepositBoxFactory", "KeelLedger.params": "KeelParams",
      "KeelPolicy.accounts": "KeelAccounts", "KeelPolicy.credit": "KeelCredit", "KeelPolicy.guardians": "ZERO",
      "KeelPools.accounts": "KeelAccounts", "KeelPools.credit": "KeelCredit", "KeelCredit.accounts": "KeelAccounts", "ClaimDesk.accounts": "KeelAccounts",
      "KeelLedger.isSealed": true,
      "KeelAccounts.LEDGER": "KeelLedger", "KeelAccounts.POOLS": "KeelPools", "KeelAccounts.CREDIT": "KeelCredit", "KeelAccounts.GUARDIANS": "ZERO", "KeelAccounts.EXT.hasCode": true,
    });
    expect(w.markets).to.deep.equal(["0:fUSD:fUSD:6", "1:fETH:fETH:18", "2:fBTC:fBTC:8"]);
    expect(w.pools).to.deep.equal(["0:asset1", "1:asset2"]);
    // each wire step and the seal ran exactly once, as one recorded tx
    for (const id of ["wire.ledger", "wire.policy", "wire.pools", "wire.credit", "seal.ledger"]) {
      expect(journal.steps[id].status, id).to.equal("done");
      expect(journal.steps[id].tx, id).to.match(/^0x[0-9a-f]{64}$/);
    }
    expect(Object.keys(journal.steps).filter((k) => k.startsWith("wire.")).length).to.equal(4);
    // constructor args recorded, creation txs created what the manifest says
    expect(m.constructorArgs.KeelCredit).to.deep.equal([m.contracts.KeelLedger, m.contracts.KeelPools, m.contracts.KeelParams, m.contracts.KeelPolicy]);
    expect(m.constructorArgs.KeelAccounts.pools).to.equal(m.contracts.KeelPools);
    for (const [n, a] of Object.entries(m.contracts)) expect((await ethers.provider.getTransactionReceipt(m.txHashes[n])).contractAddress, n).to.equal(a);
    // gas: per step and total add up; the largest tx is KeelAccounts
    const per = Object.values(m.gas.perStep);
    expect(per.reduce((s, r) => s + BigInt(r.gasUsed), 0n).toString()).to.equal(m.gas.total);
    expect(m.gas.transactions).to.equal(per.length);
    expect(BigInt(m.gas.maxSingleTx)).to.equal(BigInt(m.gas.perStep["deploy.KeelAccounts"].gasUsed));
    expect(m).to.not.have.property("admin");
    expect(m.sealed.sealed).to.equal(true);
    expect(m.sealed.tx).to.equal(journal.steps["seal.ledger"].tx);
    // fUSD seed + reserve as in M1
    const ledger = await at("KeelLedger", m.contracts.KeelLedger);
    expect((await ledger.market(0)).reserve).to.equal(RESERVE_SEED_FUSD * U);
    expect((await ledger.supplyOf(0, DEAD)).shares).to.equal(SEED_UNITS);
  });

  it("deploy_full.seal_is_the_last_tx_and_leaves_the_deployer_no_power", async () => {
    // The seal replaced the handover. A run without --seed-liquidity still ends with it: it is the last transaction of
    // the run, it is checked on chain, and afterwards every entry point the deployer had reverts for it.
    const p = paths("seal");
    const { manifest, journal } = await runFull(p);
    expect(journal.stages).to.deep.equal({ core: true, seedLiquidity: false, sealed: true });
    const sent = Object.entries(journal.steps).filter(([, r]) => r.tx);
    const last = sent.reduce((a, b) => (b[1].nonce > a[1].nonce ? b : a));
    expect(last[0], "the seal is the last transaction of the run").to.equal("seal.ledger");
    expect(Object.values(journal.sealChecks).every((v) => v === true), JSON.stringify(journal.sealChecks)).to.equal(true);
    const c = manifest.contracts;
    const [deployer] = await ethers.getSigners();
    const d = deployer.address;
    const ledger = (await at("KeelLedger", c.KeelLedger)).connect(deployer);
    const pools = (await at("KeelPools", c.KeelPools)).connect(deployer);
    const credit = (await at("KeelCredit", c.KeelCredit)).connect(deployer);
    const policy = (await at("KeelPolicy", c.KeelPolicy)).connect(deployer);
    const params = await at("KeelParams", c.KeelParams);
    expect(await ledger.isSealed()).to.equal(true);
    await expect(ledger.seal()).to.be.revertedWithCustomError(ledger, "Sealed");
    await expect(ledger.wire(d, d, d, d, d, d, d)).to.be.revertedWithCustomError(ledger, "AlreadyWired");
    await expect(pools.wire(d, d)).to.be.revertedWithCustomError(pools, "AlreadyWired");
    await expect(credit.wire(d)).to.be.revertedWithCustomError(credit, "AlreadyWired");
    await expect(policy.wire(d, ethers.ZeroAddress, ethers.ZeroAddress)).to.be.revertedWithCustomError(policy, "AlreadyWired");
    // KeelParams: views only (no setter, no pause, no brake, no wiring)
    const mut = []; params.interface.forEachFunction((f) => { if (f.stateMutability !== "view" && f.stateMutability !== "pure") mut.push(f.format()); });
    expect(mut, "KeelParams non-view functions").to.deep.equal([]);
    // the script's own verifier agrees when run again from the outside
    const again = await verifySealed({ L: ledger, ledger: c.KeelLedger, policy: c.KeelPolicy, pools: c.KeelPools, credit: c.KeelCredit, from: d, provider: ethers.provider, abis: [ledger.interface.fragments, pools.interface.fragments], tokenAddr: { fUSD: manifest.tokens.fUSD.address } });
    expect(Object.values(again).every((v) => v === true), JSON.stringify(again)).to.equal(true);
  });

  it("deploy_full.c10_fixed_no_residual_launch_slots", async () => {
    // FORMAL_SAFETY C10: the full deployment lists 3 assets and 2 pools, so one launch slot of each stayed open for the
    // deployer (the pool slot for ever). After the seal both refuse, before any deposit, for the deployer too.
    const p = paths("residual");
    const { manifest } = await runFull(p);
    const ledger = await at("KeelLedger", manifest.contracts.KeelLedger);
    const pools = await at("KeelPools", manifest.contracts.KeelPools);
    expect(Number(await ledger.marketCount())).to.equal(3);
    expect(await ledger.live()).to.equal(false); // no deposit yet: the old "until the first deposit" rule would still allow it
    expect(Number(await pools.poolCount())).to.equal(2);
    const [deployer, stranger] = await ethers.getSigners();
    const tok = await (await new ethers.ContractFactory(compileDeployContracts().KeelTestFUSD.abi, compileDeployContracts().KeelTestFUSD.bytecode, deployer).deploy()).waitForDeployment();
    await (await tok.mint(manifest.contracts.KeelLedger, SEED_UNITS)).wait();
    for (const who of [deployer, stranger]) {
      await expect(ledger.connect(who).listMarket.staticCall(await tok.getAddress(), "fX"), "listMarket").to.be.revertedWithCustomError(ledger, "Sealed");
      await expect(pools.connect(who).listPool.staticCall(3), "listPool").to.be.revertedWithCustomError(pools, "Sealed");
    }
  });

  it("deploy_full.interrupted_and_resumed_gives_identical_wiring", async () => {
    // reference: one uninterrupted run
    const a = await runFull(paths("ref"), { seedLiquidity: true });
    const wa = await wiring(a.manifest);
    // interrupted run: fails before six different steps (a module deploy, the ClaimDesk/KeelAccounts pair, a wire, a
    // listing, the seed stage, the seal) and is resumed each time
    const p = paths("intr");
    const cuts = ["deploy.KeelCredit", "deploy.KeelAccounts", "wire.pools", "list.fBTC", "seed.add.fBTC", "seal.ledger"];
    let last = null;
    const seen = {};
    for (let i = 0; i <= cuts.length; i++) {
      let err = null;
      try { last = await runFull(p, { seedLiquidity: true, fresh: i === 0, failAt: cuts[i] }); } catch (e) { err = e; }
      if (i < cuts.length) {
        expect(err?.code, `cut ${cuts[i]}: ${err}`).to.equal("InjectedFailure");
        const j = JSON.parse(readFileSync(p.journalPath, "utf8"));
        expect(j.steps[cuts[i]], `${cuts[i]} must not have started`).to.equal(undefined);
        expect(j.stages.sealed, "not sealed before the cut").to.not.equal(true);
        for (const [id, r] of Object.entries(j.steps)) { if (r.tx && seen[id]) expect(r.tx, `${id} redone`).to.equal(seen[id]); if (r.tx) seen[id] = r.tx; }
      } else expect(err, String(err)).to.equal(null);
    }
    const b = last;
    expect(stepIds(b.journal).sort()).to.deep.equal(stepIds(a.journal).sort());
    expect(await wiring(b.manifest)).to.deep.equal(wa);
    // no step was sent twice: the same number of journalled txs, each hash the one first recorded
    const sent = (j) => Object.values(j.steps).filter((r) => r.tx).length;
    expect(sent(b.journal)).to.equal(sent(a.journal));
    for (const [id, r] of Object.entries(b.journal.steps)) if (r.tx && seen[id]) expect(seen[id], id).to.equal(r.tx);
    for (const id of ["deploy.KeelAccounts", "deploy.KeelPools", "seed.add.fETH"]) expect(Number(b.journal.steps[id].gasUsed) / Number(a.journal.steps[id].gasUsed), id).to.be.within(0.99, 1.01); // same work (address bytes move calldata gas by a few units)
    expect(b.journal.stages).to.deep.equal(a.journal.stages);
    expect(b.manifest.contracts.KeelPools).to.not.equal(a.manifest.contracts.KeelPools); // two deployments, one chain
  });

  it("deploy_full.rerun_after_complete_sends_nothing", async () => {
    const p = paths("rerun2");
    const first = await runFull(p, { seedLiquidity: true });
    const [deployer] = await ethers.getSigners();
    const n0 = await nonceOf(deployer.address);
    const again = await runFull(p, { seedLiquidity: true, fresh: false });
    expect(again.manifest.contracts).to.deep.equal(first.manifest.contracts);
    expect(again.journal.totals.txs).to.equal(first.journal.totals.txs);
    expect(await nonceOf(deployer.address)).to.equal(n0); // the seal is found done on chain, not sent again
    expect(deployer.address).to.equal(again.manifest.deployer);
  });

  it("deploy_full.stages_run_separately", async () => {
    // core (sealed at its end); then --seed-liquidity alone, AFTER the seal: first liquidity needs no special power
    const p = paths("stages");
    const r1 = await runFull(p);
    expect(r1.manifest.stages).to.deep.equal({ core: true, seedLiquidity: false, sealed: true });
    const r2 = await runFull(p, { seedLiquidity: true, fresh: false });
    expect(r2.manifest.stages).to.deep.equal({ core: true, seedLiquidity: true, sealed: true });
    const pools = await at("KeelPools", r2.manifest.contracts.KeelPools);
    const [deployer] = await ethers.getSigners();
    expect(await pools.lpOf(0, deployer.address)).to.be.greaterThan(0n);
    expect(await pools.lpOf(1, deployer.address)).to.be.greaterThan(0n);
  });

  it("deploy_full.refuses_wrong_chain_and_needs_no_governance_inputs", async () => {
    const [deployer] = await ethers.getSigners();
    const tok = compileDeployContracts();
    const base = { network: "local", provider: ethers.provider, signer: deployer, artifact: artifactLoader(hre), tokenArtifacts: { fUSD: tok.KeelTestFUSD, asset: tok.KeelTestAsset }, kat: katVector(), manifestNetwork: "local", log: quiet, ...paths("noinput") };
    const n0 = await nonceOf(deployer.address);
    let e2; try { await deployFull({ ...base, network: "diana" }); } catch (e) { e2 = e; }
    expect(e2?.code).to.equal("WrongChain");
    const mainnet = new Proxy(ethers.provider, { get: (t, k) => (k === "getNetwork" ? async () => ({ chainId: 9801n }) : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
    let e3; try { await deployFull({ ...base, provider: mainnet }); } catch (e) { e3 = e; }
    expect(e3?.code).to.equal("WrongChain");
    expect(e3.message).to.match(/MAINNET/);
    expect(await nonceOf(deployer.address)).to.equal(n0);
    // the governance input parser is gone with the roles it parsed
    expect(() => require("../../../scripts/deploy/lib/inputs")).to.throw(/Cannot find module/);
  });

  it("deploy_full.gas_rules_tight_limits_and_computed_limits_above_the_estimate_cap", async () => {
    const p = paths("gas");
    // with the Diana RPC's 5,000,000 estimate cap in force, the steps that may need more are NOT estimated
    const { journal } = await runFull(p, { estimateCap: 5_000_000, seedLiquidity: true });
    const computed = Object.entries(journal.steps).filter(([, r]) => r.gasNote);
    expect(computed.map(([id]) => id).sort()).to.deep.equal(["deploy.KeelAccounts", "deploy.KeelCredit", "deploy.KeelPools"]);
    for (const [id, r] of computed) {
      expect(r.estimate, id).to.equal(null);
      const used = BigInt(r.gasUsed), limit = BigInt(r.gasLimit), bound = BigInt(r.bound);
      expect(used, `${id} fits its computed limit`).to.be.at.most(limit);
      expect(bound, `${id} bound is an upper bound of the use`).to.be.at.least(used);
      expect(Number(limit) / Number(used), `${id} computed limit is tight`).to.be.below(1.2);
    }
    // everything else: limit = estimate x 1.10 (x 1.05 on the strong-key paths); never an unbounded constant
    for (const [id, r] of Object.entries(journal.steps)) {
      if (!r.gasUsed || r.gasNote) continue;
      const used = BigInt(r.gasUsed), limit = BigInt(r.gasLimit);
      expect(used, id).to.be.at.most(limit);
      if (r.estimate !== null && r.estimate !== undefined) expect(limit, `${id} limit = estimate x 1.10 (1.05 on strong-key paths)`).to.be.at.most((BigInt(r.estimate) * 110n) / 100n + 1n);
    }
    // billing = max(gasUsed, gasLimit / 2): no step's limit is more than twice its use
    for (const r of Object.values(journal.steps)) if (r.gasUsed) expect(BigInt(r.gasLimit) / 2n).to.be.at.most(BigInt(r.gasUsed));
    expect(creationBound({ deployedBytecode: "0x" + "00".repeat(100) }, "0x" + "00".repeat(10), { execAllowance: 0n })).to.equal(21_000n + 32_000n + 40n + 20_000n);
  });

  it("deploy_full.dry_run_lists_every_step_and_the_total", async () => {
    const [deployer] = await ethers.getSigners();
    const p = paths("dry");
    const fallbackGas = {};
    for (const [k, s] of Object.entries(JSON.parse(readFileSync(join(__dirname, "../../../deployments/local.journal.json"), "utf8")).steps)) if (s.gasUsed) fallbackGas[k] = BigInt(s.gasUsed);
    const n0 = await nonceOf(deployer.address);
    const r = await runFull(p, { dryRun: true, fallbackGas });
    const n1 = (await nonceOf(deployer.address)) - n0; // other suites use the same signer: count only this run
    expect(r.dryRun).to.equal(true);
    const ids = r.lines.filter((l) => l.gasLimit !== undefined).map((l) => l.id);
    for (const id of ["deploy.fUSD", "deploy.fETH", "deploy.fBTC", "deploy.KeelParams", "deploy.KeelLedger", "deploy.KeelRender", "deploy.KeelPolicy", "deploy.WQOR", "deploy.DepositBoxFactory", "deploy.KeelPools", "deploy.KeelCredit", "deploy.ClaimDesk", "deploy.KeelAccounts", "deploy.KeelLens", "wire.ledger", "wire.policy", "wire.pools", "wire.credit", "list.fUSD", "list.fETH", "list.fBTC", "list.pool.fETH", "list.pool.fBTC", "reserve.sweep", "seed.open", "seed.add.fETH", "seed.add.fBTC", "seed.poke.fETH", "seed.poke.fBTC", "seal.ledger"]) expect(ids, id).to.include(id);
    for (const id of ["deploy.AdminQuorum", "deploy.PriceBrake", "init.members", "init.reporters", "handover.params.wire"]) expect(ids, id).to.not.include(id);
    expect(ids[ids.length - 1], "the dry run lists the seal as the last step").to.equal("seal.ledger");
    expect(r.missing).to.deep.equal([]);
    expect(r.maxSingleTxGas).to.equal(r.lines.find((l) => l.id === "deploy.KeelAccounts").gas);
    expect(r.gasSum).to.equal(r.lines.filter((l) => l.gas).reduce((s, l) => s + l.gas, 0n));
    // the report: total QOR at a price, the largest tx
    const out = [];
    const rep = reportDry(r, { gasPriceWei: 100n * 10n ** 9n, maxFeePerGasWei: 200n * 10n ** 9n, log: (s) => out.push(s) });
    expect(rep.feeWei).to.equal(rep.billedGas * 100n * 10n ** 9n);
    expect(out.join("\n")).to.match(/QOR NEEDED/).and.match(/LARGEST SINGLE TX\s+\d+ gas \(deploy\.KeelAccounts\)/);
    // nothing recorded; no tx of the script itself (the harness registered mock keys: reporters, KAT, deployer key)
    expect(existsSync(p.journalPath)).to.equal(false);
    expect(existsSync(p.manifestPath)).to.equal(false);
    expect(n1).to.be.at.most(12);
  });

  // ------------------------------------------------------------------------------------------------ smoke flow
  /** Keepers: poke both pools and the ceiling ratchet; `seconds` of hourly rounds (local time travel). */
  async function warm(manifest, seconds) {
    const [, , , keeper] = await ethers.getSigners();
    const pools = (await at("KeelPools", manifest.contracts.KeelPools)).connect(keeper);
    const credit = (await at("KeelCredit", manifest.contracts.KeelCredit)).connect(keeper);
    for (let t = 0; t < seconds; t += H) {
      await kit.increaseTime(Math.min(H, seconds - t));
      await (await pools.poke(0)).wait(); await (await pools.poke(1)).wait();
      await (await credit.pokeCeiling(1)).wait(); await (await credit.pokeCeiling(2)).wait();
    }
  }
  const fundBox = async (manifest, who, sym, amount) => {
    const [, , , keeper] = await ethers.getSigners();
    const ledger = await at("KeelLedger", manifest.contracts.KeelLedger);
    const factory = await at("DepositBoxFactory", manifest.contracts.DepositBoxFactory);
    const abi = sym === "fUSD" ? compileDeployContracts().KeelTestFUSD.abi : compileDeployContracts().KeelTestAsset.abi;
    const t = new ethers.Contract(manifest.tokens[sym].address, abi, keeper);
    await (await t.mint(await factory.boxOf(who), amount)).wait();
    await (await ledger.connect(keeper).flush(who, manifest.tokens[sym].assetId)).wait();
  };
  /**
   * THE BORROW STEP (isolated so it is easy to adapt when per-account borrow limits arrive): the account marks fETH as
   * collateral and borrows `amountU` fUSD, both with the strong key (Approver-signed). Anything a borrow limit needs
   * first (a raise through the held queue) goes in here.
   */
  async function borrowStep(sys, acct, amountU) {
    const send = async (fn, args) => (await acct.wallet.sendTransaction({ to: sys.accounts.target, data: await kit.signAction(acct.wallet, sys.accounts, fn, args) })).wait();
    await send("setCollateral", [[1, false], true]);
    // borrowing is off by default: raise the account's borrow limit with the strong key, wait out the 48 h hold
    // (keepers keep poking), then anyone executes the held raise
    const cur = await sys.policy.limitsOf(acct.address);
    const want = { eNewPerDayUsd: cur.eNewPerDayUsd, ePayeePerDayUsd: cur.ePayeePerDayUsd, eSwapPerDayUsd: cur.eSwapPerDayUsd, eBorrowMaxUsd: amountU * 2n, dailyTotalUsd: cur.dailyTotalUsd };
    const rc = await send("setLimits", [want]);
    const ev = rc.logs.map((l) => { try { return sys.policy.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Held");
    await warm(sys.manifest, 48 * H + 120);
    await (await sys.accounts.connect(acct.wallet).execute(ev.args.heldId, ev.args.content)).wait();
    expect((await sys.policy.limitsOf(acct.address)).eBorrowMaxUsd).to.equal(amountU * 2n);
    const cap = (await sys.credit.borrowCapacity(acct.address)).eqUsd;
    expect(cap, "borrow capacity of the fETH collateral").to.be.greaterThan(amountU);
    return send("borrow", [0, amountU]);
  }
  /** Repay with the wallet key (no signature: msg.sender repays its own debt). */
  async function repayStep(sys, acct, asset, amount) { return (await sys.accounts.connect(acct.wallet).repay(asset, amount)).wait(); }

  it("deploy_full.smoke_flow_on_the_deployed_addresses", async () => {
    const p = paths("smoke");
    const { manifest } = await runFull(p, { seedLiquidity: true });
    const c = manifest.contracts;
    const accounts = accountsOf(manifest);
    const sys = {
      accounts, ledger: await at("KeelLedger", c.KeelLedger), policy: await at("KeelPolicy", c.KeelPolicy), pools: await at("KeelPools", c.KeelPools), credit: await at("KeelCredit", c.KeelCredit),
      kitSystem: { contracts: { KeelAccounts: accounts } }, manifest,
    };
    // 1. open + session, deposit through the box (flush by anyone)
    const alice = await kit.freshAccount(sys.kitSystem, { label: "full/alice", sessionBlocks: 17_000 });
    const bob = await kit.freshAccount(sys.kitSystem, { label: "full/bob", sessionBlocks: 17_000 });
    expect(await accounts.isOpen(alice.address)).to.equal(true);
    await fundBox(manifest, alice.address, "fUSD", 5_000n * U);
    await fundBox(manifest, alice.address, "fETH", 2n * ETH);
    expect((await sys.ledger.supplyOf(0, alice.address)).amount).to.equal(5_000n * U);
    // 2. send within limits (wallet key)
    await (await accounts.connect(alice.wallet).send(bob.address, 0, 40n * U, 1, ethers.ZeroHash, EMPTY)).wait();
    expect((await sys.ledger.supplyOf(0, bob.address)).amount).to.equal(40n * U);
    // 3. before the 30-minute warm-up a swap is refused (PriceProtection); after it, it works
    await expect(accounts.connect(alice.wallet).swap(0, true, 100n * U, 0n, EMPTY)).to.be.revertedWithCustomError(sys.pools, "PriceProtection");
    await warm(manifest, 1800 + 60);
    const x0 = (await sys.ledger.supplyOf(1, alice.address)).amount;
    await (await accounts.connect(alice.wallet).swap(0, true, 100n * U, 0n, EMPTY, { gasLimit: 3_000_000 })).wait();
    expect((await sys.ledger.supplyOf(1, alice.address)).amount).to.be.greaterThan(x0);
    // 4. a day of keeper pokes (the borrow ceilings), then an Approver-signed borrow, and a repay
    await warm(manifest, 26 * H);
    expect((await sys.ledger.debtOf(0, alice.address)).amount).to.equal(0n);
    await borrowStep(sys, alice, 1_000n * U);
    expect((await sys.ledger.debtOf(0, alice.address)).amount).to.be.at.least(1_000n * U);
    await repayStep(sys, alice, 0, 1_000n * U);
    expect((await sys.ledger.debtOf(0, alice.address)).amount).to.be.below(2n * U);
  });

  it("deploy_full.first_mint_needs_the_strong_key (ADV)", async () => {
    // With only the core deployed, an everyday (wallet key, empty signature) first mint is refused: first liquidity
    // must be the strong-key add the --seed-liquidity stage sends.
    const p = paths("strong");
    const { manifest } = await runFull(p);
    const accounts = accountsOf(manifest);
    const eve = await kit.freshAccount({ contracts: { KeelAccounts: accounts } }, { label: "full/eve", sessionBlocks: 17_000 });
    await fundBox(manifest, eve.address, "fUSD", 9_000n * U);
    await fundBox(manifest, eve.address, "fETH", 3n * ETH);
    const pools = await at("KeelPools", manifest.contracts.KeelPools);
    await expect(accounts.connect(eve.wallet).addLiquidity(0, ETH, 3_000n * U, 0n, EMPTY)).to.be.revertedWithCustomError(accounts, "PhoneKeyRequired");
    expect((await pools.pool(0)).lpTotal).to.equal(0n);
  });

  it("deploy_full.seed_stage_is_resumable_and_orders_poke_after_first_mint", async () => {
    const p = paths("seedres");
    let err; try { await runFull(p, { seedLiquidity: true, failAt: "seed.add.fBTC" }); } catch (e) { err = e; }
    expect(err?.code).to.equal("InjectedFailure");
    const j1 = JSON.parse(readFileSync(p.journalPath, "utf8"));
    expect(j1.steps["seed.add.fETH"].status).to.equal("done");
    expect(j1.steps["seed.poke.fETH"].status).to.equal("done");
    expect(j1.steps["seed.add.fBTC"]).to.equal(undefined);
    expect(j1.stages.seedLiquidity).to.equal(false);
    const { journal, manifest } = await runFull(p, { seedLiquidity: true, fresh: false });
    expect(journal.steps["seed.add.fETH"].tx).to.equal(j1.steps["seed.add.fETH"].tx); // not redone
    expect(journal.steps["seed.open"].tx).to.equal(j1.steps["seed.open"].tx);
    for (const sym of ["fETH", "fBTC"]) expect(journal.steps[`seed.poke.${sym}`].block, sym).to.be.greaterThan(journal.steps[`seed.add.${sym}`].block);
    expect(journal.stages.seedLiquidity).to.equal(true);
    // the first mint was strong-key signed: the tx carries a 4,627-byte ML-DSA-87 signature
    const tx = await ethers.provider.getTransaction(journal.steps["seed.add.fETH"].tx);
    expect(tx.data.length).to.be.greaterThan(2 * 4627);
    const [deployer] = await ethers.getSigners();
    const pools = await at("KeelPools", manifest.contracts.KeelPools);
    expect(await pools.lpOf(0, deployer.address)).to.be.greaterThan(0n);
    expect((await pools.oracleExt(0)).bornAt).to.be.greaterThan(0n); // the warm-up clock: born + 30 minutes
  });
});
