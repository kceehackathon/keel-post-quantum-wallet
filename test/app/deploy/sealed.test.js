"use strict";
// After the seal no address has special powers (FORMAL_SAFETY C6, C10). On the system the real deployment script
// deploys and seals (scripts/deploy/lib/full.js, local chain), EVERY non-view function of EVERY deployed Keel contract
// (enumerated from the ABIs, not from a hand-written list) is called by the deployer and by a stranger with the same
// argument shapes. The deployer holds no Keel account here, so it has no per-account owner rights either. Claim: no
// call succeeds for the deployer that fails for the stranger. Parameters cannot be changed; a mistake in them cannot
// be corrected either.
const { expect } = require("chai");
const { mkdtempSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");
const { deployLocalFull, artifactLoader } = require("../../../scripts/deploy/lib/local");
const { mergedAccountsAbi } = require("../../../scripts/deploy/lib/actor");

const Z = ethers.ZeroAddress;

/** An argument of type `pt`: variant 0 = zeros, 1 = small non-zero values with `self` for every address, 2 = id 3 and `self` a real token. */
function arg(pt, variant, self) {
  if (pt.baseType === "array") return pt.arrayLength > 0 ? Array.from({ length: pt.arrayLength }, () => arg(pt.arrayChildren, variant, self)) : variant ? [arg(pt.arrayChildren, variant, self)] : [];
  if (pt.baseType === "tuple") return pt.components.map((c) => arg(c, variant, self));
  if (pt.type === "address") return variant ? self : Z;
  if (pt.type === "bool") return variant >= 1;
  if (/^u?int/.test(pt.type)) return variant === 2 ? 3n : variant ? 1n : 0n;
  if (pt.type === "bytes") return variant ? "0x01" : "0x";
  if (/^bytes\d+$/.test(pt.type)) return "0x" + (variant ? "01" : "00").repeat(Number(pt.type.slice(5)));
  if (pt.type === "string") return variant === 2 ? "WQOR" : variant ? "fX" : "";
  throw new Error(`no default for ${pt.type}`);
}

async function outcome(from, to, data) {
  try { await ethers.provider.call({ from, to, data }); return "ok"; } catch (e) {
    const d = e?.data ?? e?.info?.error?.data;
    return `revert ${typeof d === "string" ? d.slice(0, 10) : "?"}`;
  }
}

/** Every non-view function of every target, called by `a` and by `b` with the same argument shapes. */
async function scan(targets, a, b, real) {
  const privileged = [], both = [], neither = [];
  let fns = 0;
  for (const [name, addr, abi] of targets) {
    const iface = new ethers.Interface(abi);
    const seen = new Set();
    for (const f of iface.fragments.filter((x) => x.type === "function")) {
      if (f.stateMutability === "view" || f.stateMutability === "pure" || seen.has(f.selector)) continue;
      seen.add(f.selector);
      fns++;
      for (const variant of [0, 1, 2]) {
        // variant 2: ids 3 (the launch slots the full deployment leaves unused) and a real, seeded token address
        const self = (w) => (variant === 2 ? real : w);
        const od = await outcome(a, addr, iface.encodeFunctionData(f, f.inputs.map((p) => arg(p, variant, self(a)))));
        const os = await outcome(b, addr, iface.encodeFunctionData(f, f.inputs.map((p) => arg(p, variant, self(b)))));
        const k = `${name}.${f.format()} [v${variant}]`;
        if (od === "ok" && os !== "ok") privileged.push(`${k}: deployer ok, stranger ${os}`);
        else if (od === "ok") both.push(k);
        else neither.push(k);
      }
    }
  }
  return { privileged, both, neither, fns };
}

describe("deploy: after the seal no address has special powers (C6, C10)", function () {
  this.timeout(0);
  let snap;
  before(async () => { snap = await kit.rpc("evm_snapshot"); });
  after(async () => { await kit.rpc("evm_revert", [snap]); });

  it("sealed.every_function_of_every_contract_deployer_equals_stranger", async () => {
    const d = mkdtempSync(join(tmpdir(), "keel-sealed-"));
    const { manifest, journal } = await deployLocalFull(hre, { manifestPath: join(d, "m.json"), journalPath: join(d, "j.json"), log: () => {} });
    expect(journal.stages.sealed).to.equal(true);
    const c = manifest.contracts;
    const [deployer, , , , , , helper, stranger] = await ethers.getSigners();
    expect(deployer.address).to.equal(manifest.deployer);
    const accounts = await ethers.getContractAt("KeelAccounts", c.KeelAccounts);
    expect(await accounts.isOpen(deployer.address), "the deployer holds no Keel account in this run").to.equal(false);
    // a real token seeded at the ledger, so a listing attempt in variant 2 fails only for authority, not for want of a seed
    const wqor = await ethers.getContractAt("WQOR", c.WQOR, helper);
    await (await wqor.deposit({ value: 10_000n })).wait();
    await (await wqor.transfer(c.KeelLedger, 10_000n)).wait();
    const art = (n) => hre.artifacts.readArtifactSync(n).abi;
    const ext = await accounts.EXT();
    const targets = [
      ["KeelAccounts", c.KeelAccounts, mergedAccountsAbi(artifactLoader(hre))], ["KeelAccountsExt", ext, art("KeelAccountsExt")],
      ["KeelLedger", c.KeelLedger, art("KeelLedger")], ["KeelPolicy", c.KeelPolicy, art("KeelPolicy")], ["KeelPools", c.KeelPools, art("KeelPools")],
      ["KeelCredit", c.KeelCredit, art("KeelCredit")], ["KeelParams", c.KeelParams, art("KeelParams")], ["ClaimDesk", c.ClaimDesk, art("ClaimDesk")],
      ["DepositBoxFactory", c.DepositBoxFactory, art("DepositBoxFactory")], ["WQOR", c.WQOR, art("WQOR")], ["KeelRender", c.KeelRender, art("KeelRender")],
      ["KeelLens", c.KeelLens, art("KeelLens")],
    ];
    // every Keel contract in the manifest is covered (tokens are test tokens, not Keel contracts)
    for (const n of Object.keys(c)) expect(targets.map((t) => t[0]), `${n} covered`).to.include(n);
    const { privileged, both, neither, fns } = await scan(targets, deployer.address, stranger.address, c.WQOR);
    console.log(`      ${fns} non-view functions in ${targets.length} contracts, 3 argument variants each: ${privileged.length} privileged, ${both.length} open to both, ${neither.length} refused to both`);
    expect(privileged, "functions the deployer can call and a stranger cannot").to.deep.equal([]);
    // KeelParams has no non-view function at all; none of the deleted admin entry points exists anywhere
    expect(new ethers.Interface(art("KeelParams")).fragments.filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")).to.deep.equal([]);
    for (const [name, , abi] of targets) {
      const iface = new ethers.Interface(abi);
      for (const fn of ["setMarketParams", "setPoolParams", "setDefaultLimits", "listAsset", "setPause", "setBrake", "initMembers", "initReporters", "setReporters", "replaceMember", "postReport", "latchTripwire", "setPools", "transferOwnership", "upgradeTo"]) {
        expect(iface.getFunction(fn), `${name}.${fn}`).to.equal(null);
      }
    }
  });

  it("sealed.the_scan_finds_power_where_it_exists (an unsealed kit system: the deployer can still list pools)", async () => {
    // the same scan on a system that was NOT sealed (the test kit lists markets and no pools, and does not seal) must
    // report the deployer's listing power: otherwise the scan above would prove nothing
    const sys = await kit.deploySystem();
    const c = sys.contracts;
    expect(await c.KeelLedger.isSealed()).to.equal(false);
    const [deployer, , , , , , , stranger] = await ethers.getSigners();
    const art = (n) => hre.artifacts.readArtifactSync(n).abi;
    const { privileged } = await scan([["KeelPools", c.KeelPools.target, art("KeelPools")], ["KeelLedger", c.KeelLedger.target, art("KeelLedger")]], deployer.address, stranger.address, c.WQOR.target);
    console.log(`      unsealed kit system: ${privileged.length} privileged calls found: ${privileged.join("; ")}`);
    expect(privileged.some((x) => x.startsWith("KeelPools.listPool")), "listPool found as a deployer power").to.equal(true);
  });
});
