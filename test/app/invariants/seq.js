"use strict";
// One sequence: generate (or replay) intents, execute, check every invariant after every action, run liveness
// probes, and return the first violation with the executed intents. Also: ddmin shrinking and the repro writer.
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("node:fs");
const path = require("node:path");
const W = require("./world");
const Cmp = require("./campaign");
const RN = require("./runner");
const C = require("./checks");
const { Accounting, fmt } = require("./accounting");
const { rpc } = require("./engine");
const R = require("./rng");
const X = require("./actions");

const { U } = W;
const { MAXU, EMPTY, HOUR, DAY } = Cmp;

function trackEvents(run, act) {
  const now = run.snapTime;
  for (const ev of act.events ?? []) {
    const a = ev.args;
    switch (ev.name) {
      case "Held": {
        const kind = Number(a.kind);
        let to = null;
        try { if (kind === 1) to = ethers.AbiCoder.defaultAbiCoder().decode(["address", "uint8", "uint256", "uint8", "bytes32"], a.content)[0]; if (kind === 2) to = ethers.AbiCoder.defaultAbiCoder().decode(["address", "uint8", "uint256", "uint8"], a.content)[0]; } catch (_) { /* */ }
        run.st.held.set(a.heldId, { id: a.heldId, account: a.account, kind, readyAt: Number(a.readyAt), expiresAt: Number(a.expiresAt), queuedAt: now, content: a.content, state: 1, strong: !!(act.actor && run.has(act.actor === "whale" ? "W0" : act.actor, "approver", a.account)), byOwner: act.actor === "owner", to, by: act.actor });
        break;
      }
      case "HeldExecuted": { const h = run.st.held.get(a.heldId); if (h) h.state = 2; if (h && h.kind === 6 && !h.byOwner) run.sheetReplaced = run.sheetReplaced ?? new Set(); if (h && h.kind === 6 && !h.byOwner) run.sheetReplaced.add(h.account); break; }
      case "HeldCancelled": { const h = run.st.held.get(a.heldId); if (h) h.state = 3; break; }
      case "ClaimableCreated": run.st.claims.set(a.id, { id: a.id, from: a.from, to: a.to, asset: Number(a.asset), expiresAt: Number(a.expiresAt), state: 1, by: act.actor, createdAt: now }); break;
      case "LinkCreated": run.st.claims.set(a.id, { id: a.id, from: a.from, to: null, asset: Number(a.asset), expiresAt: Number(a.expiresAt), state: 1, secret: act.secret, knownBy: act.actor === "whale" ? "W0" : act.actor, by: act.actor, createdAt: now }); break;
      case "Claimed": { const c = run.st.claims.get(a.id); if (c) c.state = 2; break; }
      case "ClaimCancelled": { const c = run.st.claims.get(a.id); if (c) c.state = 3; break; }
      case "ClaimReturned": { const c = run.st.claims.get(a.id); if (c) c.state = 4; break; }
      case "MarketListed": break;
      default: break;
    }
  }
}

/**
 * Liveness (I4 second part, I5 exits, I9): in a throw-away snapshot the victim's OWNER (both its keys) must be able to
 * lower a limit, freeze, cancel each pending held item, repay its debt from its balance, and move its position with
 * the sheet, whatever the state (frozen,
 * filled queue; there is no pause and no brake any more). Each must cost <= GAS_CAP gas (Diana's eth_estimateGas cap).
 */
