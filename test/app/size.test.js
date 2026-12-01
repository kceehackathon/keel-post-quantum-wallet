"use strict";
// EIP-170 (24,576 bytes of deployed code) for every contract under contracts/app, with the margin printed.
// allowUnlimitedContractSize is never enabled (ARCHITECTURE section 11).
const { expect } = require("chai");
const hre = require("hardhat");

const LIMIT = 24576;

describe("size", () => {
  it("size.all_app_contracts_under_eip170", async () => {
    expect(hre.config.networks.hardhat.allowUnlimitedContractSize, "allowUnlimitedContractSize must stay off").to.not.equal(true);
    const names = (await hre.artifacts.getAllFullyQualifiedNames()).filter((n) => n.startsWith("contracts/app/")).sort();
    const rows = [];
    for (const fq of names) {
      const art = await hre.artifacts.readArtifact(fq);
      const size = Math.max(0, (art.deployedBytecode.length - 2) / 2);
      if (size > 0) rows.push({ name: art.contractName, size, margin: LIMIT - size });
    }
    for (const r of rows) console.log(`      ${r.name.padEnd(28)} ${String(r.size).padStart(6)} B   margin ${String(r.margin).padStart(6)} B`);
    if (rows.length === 0) console.log("      (no deployable contracts under contracts/app yet; interfaces only)");
    for (const r of rows) expect(r.size, `${r.name} is ${-r.margin} bytes over EIP-170`).to.be.at.most(LIMIT);
  });
});
