#!/usr/bin/env node
"use strict";
// Validation of the invariant campaign: re-introduce three historical bugs in SCRATCH COPIES of the repository and
// show the campaign finds each without being told the strategy (the generator is the same as in the real run; only
// the stop condition differs, so the time and the number of sequences to the first detection can be measured).
//   bug "borrowLimit":  KeelAccountsExt.borrow without `_borrowLimit(msg.sender)` (the borrow-limit rule removed)
//   bug "heldHealth":   KeelAccounts.send / withdraw without the health rule on the held path
//   bug "rewire":       KeelPools.wire without its once-only check (the deployer could re-wire after the seal: C10)
// Usage: node scripts/invariants/seeded-bugs.js [bug ...] [--minutes N]   (default all three, 25 minutes each)
// The copies live in .inv-scratch/<bug>/ (git-ignored by not being added; node_modules is a junction to the real one)
// and are deleted afterwards unless --keep. The real contracts are never modified.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync, execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const SCRATCH = path.join(ROOT, ".inv-scratch");
const BUGS = {
  borrowLimit: {
    file: "contracts/app/KeelAccountsExt.sol",
    from: "        CREDIT.borrow(msg.sender, asset, amount, Authority.EQ);\n        _borrowLimit(msg.sender);",
    to: "        CREDIT.borrow(msg.sender, asset, amount, Authority.EQ);",
    stop: "I4:borrowLimit",
  },
  heldHealth: {
    file: "contracts/app/KeelAccounts.sol",
    from: [
      ["            _health(account, by); // the escrowed shares are no longer the account's collateral\n", ""],
      ["            heldId = _hold(account, HeldKind.WITHDRAW, asset, amount, abi.encode(to, asset, amount, dest));\n            _health(account, by);\n", "            heldId = _hold(account, HeldKind.WITHDRAW, asset, amount, abi.encode(to, asset, amount, dest));\n"],
    ],
    stop: "I4:healthRule",
  },
  rewire: {
    file: "contracts/app/KeelPools.sol",
    from: "        if (accounts != address(0) || msg.sender != deployer) revert AlreadyWired();",
    to: "        if (msg.sender != deployer) revert AlreadyWired();",
    stop: "I4:C10",
  },
};

function copyTree(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d, skip); else fs.copyFileSync(s, d);
  }
}

function patch(dir, bug) {
  const b = BUGS[bug];
  const f = path.join(dir, b.file);
  let s = fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n");
  const pairs = Array.isArray(b.from) ? b.from : [[b.from, b.to]];
  for (const [a, z] of pairs) {
    if (!s.includes(a)) throw new Error(`${bug}: pattern not found in ${b.file}`);
    s = s.replace(a, z);
  }
  fs.writeFileSync(f, s);
}

function dropJunction(dir) {
  const j = path.join(dir, "node_modules");
  try { if (fs.lstatSync(j)) { if (process.platform === "win32") execFileSync("cmd", ["/c", "rmdir", j], { stdio: "ignore" }); else fs.unlinkSync(j); } } catch (_) { /* none */ }
  if (fs.existsSync(j)) throw new Error("refusing to delete " + dir + ": its node_modules link could not be removed");
}

function main() {
  const args = process.argv.slice(2);
  const minutes = Number((args.find((a) => a.startsWith("--minutes=")) ?? "--minutes=25").split("=")[1]);
  const keep = args.includes("--keep");
  const which = args.filter((a) => !a.startsWith("--"));
  const list = which.length ? which : Object.keys(BUGS);
  const results = {};
  for (const bug of list) {
    const dir = path.join(SCRATCH, bug);
    if (fs.existsSync(dir)) { dropJunction(dir); fs.rmSync(dir, { recursive: true, force: true }); }
    copyTree(ROOT, dir, new Set(["node_modules", ".git", "artifacts", "cache", ".inv-scratch", ".inv-dev", "apps", "deployments"]));
    if (process.platform === "win32") execFileSync("cmd", ["/c", "mklink", "/J", path.join(dir, "node_modules"), path.join(ROOT, "node_modules")], { stdio: "ignore" });
    else fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
    patch(dir, bug);
    // the repro files of the real system do not apply to a patched copy
    fs.rmSync(path.join(dir, "test", "app", "invariants", "repro"), { recursive: true, force: true });
    const report = path.join(dir, "seeded-report.json");
    console.log(`== ${bug}: compiling and running the campaign (stop on ${BUGS[bug].stop}, at most ${minutes} min)`);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(dir, "node_modules", "hardhat", "internal", "cli", "bootstrap.js"), "test", "test/app/invariants/campaign.test.js"], {
      cwd: dir, stdio: "inherit",
      env: { ...process.env, KEEL_INVARIANT_MINUTES: String(minutes), KEEL_INVARIANT_STOP_ON: BUGS[bug].stop, KEEL_INVARIANT_REPORT: report, KEEL_INVARIANT_SHRINK: process.env.KEEL_INVARIANT_SHRINK ?? "1", KEEL_INVARIANT_SEED: process.env.KEEL_INVARIANT_SEED ?? String(0x5eed0000 + list.indexOf(bug) * 1000) },
    });
    const rep = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, "utf8")) : null;
    const hit = rep?.found?.find((f) => new RegExp(BUGS[bug].stop).test(`${f.key.split("_")[0]}:${f.key.split("_")[1]}`) || new RegExp(BUGS[bug].stop).test(f.key.replace("_", ":")));
    results[bug] = { exit: r.status, wallMin: ((Date.now() - t0) / 60000).toFixed(1), found: rep?.found ?? [], hit: hit ?? null, sequences: rep?.stats?.sequences, actions: rep?.stats?.actions };
    const keepFile = path.join(ROOT, ".inv-dev", `seeded-${bug}.json`);
    fs.mkdirSync(path.dirname(keepFile), { recursive: true });
    fs.writeFileSync(keepFile, JSON.stringify(results[bug], null, 1));
    if (rep) for (const f of rep.found) { if (f.file && fs.existsSync(f.file)) fs.copyFileSync(f.file, path.join(ROOT, ".inv-dev", `seeded-${bug}-${path.basename(f.file)}`)); }
    if (!keep) { dropJunction(dir); fs.rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify(results, null, 1));
}

main();