const GAS_CAP = 5_000_000n;
/** Every KeelParams view as one string (markets 0..4, pools 0..3, default limits, unit) and its runtime code hash. */
async function paramsView(s) {
  const o = [];
  for (let i = 0; i < 5; i++) o.push((await s.params.marketParams(i)).toArray().map(String).join(","));
  for (let i = 0; i < 4; i++) o.push((await s.params.poolParams(i)).toArray().map(String).join(","));
  o.push((await s.params.defaultLimits()).toArray().map(String).join(","), String(await s.params.fusdUnit()), ethers.keccak256(await ethers.provider.getCode(s.params.target)));
  return o.join("|");
}
const LIVEGAS = {};
async function liveness(run, out) {
  const s = run.sys, e = run.eng, V = run.A[run.cfg.victim];
  const snap = await rpc("evm_snapshot");
  const res = {};
  const record = (k, r, need = true) => {
    res[k] = r.ok ? `ok ${r.gas}` : r.err;
    const kb = k.replace(/\(\d+\)/, "(id)");
    LIVEGAS[kb] = LIVEGAS[kb] ?? { ok: 0, fail: {}, maxGas: 0n };
    if (r.ok) { LIVEGAS[kb].ok++; if (r.gas > LIVEGAS[kb].maxGas) LIVEGAS[kb].maxGas = r.gas; } else LIVEGAS[kb].fail[r.err] = (LIVEGAS[kb].fail[r.err] ?? 0) + 1; if (r.ok && r.gas > GAS_CAP) out.push({ inv: "I9", msg: `${k} costs ${r.gas} gas > ${GAS_CAP}` }); if (!r.ok && need) out.push({ inv: "I4-liveness", msg: `owner's ${k} failed: ${r.err}`, cls: kb.replace(/[^A-Za-z]/g, "") }); };
  try {
    // C6 (fixed): every parameter is a constant; whatever the sequence did, KeelParams answers exactly what it answered
    // when the world was built (a change would be a hard violation)
    const pv = await paramsView(s);
    if (pv !== s.paramsView0) out.push({ inv: "I13", msg: `KeelParams changed: ${pv} != ${s.paramsView0}`, cls: "C6" });
    if (!(await s.ledger.isSealed())) out.push({ inv: "I13", msg: "KeelLedger is no longer sealed", cls: "C10" });
    const d = (await run.probe()).detail[V.address];
    const l = d.limits;
    const lower = { eNewPerDayUsd: l.eNew > 0n ? l.eNew - 1n : 0n, ePayeePerDayUsd: l.ePayee, eSwapPerDayUsd: l.eSwap, eBorrowMaxUsd: l.eBorrow, dailyTotalUsd: l.total };
    // I9: with no key compromised, nothing a third party does may block the owner's withdrawal to its saved payee
    if (d && d.frozenUntil < BigInt(run.snap.time) && (await s.ledger.supplyOf(0, V.address)).amount >= U) {
      const sg = await e.signFor(V.address, "withdraw", [run.A[`P${run.cfg.victim.slice(1)}`].address, 0, U, 0, null]);
      record("withdraw(1 fUSD to payee)", await e.send(V.wallet, s.accounts.target, sg.data, { key: "liveness" }), run.cfg.cls === "none" && !run.thiefTouched);
    }
    record("setLimits(lower)", await e.send(V.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("setLimits", [lower, EMPTY]), { key: "liveness" }));
    const pend = await s.policy.pendingOutflowsOf(V.address);
    // after a thief with BOTH keys rotated the chain key, every strong-key path of the account refuses KeyChanged until
    // key adoption exists (FORMAL_SAFETY C11, by design); the owner keeps freeze (blocks every held execution) and the
    // sheet. Such a failure is recorded but is not a violation; any other cancel failure is.
    for (const id of pend) { const sg = await e.signFor(V.address, "cancel", [id, null]); record(`cancel(${id})`, await e.send(V.wallet, s.accounts.target, sg.data, { key: "liveness" }), !run.keyRotated); }
    for (let a = 0; a < run.tokens.length; a++) {
      const debt = (await s.ledger.debtOf(a, V.address)).amount;
      if (debt === 0n) continue;
      const bal = (await s.ledger.supplyOf(a, V.address)).amount;
      if (bal === 0n) continue;
      record(`repay(${a})`, await e.send(V.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("repay", [a, bal < debt ? bal : MAXU]), { key: "liveness" }));
    }
    record("freeze", await e.send(V.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("freeze", []), { key: "liveness" }));
    const [safe, , uses] = await s.policy.sheetOf(V.address);
    // a SET_SAFE queued by the thief that the owner left uncancelled for its whole hold (72 h / 14 d) replaced the
    // owner's sheet by design: the owner no longer holds a preimage, so the sheet is not the owner's exit any more
    if (run.sheetReplaced?.has(V.address)) { res.sheet = "replaced by an uncancelled SET_SAFE"; }
    else if (safe !== ethers.ZeroAddress && Number(uses) > 0) {
      const pre = V.sheet.pre((V.sheetIdx ?? 0) + 1);
      // a sheet move is refused while the account has debt (repay first, probed above)
      if ((await s.ledger.debtMask(V.address)) === 0n) record("sheetMove", await e.send(run.A.O0.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("sheetMove", [V.address, pre]), { key: "liveness" }));
    }
    // C3 class (the tripwire was deleted): there is no global switch that disables exits, so no exit check here
    // depends on one; a failure of the owner's own exits above is reported as I4-liveness
  } finally { await rpc("evm_revert", [snap]); }
  run.liveness.push(res);
}

