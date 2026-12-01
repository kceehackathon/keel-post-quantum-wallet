"use strict";
// Stateful, property-based invariant campaign on the REAL contracts (see campaign.js, actions.js, checks.js,
// accounting.js for the generator and the exact invariant statements).
//
//   default (CI):        npx hardhat test test/app/invariants/campaign.test.js            (~3-5 minutes)
//   long:                KEEL_INVARIANT=long ... (KEEL_INVARIANT_MINUTES, default 150; KEEL_INVARIANT_SEED base)
//   seeded-bug checks:   node scripts/invariants/seeded-bugs.js (scratch copies of the repository)
//   report:              KEEL_INVARIANT_REPORT=<file.json> writes the coverage table and the run sizes
//
// A violation is shrunk and written to test/app/invariants/repro/ as a seeded standalone test (a documented failing
// claim). The campaign itself never fails for a violation that is already documented by a repro file with the same
// invariant and class; a NEW violation fails the test (KEEL_STRICT_CLAIMS=1: any violation fails).
const fs = require("node:fs");
const path = require("node:path");
const { expect } = require("chai");
const Cmp = require("./campaign");
const S = require("./seq");
const { fmt } = require("./accounting");

const LONG = process.env.KEEL_INVARIANT === "long";
const STRICT = process.env.KEEL_STRICT_CLAIMS === "1";
const MINUTES = Number(process.env.KEEL_INVARIANT_MINUTES ?? (LONG ? 150 : 4));
const SEED0 = Number(process.env.KEEL_INVARIANT_SEED ?? 0x4b45454c);
const REPRO = path.join(__dirname, "repro");
const SHRINK = process.env.KEEL_INVARIANT_SHRINK !== "0";

// Known documented classes: repro files directly in repro/. Fixed classes live in repro/fixed/ as strict tests and are
// NOT known: a new hit of a fixed class (C1, C3, C5) is a hard violation of the campaign.
function documented() {
  if (!fs.existsSync(REPRO)) return new Set();
  return new Set(fs.readdirSync(REPRO, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".test.js")).map((e) => e.name.split("_seed")[0]));
}

