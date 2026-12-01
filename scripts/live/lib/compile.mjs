// Compile scripts/live/contracts/*.sol with solc-js 0.8.28 from node_modules (same settings as hardhat.config.js),
// outside the Hardhat build: writes nothing under artifacts/ or cache/. Returns { Name: { abi, bytecode, deployedBytecode } }.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function compileLive() {
  const solc = require("solc");
  const dir = join(REPO, "scripts", "live", "contracts");
  const sources = {};
  for (const f of readdirSync(dir)) if (f.endsWith(".sol")) sources[`scripts/live/contracts/${f}`] = { content: readFileSync(join(dir, f), "utf8") };
  const input = {
    language: "Solidity", sources,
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
  for (const file of Object.keys(out.contracts ?? {})) for (const [name, c] of Object.entries(out.contracts[file]))
    res[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, deployedBytecode: "0x" + c.evm.deployedBytecode.object };
  return res;
}

/** Load a Hardhat artifact by contract name (read-only). */
export function hardhatArtifact(name) {
  const root = join(REPO, "artifacts", "contracts");
  const find = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isDirectory()) { const r = find(p); if (r) return r; } else if (f.name === `${name}.json`) return p; } return null; };
  const p = find(root);
  if (!p) throw new Error(`artifact ${name} not found`);
  return JSON.parse(readFileSync(p, "utf8"));
}
