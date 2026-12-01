#!/usr/bin/env node
"use strict";
// Export the ABIs of Keel's contracts and interfaces from the Hardhat artifacts to sdk/keel/abi/<Name>.json
// (consumed by sdk/keel/abi.js, ARCHITECTURE 2.3). Usage:
//   node scripts/export-abi.js [--out <dir>] [--check]
// --out    output directory (default sdk/keel/abi)
// --check  write nothing; exit 1 if any file would change (CI: ABIs in the repo match the contracts)
// Run `npm run compile` first. Only sources under contracts/app/ are exported (never contracts/test, base or baseline).
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const outDir = path.resolve(root, val("--out", path.join("sdk", "keel", "abi")));
const check = flag("--check");

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.name.endsWith(".json") && !e.name.endsWith(".dbg.json") ? [p] : [];
  });
}

const artDir = path.join(root, "artifacts", "contracts", "app");
if (!fs.existsSync(artDir)) {
  console.error("export-abi: no artifacts under artifacts/contracts/app; run `npm run compile` first");
  process.exit(1);
}

const out = new Map(); // name -> json text
for (const f of walk(artDir)) {
  const a = JSON.parse(fs.readFileSync(f, "utf8"));
  if (!a.abi || a.abi.length === 0) continue; // type-only files and empty libraries
  if (out.has(a.contractName)) {
    console.error(`export-abi: two artifacts named ${a.contractName} under contracts/app`);
    process.exit(1);
  }
  out.set(a.contractName, JSON.stringify({ contractName: a.contractName, sourceName: a.sourceName, abi: a.abi }, null, 2) + "\n");
}

let changed = 0;
if (!check) fs.mkdirSync(outDir, { recursive: true });
for (const [name, text] of [...out].sort(([a], [b]) => a.localeCompare(b))) {
  const file = path.join(outDir, name + ".json");
  const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === text;
  if (!same) changed++;
  if (!check && !same) fs.writeFileSync(file, text);
}
console.log(`export-abi: ${out.size} ABIs, ${changed} ${check ? "out of date" : "written"} (${path.relative(root, outDir) || "."})`);
if (check && changed > 0) process.exit(1);
