"use strict";
// Flatten EVERY contract under contracts/app (and what they import: contracts/base, OpenZeppelin) into one file for the
// audit: docs/audit/Keel-full-flattened.sol, with exactly one SPDX line and one pragma, then compile it standalone to
// prove it is self-contained.
//
//   npm run flatten                       flatten, write, compile (solc-js 0.8.28 from node_modules, the Hardhat settings)
//   node scripts/flatten.js --no-check    flatten and write only
//   node scripts/flatten.js --out <file>  another output path
//
// This is our own flattener, not `hardhat flatten`: Hardhat drops import aliases (`import {KeelConstants as K}`), after
// which the flattened file no longer compiles. Here every file's imports are removed, its aliases are rewritten to the
// real names (K -> KeelConstants, FPM -> FixedPointMath, R -> RiskLib), and files are emitted dependencies first, each
// once, under a `// File <path>` marker. All SPDX and pragma lines are dropped; one of each is put on top (every Keel and
// OpenZeppelin file in the set is MIT; solc is pinned to 0.8.28).
const { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs");
const { join, dirname, relative } = require("node:path");

const REPO = join(__dirname, "..");
const SRC = join(REPO, "contracts", "app");

function solFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? solFiles(join(dir, e.name)) : e.name.endsWith(".sol") ? [join(dir, e.name)] : [])).sort();
}

const IMPORT = /import\s*(?:\{([^}]*)\}\s*from\s*)?"([^"]+)"\s*;/g;

/** Resolve an import path from `fromFile`: relative to it, or under node_modules, or from the repo root. */
function resolveImport(fromFile, spec) {
  const cands = spec.startsWith(".") ? [join(dirname(fromFile), spec)] : [join(REPO, "node_modules", spec), join(REPO, spec)];
  if (!spec.startsWith(".")) { try { cands.push(require.resolve(spec, { paths: [REPO] })); } catch (_) { /* not a package path */ } }
  for (const c of cands) if (existsSync(c)) return c;
  throw new Error(`cannot resolve import "${spec}" from ${relative(REPO, fromFile)}`);
}

/**
 * Flatten `entries` (absolute paths): dependencies first, each file once, imports removed, aliases rewritten.
 * Pure apart from reading files. Exported for tests.
 */
function flatten(entries) {
  const done = new Set(), parts = [];
  const visit = (file) => {
    if (done.has(file)) return;
    done.add(file);
    let src = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const aliases = [], deps = [];
    src = src.replace(IMPORT, (all, clause, spec) => {
      deps.push(resolveImport(file, spec));
      for (const m of (clause ?? "").split(",")) { const x = /^\s*(\w+)\s+as\s+(\w+)\s*$/.exec(m); if (x) aliases.push([x[1], x[2]]); }
      return "";
    });
    for (const d of deps) visit(d);
    for (const [real, alias] of aliases) src = src.replace(new RegExp(`(?<![.\\w])${alias}\\b`, "g"), real);
    src = src.split("\n").filter((l) => !/^\s*\/\/\s*SPDX-License-Identifier:/.test(l) && !/^\s*pragma\s+solidity\b/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    parts.push(`// File ${relative(REPO, file).replace(/\\/g, "/")}\n\n${src}\n`);
  };
  for (const e of entries) visit(e);
  return `// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\n\n${parts.join("\n")}`;
}

/** Compile `source` standalone; returns {errors, contracts: {name: runtimeBytes}}. */
function compileStandalone(source) {
  const solc = require("solc");
  const input = { language: "Solidity", sources: { "Keel-full-flattened.sol": { content: source } }, settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } } };
  const res = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (res.errors ?? []).filter((e) => e.severity === "error").map((e) => e.formattedMessage);
  const contracts = {};
  for (const [name, c] of Object.entries(res.contracts?.["Keel-full-flattened.sol"] ?? {})) contracts[name] = c.evm.deployedBytecode.object.length / 2;
  return { errors, contracts };
}

function main() {
  const argv = process.argv.slice(2);
  const out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(REPO, "docs", "audit", "Keel-full-flattened.sol");
  const files = solFiles(SRC);
  const text = flatten(files);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  const spdx = (text.match(/^\/\/ SPDX-License-Identifier:/gm) ?? []).length, pragmas = (text.match(/^pragma solidity/gm) ?? []).length;
  console.log(`wrote ${relative(REPO, out)}: ${text.split("\n").length} lines from ${files.length} files under contracts/app (and their imports); ${spdx} SPDX line, ${pragmas} pragma`);
  if (spdx !== 1 || pragmas !== 1) throw new Error("flattened file must have exactly one SPDX line and one pragma");
  if (argv.includes("--no-check")) return;
  const { errors, contracts } = compileStandalone(text);
  if (errors.length) { console.error(errors.join("\n")); throw new Error("the flattened file does not compile standalone"); }
  const named = ["KeelParams", "KeelLedger", "KeelRender", "KeelPolicy", "WQOR", "DepositBoxFactory", "KeelPools", "KeelCredit", "ClaimDesk", "KeelAccounts", "KeelAccountsExt", "KeelLens"];
  for (const n of named) if (!contracts[n]) throw new Error(`compiled output has no ${n}`);
  console.log("compiles standalone (solc 0.8.28, cancun, optimizer 200). Runtime bytes: " + named.map((n) => `${n} ${contracts[n]}`).join(", "));
}

if (require.main === module) {
  try { main(); process.exit(0); } catch (e) { console.error(e?.message ?? e); process.exit(1); }
}
module.exports = { flatten, compileStandalone, solFiles };
