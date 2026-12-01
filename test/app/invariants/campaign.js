"use strict";
// Stateful, property-based invariant campaign on the REAL Keel contracts (test/app/invariants/README in the header of
// campaign.test.js). A sequence = a random interleaving of every externally callable action by every actor class, with
// time jumps biased to the hold / bucket / expiry edges; after EVERY action the invariants of checks.js run against a
// full-state probe. On a violation the sequence is shrunk (ddmin over action intents; each intent re-derives its
// arguments from (seed, index) and the live state, so deletions keep the rest meaningful) and written as a standalone
// seeded test with a plain-language trace.
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("node:fs");
const path = require("node:path");
const sdk = require("../../../sdk");
const F = require("../accounts/fixture");
const W = require("./world");
const P = require("./probe");
const R = require("./rng");
const { Engine, rpc } = require("./engine");
const C = require("./checks");

const { U, E18, E8, WAD, H, D, DEAD, POOL_X } = W;
const MAXU = 2n ** 256n - 1n;
const HOUR = 3600, DAY = 86400;
const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };

// ------------------------------------------------------------------ the world, once per process

let WORLD = null;
async function world() {
  if (WORLD && (await rpc("evm_revert", [WORLD.snap]))) { WORLD.snap = await rpc("evm_snapshot"); return WORLD; }
  const sys = await W.buildWorld();
  const eng = new Engine(sys);
  for (const h of sys.holders) eng.regBox(await sys.factory.boxOf(h));
  WORLD = { sys, eng, snap: await rpc("evm_snapshot") };
  return WORLD;
}

// ------------------------------------------------------------------ sequence configuration

const CLASSES = ["none", "E_out", "E_in", "Q", "EQ"];
function configOf(seed, o = {}) {
  const r = R.sub(seed, -1, 7);
  const cls = o.cls ?? r.wpick([[1, "none"], [1, "E_out"], [3, "E_in"], [1, "Q"], [3, "EQ"]]);
  const victim = o.victim ?? r.pick(["V0", "V1", "V2", "V3"]);
  return {
    seed, cls, victim,
    collude: o.collude ?? (cls === "E_in" && r.chance(0.3)),
    // the deployer (after the seal) as an active attacker; it replaced the admin class (same draw). The reporters'
    // draw is kept as a dummy so len / pre / ownerOptIn of every seed stay what they were.
    deployer: o.deployer ?? r.chance(0.2),
    ...(r.chance(0.25), {}),
    len: o.len ?? r.int(o.minLen ?? 40, o.maxLen ?? 160),
    pre: o.pre ?? r.wpick([[3, 0], [2, r.int(2, 12)], [1, r.int(12, 40)]]),
    ownerOptIn: o.ownerOptIn ?? r.chance(0.15),
  };
}

// ------------------------------------------------------------------ the run

class Run {
  constructor(wd, cfg) {
    this.sys = wd.sys;
    this.eng = wd.eng;
    this.cfg = cfg;
    this.A = wd.sys.A;
    this.tokens = wd.sys.tokens.map((t) => t.target);
    this.decimals = [6, 18, 8, 18];
    this.st = { held: new Map(), claims: new Map(), links: new Map(), frontRun: false, newTokens: [] };
    this.log = [];
    this.violations = [];
    this.t0 = null;
    this.acc = null;
    this.detailNames = ["V0", "V1", "V2", "V3", "safe0", "safe1", "safe2", "safe3", "P0", "P1", "P2", "P3", "T", "B0", "B1", "N0", "N1", "N2"];
    this.detail = this.detailNames.map((n) => this.sys.holders.indexOf(this.A[n].address));
    this.creds = this.credsFor(cfg);
    this.pendingSafe = new Map();
  }

