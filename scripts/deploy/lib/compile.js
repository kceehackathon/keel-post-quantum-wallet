"use strict";
// Compile scripts/deploy/contracts/*.sol (the deployment's own test token) with solc-js 0.8.28 from node_modules and
// the Hardhat settings (cancun, optimizer 200). Nothing is written under artifacts/ or cache/. Memoised per process.
const { readFileSync, readdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");

const REPO = join(__dirname, "..", "..", "..");
const DIR = join(REPO, "scripts", "deploy", "contracts");
let memo = null;

/** @returns {Record<string, {abi: any[], bytecode: string, deployedBytecode: string}>} */
function compileDeployContracts() {
  if (memo) return memo;
  const solc = require("solc");
  const sources = {};
  for (const f of readdirSync(DIR)) if (f.endsWith(".sol")) sources[`scripts/deploy/contracts/${f}`] = { content: readFileSync(join(DIR, f), "utf8") };
  const input = {
    language: "Solidity",
    sources,
    settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } },
  };
  const findImports = (p) => {
    for (const base of [REPO, join(REPO, "node_modules")]) { const f = join(base, p); if (existsSync(f)) return { contents: readFileSync(f, "utf8") }; }
    return { error: `not found: ${p}` };
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errs = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errs.length) throw new Error(errs.map((e) => e.formattedMessage).join("\n"));
  const res = {};
  for (const file of Object.keys(out.contracts ?? {})) {
    if (!file.startsWith("scripts/deploy/contracts/")) continue;
    for (const [name, c] of Object.entries(out.contracts[file])) res[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, deployedBytecode: "0x" + c.evm.deployedBytecode.object };
  }
  memo = res;
  return res;
}

module.exports = { compileDeployContracts };