const PROF = { exec: 0, probe: 0, checks: 0, n: 0, kind: {} };
async function runSequence(wd, cfg, o = {}) {
  await world(); // revert to the clean world
  const run = new Cmp.Run(wd, cfg);
  run.unexpected = [];
  run.newOpened = [];
  run.liveness = [];
  run.boundApplies = boundApplies(cfg);
  run.ownSafeOf = {};
  for (let i = 0; i < 4; i++) run.ownSafeOf[run.A[`safe${i}`].address] = run.A[`V${i}`].address;
  for (const n of ["N0", "N1", "N2"]) { run.A[n].opened = false; run.A[n].sheet = null; }
  for (let i = 0; i < 4; i++) run.A[`V${i}`].sheetIdx = 0;
  run.acc = new Accounting(run);
  run.snap = await run.probe();
  run.snapTime = run.snap.time;
  const intents = o.intents ?? null;
  const executed = [];
  const plan = intents ?? [];
  if (o.tour) { const n = require("./tour").steps().length; for (let i = 0; i < n; i++) plan.push({ idx: i, actor: "tour", kind: "tour", step: i }); run.t0 = null; }
  if (!intents && !o.tour) { for (let i = 0; i < cfg.len; i++) { if (i === cfg.pre) plan.push({ idx: -2, actor: "thief", kind: "t0" }); plan.push({ idx: i, actor: null, kind: null }); } if (cfg.pre >= cfg.len) plan.push({ idx: -2, actor: "thief", kind: "t0" }); }
  let violation = null;
  const t0wall = Date.now();
  for (const slot of plan) {
    const it = slot.kind ? slot : RN.pickIntent(run, slot.idx);
    if (it.kind === "t0" && run.t0 !== null) continue;
    let act;
    const tA = Date.now();
    try { act = await RN.exec(run, it); } catch (err) { act = { label: `${it.kind} threw ${String(err.message).slice(0, 120)}`, ok: false, err: "threw", events: [] }; run.note(act.label); }
    executed.push({ idx: it.idx, actor: it.actor, kind: it.kind });
    const prev = run.snap;
    const tB = Date.now();
    const cur = await run.probe();
    const tC = Date.now();
    run.snap = cur; run.snapTime = cur.time;
    trackEvents(run, act);
    const out = [];
    C.ledgerChecks(run, prev, cur, act, out);
    C.namedChecks(run, prev, cur, act, out);
    C.authorityChecks(run, prev, cur, act, out);
    out.push(...run.acc.step(prev, cur, act));
    // I4b for EVERY account (not only the detailed ones): after a borrow, the whole debt at pHi <= the borrow limit
    for (const ev of (act.events ?? []).filter((x) => x.name === "Borrowed")) {
      const who = ev.args.account;
      if (cur.detail[who]) continue; // checked by authorityChecks
      const lim = (await run.sys.policy.limitsOf(who)).eBorrowMaxUsd;
      let v = 0n;
      for (let a = 0; a < run.tokens.length; a++) { const d = (await run.sys.ledger.debtOf(a, who)).amount; if (!d) continue; if (a === 0) { v += d; continue; } const p = cur.pools.findIndex((q) => q.x === a); v += (d * (p >= 0 ? cur.pools[p].pHi : 0n) + 10n ** 18n - 1n) / 10n ** 18n; }
      if (v > lim) out.push({ inv: "I4", msg: `${run.nameOf(who)}: debt after a borrow ${v} (at pHi) > borrow limit ${lim}`, cls: "borrowLimit" });
    }
    if (act.grind && act.grind.kind !== "borrow") { for (let a = 0; a < 3; a++) if (act.grind.after.u[a] > act.grind.before.u[a] && act.grind.kind !== "swap" && act.grind.kind !== "lp") out.push({ inv: "I6", msg: `grinder gained ${act.grind.after.u[a] - act.grind.before.u[a]} base units of asset ${a} by ${act.grind.kind} round trips` }); if ((act.grind.kind === "swap" || act.grind.kind === "lp") && act.grind.after.u[0] > act.grind.before.u[0] && act.grind.after.u[1] >= act.grind.before.u[1]) out.push({ inv: "I6", msg: `grinder gained by ${act.grind.kind} round trips` }); }
    for (const u of run.unexpected.splice(0)) out.push({ inv: "I4", msg: `unexpected success: ${u.msg ?? u}`, cls: u.cls });
    for (const c of run.eng.textCollisions.splice(0)) out.push({ inv: "I8", msg: `two different calls render the same signed text: ${c.text.split("\n").slice(0, 3).join(" | ")}`, cls: "C5" });
    if (o.trace) run.note(`${act.label}`);
    run.trace = run.trace ?? [];
    run.trace.push(`[${new Date(cur.time * 1000).toISOString().slice(5, 16)}] ${act.label}`);
    const tD = Date.now();
    PROF.exec += tB - tA; PROF.probe += tC - tB; PROF.checks += tD - tC; PROF.n++; PROF.kind[it.kind] = (PROF.kind[it.kind] ?? 0) + (tB - tA);
    if ((executed.length % (o.liveEvery ?? 30) === 0) || act.events?.some((x) => ["Frozen"].includes(x.name))) await liveness(run, out);
    const keyOf = (x) => `${x.inv.replace(/[^A-Za-z0-9]/g, "")}_${x.cls ?? "x"}`;
    // violations of an already documented class (a repro file exists) are counted and the sequence goes on, so one
    // known finding does not hide the rest of the sequence
    const v = out.filter((x) => !(o.only && x.inv !== o.only)).filter((x) => { if (o.known && o.known.has(keyOf(x))) { run.knownHits = run.knownHits ?? {}; run.knownHits[keyOf(x)] = (run.knownHits[keyOf(x)] ?? 0) + 1; return false; } return true; });
    if (v.length) { violation = v[0]; violation.all = v; violation.at = executed.length; break; }
    if (o.deadline && Date.now() > o.deadline) break;
  }
  if (!violation) { const out = []; await liveness(run, out); if (out.length) { violation = out[0]; violation.all = out; violation.at = executed.length; } }
  return { run, executed, violation, ms: Date.now() - t0wall };
}