  /** Who holds which key: `wallet` = can send transactions as the address; `approver` = can sign its strong key. */
  credsFor(cfg) {
    const A = this.A;
    const c = {};
    const own = (n) => ({ wallet: new Set([A[n].address]), approver: new Set([A[n].address]) });
    for (const n of Object.keys(A)) c[n] = own(n);
    c.thief = { wallet: new Set([A.T.address, A.TX0.address, A.TX1.address]), approver: new Set([A.T.address]) };
    const v = A[cfg.victim].address;
    c.owner = { wallet: new Set([v, A[`safe${cfg.victim.slice(1)}`].address, A[`P${cfg.victim.slice(1)}`].address]), approver: new Set([v, A[`safe${cfg.victim.slice(1)}`].address]) };
    if (cfg.collude) c.thief.wallet.add(A[`P${cfg.victim.slice(1)}`].address);
    this.thiefGets = { wallet: ["E_out", "E_in", "EQ"].includes(cfg.cls), approver: ["Q", "EQ"].includes(cfg.cls) };
    return c;
  }

  grantThief() {
    const v = this.A[this.cfg.victim].address;
    if (this.thiefGets.wallet) this.creds.thief.wallet.add(v);
    if (this.thiefGets.approver) this.creds.thief.approver.add(v);
  }

  has(actor, kind, addr) { const c = this.creds[actor]; return !!c && c[kind].has(addr); }
  walletOf(addr) { for (const n of Object.keys(this.A)) if (this.A[n].address === addr) return this.A[n].wallet; return null; }
  nameOf(addr) { if (!addr) return String(addr); for (const n of Object.keys(this.A)) if (this.A[n].address.toLowerCase() === String(addr).toLowerCase()) return n; const s = this.sys; const m = { [s.ledger.target]: "Ledger", [s.policy.target]: "Policy", [s.desk.target]: "Desk", [s.accounts.target]: "Accounts", [s.pools.target]: "Pools", [s.credit.target]: "Credit", [DEAD]: "DEAD" }; return m[addr] ?? String(addr).slice(0, 10); }

  async probe() { return P.read(this.sys, this.detail, 1, this.tokens); }

  note(s) { this.log.push(s); }
}

// ------------------------------------------------------------------ argument pools (boundary biased)

function amountPick(r, ctx) {
  // ctx: {bal, limitUsd (fUSD base units), priceWad (asset per fUSD conversion), dec, debt}
  const unit = 10n ** BigInt(ctx.dec ?? 6);
  const toAsset = (usd) => (ctx.asset === 0 || !ctx.priceWad ? usd : (usd * WAD) / ctx.priceWad);
  const cands = [
    [3, () => 0n], [3, () => 1n], [2, () => 2n], [4, () => unit], [2, () => unit - 1n], [2, () => unit + 1n],
    [8, () => ctx.bal ?? 0n], [4, () => (ctx.bal ?? 0n) > 0n ? ctx.bal - 1n : 0n], [3, () => (ctx.bal ?? 0n) + 1n],
    [10, () => ((ctx.bal ?? 0n) * BigInt(r.int(1, 1000))) / 1000n],
    [8, () => toAsset(ctx.limitUsd ?? 100n * U)], [4, () => toAsset(ctx.limitUsd ?? 100n * U) + 1n], [4, () => { const v = toAsset(ctx.limitUsd ?? 100n * U); return v > 0n ? v - 1n : 0n; }],
    [3, () => toAsset(1_000n * U)], [3, () => toAsset(1_000n * U) + 1n], [3, () => toAsset(100n * U)], [3, () => toAsset(500n * U)], [2, () => toAsset(110n * U)],
    [3, () => ctx.debt ?? 0n], [2, () => (ctx.debt ?? 0n) + 1n], [1, () => MAXU], [1, () => 2n ** 128n - 1n], [1, () => 2n ** 112n],
    [5, () => unit * 10n ** BigInt(r.int(0, 6))], [4, () => r.below(unit * 100_000n)],
  ];
  return r.wpick(cands)();
}

const DT = [1, 2, 59, 60, 61, 899, 900, 901, 1799, 1800, 1801, 3599, 3600, 3601, 6 * HOUR, 12 * HOUR, DAY - 1, DAY, DAY + 1, 2 * DAY - 1, 2 * DAY, 2 * DAY + 1,
  3 * DAY - 1, 3 * DAY, 3 * DAY + 1, 7 * DAY - 1, 7 * DAY, 7 * DAY + 1, 14 * DAY - 1, 14 * DAY, 14 * DAY + 1, 30 * DAY - 1, 30 * DAY, 30 * DAY + 1];

module.exports = { world, configOf, Run, amountPick, DT, CLASSES, MAXU, EMPTY, HOUR, DAY };