describe("invariants: stateful property-based campaign on the real system", function () {
  this.timeout(0);
  it(`invariants.campaign_${LONG ? "long" : "ci"} (every action, every actor class, invariants I1-I9 after each action, no privileged actor)`, async () => {
    S.setWorld(Cmp.world);
    const wd = await Cmp.world();
    wd.eng.traceEvery = Number(process.env.KEEL_INVARIANT_TRACE_EVERY ?? 7);
    const deadline = Date.now() + MINUTES * 60_000;
    const stats = { sequences: 0, actions: 0, byClass: {}, violations: [], maxLoss: {}, chan: {}, chanOther: {}, deployerTries: 0, liveness: 0, dustMin: {}, knownHits: {} };
    const known = documented();
    const found = new Map();
    let k = 0;
    if (process.env.KEEL_INVARIANT_TOUR !== "0") {
      const tcfg = Cmp.configOf(1, { cls: "none", victim: "V0", deployer: false, len: 0, pre: 0 });
      const tr = await S.runSequence(wd, tcfg, { tour: true, liveEvery: 1e9 });
      stats.actions += tr.executed.length;
      console.log(`      coverage tour: ${tr.executed.length} steps${tr.run.tourFail ? `, failed steps: ${tr.run.tourFail.join(" | ")}` : ", every step succeeded"}${tr.violation ? `; VIOLATION ${tr.violation.inv}: ${tr.violation.msg}` : ""}`);
      if (tr.violation) stats.violations.push({ seed: "tour", inv: tr.violation.inv, msg: tr.violation.msg });
    }
    const STOP = process.env.KEEL_INVARIANT_STOP_ON ? new RegExp(process.env.KEEL_INVARIANT_STOP_ON) : null;
    let stopped = false;
    while (Date.now() < deadline && !stopped) {
      const seed = (SEED0 + k++) >>> 0;
      const cfg = Cmp.configOf(seed, { maxLen: LONG ? 400 : 120 });
      cfg.frontRun = (seed % 4) === 1;
      const r = await S.runSequence(wd, cfg, { deadline, known: STRICT ? null : known });
      for (const [kk, n] of Object.entries(r.run.knownHits ?? {})) stats.knownHits[kk] = (stats.knownHits[kk] ?? 0) + n;
      stats.sequences++;
      stats.actions += r.executed.length;
      const c = (stats.byClass[cfg.cls] = stats.byClass[cfg.cls] ?? { seq: 0, actions: 0, win24: 0n, win30: 0n, first24: 0n, cons24: 0n, consFirst24: 0n, real24: 0n });
      c.seq++; c.actions += r.executed.length;
      for (const key of ["win24", "win30", "first24", "cons24", "consFirst24", "real24"]) if ((r.run.acc.max[key] ?? 0n) > c[key]) c[key] = r.run.acc.max[key];
      for (const [ch, v] of Object.entries(r.run.acc.chan)) { const kk = `${cfg.cls}:${ch}`; if (!stats.chan[kk] || v > stats.chan[kk]) stats.chan[kk] = v; }
      for (const [ch, v] of Object.entries(r.run.acc.chanOther)) { if (!stats.chanOther[ch] || v > stats.chanOther[ch]) stats.chanOther[ch] = v; }
      stats.deployerTries += r.executed.filter((x) => x.kind === "deployer.try").length;
      stats.liveness += r.run.liveness.length;
      for (const [a, v] of Object.entries(r.run.dustMin ?? {})) if (stats.dustMin[a] === undefined || v < stats.dustMin[a]) stats.dustMin[a] = v;
      if (r.violation) {
        const v = r.violation;
        const key = `${v.inv.replace(/[^A-Za-z0-9]/g, "")}_${v.cls ?? "x"}`;
        console.log(`      seed ${seed} ${cfg.cls} ${cfg.victim}: ${v.inv} after ${v.at} actions: ${v.msg}`);
        stats.violations.push({ seed, cls: cfg.cls, victim: cfg.victim, inv: v.inv, cvCls: v.cls, msg: v.msg, at: v.at });
        if (!found.has(key)) {
          found.set(key, { seed, cfg, v, sequencesUntil: stats.sequences, actionsUntil: stats.actions, minutes: (Date.now() - (deadline - MINUTES * 60_000)) / 60_000 });
          if (SHRINK && !known.has(key) && (!STOP || STOP.test(`${v.inv}:${v.cls ?? "x"}`))) {
            const sh = await S.shrink(wd, cfg, r.executed, v, { budgetMs: LONG ? 15 * 60_000 : 3 * 60_000, log: (m) => process.env.KEEL_INVARIANT_VERBOSE && console.log("        " + m) });
            const file = S.writeRepro(REPRO, cfg, sh, v);
            console.log(`        shrunk to ${sh.intents.length} actions (${sh.tries} replays): ${path.relative(process.cwd(), file)}`);
            found.get(key).shrunk = sh.intents.length;
            found.get(key).file = file;
          }
        }
        if (STOP && STOP.test(`${v.inv}:${v.cls ?? "x"}`)) { stopped = true; console.log(`      STOP: ${v.inv}:${v.cls} found after ${stats.sequences} sequences, ${stats.actions} actions`); }
      }
    }
    // ------------------------------------------------------------------ report
    const cov = [...wd.eng.cov.entries()].sort();
    if (process.env.KEEL_INVARIANT_PROFILE) console.log("      profile ms:", JSON.stringify(S.PROF));
    console.log(`\n      sequences ${stats.sequences}, actions ${stats.actions}, liveness probes ${stats.liveness}, wall ${MINUTES} min`);
    for (const [cls, c] of Object.entries(stats.byClass)) console.log(`      ${cls.padEnd(6)} seq ${String(c.seq).padStart(5)} actions ${String(c.actions).padStart(7)}  max loss at P0: 24 h ${fmt(c.win24)}, 30 d ${fmt(c.win30)}, both keys first 24 h ${fmt(c.first24)}; conservative 24 h ${fmt(c.cons24)} / first 24 h ${fmt(c.consFirst24)}; 24 h by realisation time (claims) ${fmt(c.real24)}`);
    console.log(`      per-channel largest single-action decrease of the target estate: ${Object.entries(stats.chan).map(([k2, v]) => `${k2}=${fmt(v)}`).join(" ")}`);
    console.log(`      other (keys never compromised) estates: ${Object.entries(stats.chanOther).map(([k2, v]) => `${k2}=${fmt(v)}`).join(" ")}`);
    console.log(`      deployer after the seal: ${stats.deployerTries} attempts on its former entry points (every one must fail); min dust per market ${JSON.stringify(stats.dustMin)}`);
    console.log(`      liveness (owner exits, ok / failures / max gas): ${Object.entries(S.LIVEGAS).map(([k2, v]) => `${k2} ${v.ok}/${JSON.stringify(v.fail)}/${v.maxGas}`).join("; ")}`);
    console.log(`      documented classes hit again (sequence continued): ${JSON.stringify(stats.knownHits)}`);
    console.log(`      violations ${stats.violations.length}; distinct ${found.size}: ${[...found.keys()].join(", ")}`);
    const neverOk = cov.filter(([, c]) => c.ok === 0).map(([k2]) => k2);
    console.log(`      selectors attempted ${cov.length}, never successful: ${neverOk.join(", ")}`);
    if (process.env.KEEL_INVARIANT_REPORT) {
      const rep = {
        stats: JSON.parse(JSON.stringify(stats, (k2, v) => (typeof v === "bigint" ? v.toString() : v))),
        found: [...found.entries()].map(([k2, f]) => ({ key: k2, seed: f.seed, cls: f.cfg.cls, victim: f.cfg.victim, msg: f.v.msg, sequencesUntil: f.sequencesUntil, actionsUntil: f.actionsUntil, minutes: f.minutes, shrunk: f.shrunk, file: f.file })),
        coverage: cov.map(([k2, c]) => ({ selector: k2, attempts: c.attempts, ok: c.ok, errors: c.errors })),
        internal: [...wd.eng.internal.entries()].sort().map(([k2, n]) => ({ selector: k2, frames: n })),
        liveness: JSON.parse(JSON.stringify(S.LIVEGAS, (k2, v) => (typeof v === "bigint" ? v.toString() : v))),
        gasMax: [...wd.eng.gasMax.entries()].map(([k2, g]) => ({ selector: k2, gas: g.toString() })),
      };
      fs.writeFileSync(process.env.KEEL_INVARIANT_REPORT, JSON.stringify(rep, null, 1));
    }
    const fresh = [...found.keys()].filter((key) => !known.has(key));
    // the fixed classes of docs/FORMAL_SAFETY.md are hard violations in every mode
    const hard = [...found.keys()].filter((key) => /_(C1|C3|C5|C6|C10)$/.test(key));
    expect(hard, "violations of a FIXED class (C1 position push, C3 exits, C5 signed-text collision, C6 a parameter changed, C10 deployer power after the seal)").to.deep.equal([]);
    if (STRICT) expect([...found.keys()], "invariant violations").to.deep.equal([]);
    else if (process.env.KEEL_INVARIANT_FAIL_NEW === "1") expect(fresh, "NEW invariant violations (not yet documented by a repro file)").to.deep.equal([]);
  });
});