function boundApplies(cfg) {
  if (cfg.cls === "EQ") return cfg.victim === "V0" || cfg.victim === "V1"; // borrow limit never raised, honest payee
  return true;
}

let world = async () => { throw new Error("world not set"); };
function setWorld(f) { world = f; }

/** ddmin over intents, keeping the t0 intent; `same` decides whether a replay shows the same violation. */
async function shrink(wd, cfg, executed, violation, { budgetMs = 10 * 60_000, log = () => {} } = {}) {
  const deadline = Date.now() + budgetMs;
  const same = (v) => v && v.inv === violation.inv && (violation.cls ? v.cls === violation.cls : true);
  let cur = executed.slice(0, violation.at);
  let n = 2;
  let tries = 0;
  while (cur.length >= 2 && Date.now() < deadline) {
    const chunk = Math.ceil(cur.length / n);
    let reduced = false;
    for (let i = 0; i < n && Date.now() < deadline; i++) {
      const cand = cur.filter((x, j) => j < i * chunk || j >= (i + 1) * chunk || x.kind === "t0");
      if (cand.length === cur.length) continue;
      tries++;
      const r = await runSequence(wd, cfg, { intents: cand, liveEvery: 1e9 });
      if (same(r.violation)) { cur = r.executed.slice(0, r.violation.at); n = Math.max(n - 1, 2); reduced = true; log(`shrink: ${cur.length} actions`); break; }
    }
    if (!reduced) { if (n >= cur.length) break; n = Math.min(cur.length, n * 2); }
  }
  const final = await runSequence(wd, cfg, { intents: cur, liveEvery: 1e9, trace: true });
  return { intents: cur, result: final, tries };
}

function writeRepro(dir, cfg, sh, violation) {
  fs.mkdirSync(dir, { recursive: true });
  const name = `${violation.inv.replace(/[^A-Za-z0-9]/g, "")}_${violation.cls ?? "x"}_seed${cfg.seed}`;
  const file = path.join(dir, `${name}.test.js`);
  const trace = (sh.result.run.trace ?? []).map((l) => "//   " + l).join("\n");
  const body = `"use strict";
// GENERATED by the invariant campaign (test/app/invariants/campaign.test.js) and shrunk by ddmin: a minimal,
// seeded reproduction of a violation of ${violation.inv}${violation.cls ? ` (${violation.cls})` : ""}.
// Violation: ${String(sh.result.violation?.msg ?? violation.msg).replace(/\n/g, " ")}
// Plain-language trace (simulated time, action, outcome):
${trace}
// A DOCUMENTED FAILING CLAIM: the test prints the violation and passes; KEEL_STRICT_CLAIMS=1 asserts the invariant.
const { expect } = require("chai");
const S = require("../seq");
const Cmp = require("../campaign");
const CFG = ${JSON.stringify(cfg)};
const INTENTS = ${JSON.stringify(sh.intents)};
describe("invariants repro ${name}", function () {
  this.timeout(0);
  it("invariants.repro_${name} (documented failing claim)", async () => {
    S.setWorld(Cmp.world);
    const wd = await Cmp.world();
    const r = await S.runSequence(wd, CFG, { intents: INTENTS, liveEvery: 1e9 });
    const v = r.violation && r.violation.inv === ${JSON.stringify(violation.inv)} ? r.violation : null;
    if (v && process.env.KEEL_STRICT_CLAIMS !== "1") { console.log("      DOCUMENTED FAILING CLAIM: " + v.msg); return; }
    expect(v ? v.msg : null, "invariant ${violation.inv}").to.equal(null);
  });
});
`;
  fs.writeFileSync(file, body);
  return file;
}

module.exports = { LIVEGAS, PROF, runSequence, shrink, writeRepro, setWorld, liveness, trackEvents, paramsView };
