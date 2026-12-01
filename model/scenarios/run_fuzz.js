"use strict";
// Long fuzz runner: node model/scenarios/run_fuzz.js [steps=200000] [seed=0x4b45454c] [rules=v1|v2]
// Prints a JSON summary; exits 1 on any invariant violation.
const { fuzz } = require("./fuzz");

const steps = Number(process.argv[2] || 200000);
const seed = Number(process.argv[3] || 0x4b45454c);
const t = Date.now();
const rules = process.argv[4] || "v1";
const r = fuzz({ steps, seed, cfg: { rules } });
console.log(JSON.stringify({ rules, steps: r.steps, seed: "0x" + r.seed.toString(16), accepted: r.okCount, violations: r.violations, windowViolations: r.windowViolations, ops: r.ops, refused: r.refused, seconds: (Date.now() - t) / 1000 }, null, 1));
process.exit(r.violations.length || r.windowViolations.length ? 1 : 0);
