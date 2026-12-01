"use strict";
// Reads the whole state the invariant campaign needs in one eth_call (contracts/test/keel/inv/InvProbe.sol, a flat
// uint256 array) and decodes it into plain JS objects (BigInt values).
const hre = require("hardhat");

const MAXU = 2n ** 256n - 1n;

function refsOf(sys) {
  return {
    ledger: sys.ledger.target, pools: sys.pools.target, policy: sys.policy.target, credit: sys.credit.target,
    params: sys.params.target, desk: sys.desk.target, accounts: sys.accounts.target, factory: sys.factory.target,
  };
}

/**
 * @param sys world
 * @param {number[]} detail indices into sys.holders read in full
 * @param {number} claimFrom first claim id to read (claims below it are not returned)
 */
async function read(sys, detail, claimFrom = 1, tokens = null) {
  const toks = tokens ?? sys.tokens.map((t) => t.target);
  const data = sys.probe.interface.encodeFunctionData("read", [refsOf(sys), toks, sys.holders, detail, claimFrom]);
  const raw = await hre.network.provider.send("eth_call", [{ to: sys.probe.target, data, gas: "0x" + (1_000_000_000).toString(16) }, "latest"]);
  const h = raw.slice(2);
  const len = parseInt(h.slice(64, 128), 16);
  const w = new Array(len);
  for (let i = 0; i < len; i++) w[i] = BigInt("0x" + h.slice(128 + i * 64, 192 + i * 64));
  let i = 0;
  const nx = () => w[i++];
  const n = toks.length;
  const s = { time: Number(nx()), block: Number(nx()), tripwire: nx() === 1n, np: Number(nx()), mkts: [], pools: [], hold: {}, detail: {}, claims: [] };
  for (let a = 0; a < n; a++) {
    s.mkts.push({
      balance: nx(), cash: nx(), S: nx(), D: nx(), I: nx(), B: nx(), reserve: nx(), LF: nx(), sumS: nx(), sumD: nx(),
      policyShares: nx(), escrowTotal: nx(), deskShares: nx(),
    });
  }
  for (let p = 0; p < s.np; p++) {
    const q = { x: Number(nx()), cx: nx(), cu: nx(), L: nx(), sX: nx(), sU: nx(), sumLp: nx(), holderX: nx(), holderU: nx() };
    q.spot = nx(); q.pO = nx(); q.low24 = nx(); q.high24 = nx(); q.kNow = nx(); q.k6h = nx(); q.kMin24 = nx();
    q.pHi = nx(); q.pLo = nx(); q.peak = nx(); q.floor = nx(); q.collCeil = nx(); q.collUsed = nx();
    const dd = nx(); q.debtCeil = dd >> 128n; q.debtUsed = dd & ((1n << 128n) - 1n);
    s.pools.push(q);
  }
  for (const who of sys.holders) {
    const x = { supply: [], debt: [], lp: [] };
    for (let a = 0; a < n; a++) { x.supply.push(nx()); x.debt.push(nx()); }
    for (let p = 0; p < s.np; p++) x.lp.push(nx());
    s.hold[who] = x;
  }
  for (const d of detail) {
    const who = sys.holders[d];
    const x = { tokens: [], box: [], debtAmt: [], escrow: [] };
    for (let a = 0; a < n; a++) x.tokens.push(w[i + a]);
    for (let a = 0; a < n; a++) x.box.push(w[i + n + a]);
    for (let a = 0; a < n; a++) x.debtAmt.push(w[i + 2 * n + a]);
    for (let a = 0; a < n; a++) x.escrow.push(w[i + 3 * n + a]);
    i += 4 * n;
    x.cmask = Number(nx()); x.dmask = Number(nx()); x.hCf = nx(); x.hLt = nx(); x.healthOk = nx() === 1n; x.noted = Number(nx());
    x.sessionUntil = Number(nx()); x.frozenUntil = nx(); x.pinned = nx();
    x.limits = { eNew: nx(), ePayee: nx(), eSwap: nx(), eBorrow: nx(), total: nx() };
    x.safe = hex40(nx()); x.tip = nx(); x.uses = Number(nx()); x.liqMode = nx() === 1n; x.autoRepay = nx() === 1n; x.pending = Number(nx());
    i += 5;
    s.detail[who] = x;
  }
  for (let a = 0; a < n; a++) { let ss = 0n, ds = 0n; for (const who of sys.holders) { ss += s.hold[who].supply[a]; ds += s.hold[who].debt[a]; } s.mkts[a].sumS = ss; s.mkts[a].sumD = ds; }
  for (let p = 0; p < s.np; p++) { let l = 0n; for (const who of sys.holders) l += s.hold[who].lp[p]; s.pools[p].sumLp = l; }
  const k = Number(nx());
  for (let j = 0; j < k; j++) {
    s.claims.push({ id: claimFrom + j, from: hex40(nx()), to: hex40(nx()), asset: Number(nx()), amount: nx(), expiresAt: Number(nx()), state: Number(nx()) });
  }
  return s;
}
const hex40 = (v) => hre.ethers.getAddress("0x" + v.toString(16).padStart(40, "0"));

module.exports = { read, refsOf, MAXU };
