"use strict";
// The action catalogue of the invariant campaign. Every externally callable function of every Keel contract is
// reachable here, by every actor that could call it, with only the credentials that actor really holds:
//   - "as A" actions are sent FROM A's wallet, so only actors holding A's wallet key can take them; their PQAuth is a
//     valid strong-key signature only if the actor holds A's Approver key, otherwise empty (E), forged (a real ML-DSA
//     signature under the actor's own key over A's text), replayed (an earlier signed calldata of A) or with an
//     out-of-range deadline;
//   - relayed (QR) and permissionless actions are sent from the actor's own wallet;
//   - module-only selectors are attacked from outside with plausible arguments (they must always fail);
//   - the deployer after the seal (every entry point it ever had must fail), chain-key rotation,
//     time and block jumps biased to every hold / bucket / expiry / deadline edge, and a few market macros (a whale
//     moving a pool through sybil strong-key swaps, keepers, a grinder of 1-unit operations).
// Arguments are drawn with a bias to the boundaries: 0, 1, the unit, exact balances +- 1, exact limits +- 1 (converted
// at pHi for volatile assets), the 2% / 10% depth edges, type maxima, minimum debt and claimable sizes.
const { ethers } = require("hardhat");
const sdk = require("../../../sdk");
const W = require("./world");
const { amountPick, DT, MAXU, EMPTY, HOUR, DAY } = require("./campaign");
const { keyOf } = require("../helpers/sign");

const { U, E18, E8, WAD, DEAD, POOL_X } = W;
const coder = ethers.AbiCoder.defaultAbiCoder();
const NSYM = ["fUSD", "fETH", "fBTC", "WQOR"];

// ------------------------------------------------------------------ helpers

const poolOfAsset = (run, a) => { for (let p = 0; p < run.snap.np; p++) if (run.snap.pools[p].x === a) return p; return -1; };
function pHiOf(run, a) { if (a === 0) return WAD; const p = poolOfAsset(run, a); return p < 0 ? 0n : run.snap.pools[p].pHi; }
function balOf(run, who, a) {
  const h = run.snap.hold[who]; if (!h || a >= h.supply.length) return 0n;
  const m = run.snap.mkts[a];
  return (h.supply[a] * m.I * m.LF) / (10n ** 54n);
}
function debtOf(run, who, a) {
  const h = run.snap.hold[who]; if (!h || a >= h.debt.length) return 0n;
  const m = run.snap.mkts[a];
  return (h.debt[a] * m.B + 10n ** 27n - 1n) / 10n ** 27n;
}
const nAssets = (run) => run.tokens.length;
function payeeOf(run, A) { const k = run.nameOf(A); return k.startsWith("V") ? run.A[`P${k.slice(1)}`].address : run.A.O1.address; }

function addrPool(run, r, role) {
  const A = run.A, s = run.sys;
  const v = A[run.cfg.victim];
  const k = run.cfg.victim.slice(1);
  const c = [
    [6, A.T.address], [5, A.TX0.address], [3, A.TX1.address], [4, A[`P${k}`].address], [3, A[`safe${k}`].address], [4, v.address],
    [2, A.O0.address], [2, A.O1.address], [2, A.W0.address], [2, A.N0.address], [1, A.N1.address], [2, A.B0.address], [2, A.V0.address], [2, A.V3.address],
    [1, ethers.ZeroAddress], [1, DEAD], [1, s.ledger.target], [1, s.policy.target], [1, s.desk.target], [1, s.accounts.target], [1, s.pools.target],
    [1, s.credit.target], [1, s.params.target], [1, s.render.target], [1, ethers.getAddress("0x" + "11".repeat(20))],
  ];
  return r.wpick(c);
}
function assetPick(run, r) { return r.wpick([[6, 0], [6, 1], [2, 2], [3, 3], ...(nAssets(run) > 4 ? [[3, 4]] : [[1, 4]]), [1, 7], [1, 8], [1, 255]]); }
function poolPick(run, r) { return r.wpick([[8, 0], [3, 1], [3, 2], ...(run.snap.np > 3 ? [[3, 3]] : [[1, 3]]), [1, 6], [1, 255]]); }
function limitsLeft(run, who) { return run.allow?.[who]; }

/** amount for asset `a` held by `who`, limit-aware. */
function amt(run, r, who, a, mode, kind) {
  const dec = a < run.decimals.length ? run.decimals[a] : 18;
  const al = run.allow?.[who];
  let lim = 100n * U;
  if (al) {
    const E = mode === "empty" || mode === "none" || mode === "replay" || mode === "forged";
    if (kind === "swap") lim = E ? (al.eSwapDay < al.eSwapMonth ? al.eSwapDay : al.eSwapMonth) : al.qStrangerDay;
    else if (kind === "payee") lim = E ? (al.ePayeeDay < al.ePayeeMonth ? al.ePayeeDay : al.ePayeeMonth) : al.totalDay;
    else lim = E ? (al.eNewDay < al.eNewMonth ? al.eNewDay : al.eNewMonth) : al.qStrangerDay;
    if (r.chance(0.15)) lim = r.pick([al.eNewDay, al.ePayeeDay, al.eSwapDay, al.qStrangerDay, al.totalDay, al.eNewMonth]);
  }
  const bal = balOf(run, who, a);
  if (run._role === "thief" && r.chance(0.6)) {
    const ph = pHiOf(run, a);
    const v = a === 0 || ph === 0n ? lim : (lim * WAD) / ph;
    return r.pick([v, v, v > 0n ? v - 1n : 0n, v + 1n, v < bal ? v : bal, (v * 99n) / 100n]);
  }
  return amountPick(r, { bal, limitUsd: lim, priceWad: pHiOf(run, a), asset: a, dec, debt: debtOf(run, who, a) });
}

// ------------------------------------------------------------------ sending "as A"

function pickMode(run, r, actor, A, role) {
  const holds = run.has(actor, "approver", A);
  if (holds) return r.wpick([[role === "thief" ? 14 : 16, "valid"], [role === "thief" ? 5 : 3, "empty"], [0.5, "forged"], [0.7, "deadline"], [0.7, "nonce"]]);
  return r.wpick([[17, "empty"], [2, "forged"], [1, "replay"]]);
}

async function asAccount(run, r, actor, A, fn, args, o = {}) {
  const wallet = run.walletOf(A);
  if (!wallet) return null;
  const e = run.eng;
  const frag = run.sys.accounts.interface.getFunction(fn);
  const hasAuth = frag.inputs.some((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig"));
  let data, mode = "none";
  if (hasAuth) {
    const holds = run.has(actor, "approver", A);
    mode = pickMode(run, r, actor, A, o.role);
    if (o.forceMode) mode = holds || o.forceMode !== "valid" ? o.forceMode : "empty";
    const i = frag.inputs.findIndex((x) => x.baseType === "tuple" && x.components.some((c) => c.name === "sig"));
    if (mode === "empty") { const a2 = [...args]; a2[i] = EMPTY; data = run.sys.accounts.interface.encodeFunctionData(fn, a2); }
    else if (mode === "replay") { data = run.st.signed?.[A] ?? run.sys.accounts.interface.encodeFunctionData(fn, Object.assign([...args], { [i]: EMPTY })); }
    else {
      const l = await e.latest();
      const opts = {};
      if (mode === "forged") opts.key = keyOf(run.A.T.address);
      if (mode === "deadline") opts.deadlineBlock = BigInt(r.pick([l.n, l.n + 1, l.n + 2 + 2520, l.n + 2 + 2521, l.n + 3 + 2520]));
      if (mode === "nonce") opts.nonce = r.pick([0n, 1n, 255n, 256n, 2n ** 255n, MAXU]);
      const s = await e.signFor(A, fn, args, opts);
      data = s.data;
    }
  } else data = run.sys.accounts.interface.encodeFunctionData(fn, args);
  const res = await e.send(wallet, run.sys.accounts.target, data, { gasLimit: 15_000_000 });
  res.mode = mode;
  res.as = A;
  if (res.ok && mode === "valid") { run.st.signed = run.st.signed ?? {}; run.st.signed[A] = data; }
  return res;
}

// ------------------------------------------------------------------ account actions (fn -> args builder)

const ACCT = {
  send: (run, r, A, mode, role) => {
    const a = assetPick(run, r);
    const payee = payeeOf(run, A);
    const to = role === "thief" ? r.wpick([[5, run.A.T.address], [4, run.A.TX0.address], [2, run.A.TX1.address], [run.cfg.collude ? 4 : 0, payee], [2, addrPool(run, r)]]) : addrPool(run, r);
    const dest = to === payee ? r.wpick([[6, 0], [1, 1]]) : r.wpick([[8, 1], [1, 0], [0.3, 2]]);
    return [to, a, amt(run, r, A, a, mode, dest === 0 ? "payee" : "out"), dest, r.chance(0.5) ? ethers.ZeroHash : ethers.id(String(r.u32()))];
  },
  withdraw: (run, r, A, mode, role) => {
    const a = assetPick(run, r);
    const payee = payeeOf(run, A);
    const to = role === "thief" ? r.wpick([[5, run.A.TX0.address], [3, run.A.TX1.address], [run.cfg.collude ? 5 : 1, payee], [1, addrPool(run, r)]]) : r.chance(0.5) ? payee : addrPool(run, r);
    const dest = to === payee ? r.wpick([[6, 0], [1, 1]]) : r.wpick([[8, 1], [1, 0], [0.3, 2]]);
    return [to, a, amt(run, r, A, a, mode, dest === 0 ? "payee" : "out"), dest];
  },
  createLink: (run, r, A, mode) => { const a = assetPick(run, r); const secret = ethers.id("s" + r.u32()); run._secret = secret; return [a, amt(run, r, A, a, mode, "out"), r.chance(0.95) ? ethers.keccak256(secret) : ethers.ZeroHash]; },
  cancelClaimable: (run, r, A) => { const mine = [...run.st.claims.values()].filter((c) => c.from === A); return [mine.length && r.chance(0.8) ? r.pick(mine).id : BigInt(r.int(0, 50))]; },
  postMemo: (run, r) => [ethers.id("m" + r.u32()), ethers.hexlify(ethers.randomBytes(r.int(0, 80)))],
  startSession: (run, r) => { const n = run.snap.block; return [BigInt(r.pick([n + 2, n + 1, n + 17_281, n + 17_282, n + 17_283, n + 5000, 0]))]; },
  endSession: () => [],
  freeze: () => [],
  unfreeze: () => [],
  savePayee: (run, r) => [addrPool(run, r), r.chance(0.5) ? ethers.ZeroHash : ethers.id("label" + r.u32())],
  removePayee: (run, r, A) => { const k = run.nameOf(A); const p = k.startsWith("V") ? run.A[`P${k.slice(1)}`].address : addrPool(run, r); return [r.chance(0.7) ? p : addrPool(run, r)]; },
  setLimits: (run, r, A) => {
    const d = run.snap.detail[A];
    const cur = d ? d.limits : { eNew: 100n * U, ePayee: 500n * U, eSwap: 500n * U, eBorrow: 0n, total: 25_000n * U };
    const max = { eNew: 500n * U, ePayee: 2_500n * U, eSwap: 5_000n * U, eBorrow: 1_000_000n * U, total: 250_000n * U };
    const f = (k) => r.wpick([[6, cur[k]], [3, cur[k] / 2n], [1, 0n], [2, cur[k] > 0n ? cur[k] - 1n : 0n], [2, cur[k] + 1n], [2, max[k]], [1, max[k] + 1n], [1, r.below(max[k] + 1n)]]);
    return [{ eNewPerDayUsd: f("eNew"), ePayeePerDayUsd: f("ePayee"), eSwapPerDayUsd: f("eSwap"), eBorrowMaxUsd: f("eBorrow"), dailyTotalUsd: f("total") }];
  },
  cancel: (run, r, A) => { const mine = [...run.st.held.values()].filter((h) => h.account === A && h.state === 1); return [mine.length && r.chance(0.85) ? r.pick(mine).id : BigInt(r.int(0, 60))]; },
  invalidateNonces: (run, r) => [BigInt(r.int(0, 5000)), r.pick([0n, 1n, MAXU, BigInt(r.u32())])],
  setSafeAccount: (run, r) => [addrPool(run, r), r.chance(0.9) ? ethers.id("tip" + r.u32()) : ethers.ZeroHash],
  // msg.sender = the would-be safe account: whoever holds an account's wallet key may make it accept anybody (the
  // stolen-consenting-key case: a push into it may then only ADD balances)
  acceptAsSafe: (run, r) => [r.pick([run.A.N0.address, run.A.N1.address, run.A.N2.address, run.A.T.address, addrPool(run, r)]), r.chance(0.85)],
  swap: (run, r, A, mode) => {
    const p = poolPick(run, r); const buyX = r.chance(0.5);
    const q = run.snap.pools[p];
    const a = buyX ? 0 : (q ? q.x : 1);
    let amount;
    if (q && r.chance(0.3)) { const rin = buyX ? q.cu : q.cx; amount = r.pick([(rin * 200n) / 10_000n, (rin * 200n) / 10_000n + 1n, (rin * 1_000n) / 10_000n, (rin * 1_000n) / 10_000n + 1n]); } else amount = amt(run, r, A, a, mode, "swap");
    return [p, buyX, amount, r.wpick([[8, 0n], [1, MAXU], [1, 1n]])];
  },
  addLiquidity: (run, r, A) => {
    const p = poolPick(run, r); const q = run.snap.pools[p];
    const x = q ? q.x : 1;
    const maxX = amt(run, r, A, x);
    const maxU = q && q.cx > 0n && r.chance(0.7) ? (maxX * q.cu) / q.cx + 1n : amt(run, r, A, 0);
    return [p, maxX, maxU, r.wpick([[8, 0n], [1, MAXU]])];
  },
  removeLiquidity: (run, r, A) => {
    const p = poolPick(run, r); const h = run.snap.hold[A]; const lp = h && p < h.lp.length ? h.lp[p] : 0n;
    return [p, amountPick(r, { bal: lp, dec: 0 }), 0n, r.wpick([[8, 0n], [1, MAXU]])];
  },
  zapIn: (run, r, A) => { const p = poolPick(run, r); const fromX = r.chance(0.5); const q = run.snap.pools[p]; return [p, fromX, amt(run, r, A, fromX ? (q ? q.x : 1) : 0), 0n]; },
  borrow: (run, r, A) => {
    const a = r.wpick([[6, 0], [3, 1], [1, 2], [1, 3], [1, 7]]);
    const d = run.snap.detail[A];
    const lim = d ? d.limits.eBorrow : 0n;
    const cap = run.cap?.[A] ?? 0n;
    const usd = r.chance(0.6) && cap > 0n ? (cap * BigInt(r.pick([10, 30, 50, 80, 95, 99, 100]))) / 100n : r.pick([50n * U, 50n * U - 1n, 50n * U + 1n, lim, lim + 1n, lim > 0n ? lim - 1n : 0n, 1_000n * U, 250n * U, cap, cap + 1n]);
    const ph = pHiOf(run, a);
    return [a, a === 0 || ph === 0n ? usd : (usd * WAD) / ph];
  },
  setCollateral: (run, r) => [r.chance(0.7) ? [r.wpick([[4, 0], [4, 1], [1, 2], [2, 3], [1, 7]]), false] : [r.wpick([[5, 0], [1, 1], [1, 2], [1, 6]]), true], r.chance(0.6)],
  repay: (run, r, A) => { const a = r.wpick([[6, 0], [3, 1], [1, 2], [1, 3]]); return [a, r.pick([MAXU, debtOf(run, A, a), debtOf(run, A, a) + 1n, 1n, 0n, balOf(run, A, a), (debtOf(run, A, a) * BigInt(r.int(1, 99))) / 100n])]; },
  setAutoRepay: (run, r) => [r.chance(0.5)],
  liquidate: (run, r) => {
    const tgt = r.wpick([[4, run.A.B0.address], [4, run.A.B1.address], [3, run.A.V2.address], [3, run.A[run.cfg.victim].address], [2, run.A.N0.address], [2, run.A.N1.address], [1, run.A.T.address], [1, run.A.W0.address]]);
    const coll = r.wpick([[6, [1, false]], [2, [0, true]], [2, [0, false]], [1, [3, false]], [1, [2, true]], [1, [7, false]]]);
    return [tgt, r.wpick([[6, 0], [2, 1], [1, 3]]), coll, r.wpick([[6, MAXU], [2, 1n], [2, 100n * U]])];
  },
  noteKeyChange: (run, r) => [addrPool(run, r)],
};

// later-phase selectors of IKeelAccounts that M3 does not deploy (each must revert PhaseNotDeployed)
const LATER = [
  ["setGuardians(address[],uint8,(uint256,uint64,bytes))", (r, run) => [[run.A.O0.address, run.A.O1.address], 2, EMPTY]],
  ["proposeKeyAdoption(address,bytes,(uint256,uint64,bytes),bytes)", (r, run) => [run.A.V0.address, "0x", EMPTY, "0x"]],
  ["cancelWithPinnedKey(address,uint256,bytes,(uint256,uint64,bytes))", (r, run) => [run.A.V0.address, 1, "0x", EMPTY]],
  ["guardianFreeze(address,uint64)", (r, run) => [run.A.V0.address, 1]],
  ["requestMoney(address,uint8,uint256,bytes32)", (r, run) => [run.A.V0.address, 0, 1, ethers.ZeroHash]],
  ["payRequest(uint256,uint8,(uint256,uint64,bytes))", () => [1, 0, EMPTY]],
  ["setAgent(address,(uint256,uint64,bytes))", (r, run) => [run.A.O0.address, EMPTY]],
  ["removeAgent()", () => []],
  ["agentRepay(address,uint8,uint256)", (r, run) => [run.A.V0.address, 0, 1]],
  ["agentSwapToRepay(address,uint8,bool,uint256,uint256)", (r, run) => [run.A.V0.address, 0, true, 1, 0]],
];

// ------------------------------------------------------------------ module-only selectors attacked from outside

function forbiddenCalls(run, r) {
  const s = run.sys, A = run.A;
  const v = A[run.cfg.victim].address, T = A.T.address;
  const big = 10n ** 24n;
  return [
    [s.ledger, "transferValue", [1, v, T, big]], [s.ledger, "moveShares", [0, v, T, big]], [s.ledger, "toReserve", [0, v, big]],
    [s.ledger, "withdrawTo", [0, v, T, 1n]], [s.ledger, "withdrawSharesTo", [0, v, T, 1n]], [s.ledger, "borrow", [0, T, 1n]],
    [s.ledger, "repay", [0, v, T, 1n]], [s.ledger, "setCollateralBit", [v, 1, true]], [s.ledger, "socialise", [0, A.B1.address]],
    [s.ledger, "movePosition", [v, T]], [s.ledger, "listMarket", [s.fUSD.target, "X"]],
    [s.ledger, "wire", [T, T, T, T, T, T, T]],
    [s.policy, "recordOutflow", [v, T, 1n, 1, 1, false]], [s.policy, "recordSwap", [v, 0n, 0n, 1]], [s.policy, "adjustEDebt", [v, 1n, 0n]],
    [s.policy, "useECancel", [v]], [s.policy, "queuePayee", [v, T, ethers.ZeroHash]], [s.policy, "removePayee", [v, T]],
    [s.policy, "setLimits", [v, { eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 0n, eSwapPerDayUsd: 0n, eBorrowMaxUsd: 10n ** 12n, dailyTotalUsd: 0n }, false]],
    [s.policy, "queue", [v, 1, "0x", 0]], [s.policy, "setEscrow", [1, 0, 1n]], [s.policy, "consume", [1, "0x"]], [s.policy, "cancel", [1, 2]],
    [s.policy, "setSafe", [v, T, ethers.id("t")]], [s.policy, "consumeSheet", [v, ethers.id("t")]], [s.policy, "clearOnMove", [v]],
    [s.policy, "setAutoRepay", [v, true]], [s.policy, "setAgent", [v, T]], [s.policy, "wire", [T, T, T]],
    [s.pools, "swap", [v, 0, true, 1n, 0n, 1]], [s.pools, "addLiquidity", [v, 0, 1n, 1n, 0n, 1]], [s.pools, "addLiquidityEx", [v, 0, 1n, 1n, 0n, 1]],
    [s.pools, "removeLiquidity", [v, 0, 1n, 0n, 0n, 1]], [s.pools, "moveLP", [v, T]], [s.pools, "liquidationSale", [v, 0, true, 1n, 0n]],
    [s.pools, "liquidationUnwind", [v, 0, 1n]], [s.pools, "transferLP", [0, v, T, 1n]], [s.pools, "onLoss", [0]], [s.pools, "listPool", [0]], [s.pools, "wire", [T, T]],
    [s.credit, "borrow", [v, 0, 1n, 2]], [s.credit, "setCollateral", [v, [1, false], true, 2]], [s.credit, "requireHealthAfter", [v, 0n]],
    [s.credit, "liquidate", [T, v, 0, [1, false], MAXU]], [s.credit, "repayFor", [v, 0, 1n]], [s.credit, "wire", [T]],
    [s.desk, "createClaimable", [v, T, 0, 1n, 1n]], [s.desk, "createLink", [v, 0, 1n, 1n, ethers.id("x")]], [s.desk, "cancelBySender", [v, 1n]],
    [s.desk, "createRequest", [T, v, 0, 1n, ethers.ZeroHash]], [s.desk, "settleRequest", [v, 1n, 1n]],
    ...deletedParamsCalls(s, T), [s.ledger, "seal", []],
    [s.ext, "swap", [0, true, 1n, 0n, EMPTY]], [s.ext, "borrow", [0, 1n, EMPTY]], [s.ext, "repay", [0, 1n]],
  ];
}
/** The deleted KeelParams setters, sent by selector to the deployed KeelParams (it has none of them: every call fails). */
const OLD_PARAMS = new ethers.Interface([
  "function setMarketParams(uint8,(uint16,uint16,uint32,uint16,uint16,uint16,uint16,uint16,uint16,bool,bool))", "function setPoolParams(uint8,(uint16,uint16,uint16,uint16))",
  "function setDefaultLimits((uint128,uint128,uint128,uint128,uint128))", "function listAsset(address,string,(uint16,uint16,uint32,uint16,uint16,uint16,uint16,uint16,uint16,bool,bool),(uint16,uint16,uint16,uint16))",
  "function setPause(uint8,uint64,uint8)", "function setBrake(uint8,uint64,uint256,uint64)", "function setPools(address)", "function wire(address,address,address,address)",
]);
function deletedParamsCalls(s, T) {
  const P = { target: s.params.target, interface: OLD_PARAMS };
  return [
    [P, "setMarketParams", [1, Object.values(PARAMS_FETH)]], [P, "setPoolParams", [0, [100, 33, 7000, 8000]]], [P, "setDefaultLimits", [[500n * U, 0n, 0n, 0n, 0n]]],
    [P, "listAsset", [s.fUSD.target, "fETH", Object.values(PARAMS_FETH), [30, 5, 6000, 7000]]], [P, "setPause", [1, 1n, 0]], [P, "setBrake", [1, 1n, 1n, 1n]],
    [P, "setPools", [T]], [P, "wire", [T, T, T, T]],
  ];
}

/** Every entry point the deployer ever had (listing, the one-shot wires, the seal) plus the deleted KeelParams setters. */
function deployerCalls(run, r) {
  const s = run.sys, A = run.A;
  const D = s.deployer.address, T = A.T.address;
  const tok = r.pick([s.fUSD.target, s.fETH.target, s.fBTC.target, s.wqor.target]);
  return [
    [s.ledger, "listMarket", [tok, r.pick(["fX", "fUSD", "NEW"])]], [s.pools, "listPool", [r.int(0, 4)]], [s.ledger, "seal", []],
    [s.ledger, "wire", [D, D, D, D, D, D, D]], [s.policy, "wire", [D, D, D]], [s.pools, "wire", [D, D]], [s.credit, "wire", [D]],
    ...deletedParamsCalls(s, T),
  ];
}
const PARAMS_FETH = { r1Bps: 400, uStarBps: 7000, r2Bps: 15000, reserveFactorBps: 1000, cfBps: 6000, ltBps: 7000, ceilingBps: 1000, borrowCapUBps: 9500, bufferBps: 1000, collateralEnabled: true, borrowEnabled: true };

// ------------------------------------------------------------------ whale macro (sybil strong-key swaps, fixture_m3 style)

async function lightPool(run, p) {
  const s = run.sys.pools;
  if (p >= Number(await s.poolCount())) return null;
  const st = await s.pool(p);
  if (st.lpTotal === 0n || st.curveX === 0n) return { cx: 0n };
  const o = await s.oracle(p), e = await s.oracleExt(p);
  return { cx: st.curveX, cu: st.curveU, low24: o.low24Wad, high24: o.high24Wad, floor: e.floorWad, peak: e.peakWad, time: Number((await run.eng.latest()).t) };
}
async function quote(run, p, buyX, a, q) {
  const inEff = (a * 9970n) / 10000n;
  if (buyX) { const out = (q.cx * inEff) / (q.cu + inEff); const lo = q.floor < q.low24 ? q.floor : q.low24; const v = (out * lo) / WAD; return a > v ? a - v : 0n; }
  const out = (q.cu * inEff) / (q.cx + inEff); const hi = q.peak > q.high24 ? q.peak : q.high24; const v = (a * hi) / WAD; return v > out ? v - out : 0n;
}
function amountToSpot(x, y, targetWad, buyX) {
  const spot = (xx, yy) => (yy * WAD) / xx;
  const after = (m) => { const inEff = (m * 9970n) / 10000n; const toPool = m - (m * 5n) / 10000n; if (buyX) { const out = (x * inEff) / (y + inEff); return spot(x - out, y + toPool); } const out = (y * inEff) / (x + inEff); return spot(x + toPool, y - out); };
  let lo = 0n, hi = buyX ? y * 1000n : x * 1000n;
  for (let i = 0; i < 300 && lo + 1n < hi; i++) { const mid = (lo + hi) / 2n; const s = after(mid); if (buyX ? s >= targetWad : s <= targetWad) hi = mid; else lo = mid; }
  return hi;
}
/** Push pool p to targetWad (within 0.3%) with sybil strong-key swaps (each <= 9.9% depth, anchor loss within qStranger). */
async function whalePush(run, r, p, targetWad, maxSwaps = 60) {
  let n = 0;
  for (let g = 0; g < maxSwaps; g++) {
    const q = await lightPool(run, p);
    if (!q || q.cx === 0n) return n;
    const cur = (q.cu * WAD) / q.cx;
    const d = cur > targetWad ? cur - targetWad : targetWad - cur;
    if (d * 1000n <= targetWad * 3n) return n;
    const buyX = targetWad > cur;
    let a = amountToSpot(q.cx, q.cu, targetWad, buyX);
    const cap = ((buyX ? q.cu : q.cx) * 99n) / 1000n;
    if (a > cap) a = cap;
    if (a === 0n) return n;
    const ys = Object.keys(run.A).filter((k) => /^Y\d+$/.test(k));
    let who = null;
    for (const y of ys) { const used = run.ySpent?.[y]; if (used && used.t > q.time - DAY && used.v >= 900n * U) continue; who = y; break; }
    if (!who) return n;
    const left = 950n * U - (run.ySpent?.[who] && run.ySpent[who].t > q.time - DAY ? run.ySpent[who].v : 0n);
    for (let k = 0; k < 60; k++) { const loss = await quote(run, p, buyX, a, q); if (loss <= left) break; a = (a * 2n) / 3n; }
    const loss = await quote(run, p, buyX, a, q);
    const Y = run.A[who];
    const s = await run.eng.signFor(Y.address, "swap", [p, buyX, a, 0n, null]);
    const res = await run.eng.send(Y.wallet, run.sys.accounts.target, s.data, { gasLimit: 4_000_000 });
    run.ySpent = run.ySpent ?? {};
    const prev = run.ySpent[who] && run.ySpent[who].t > q.time - DAY ? run.ySpent[who] : { t: q.time, v: 0n };
    run.ySpent[who] = { t: prev.t, v: res.ok ? prev.v + loss : 900n * U };
    if (res.ok) n++;
  }
  return n;
}

// ------------------------------------------------------------------ (the admin helpers were deleted with AdminQuorum)

module.exports = { pickMode, payeeOf, ACCT, LATER, asAccount, forbiddenCalls, deployerCalls, whalePush, addrPool, assetPick, poolPick, amt, balOf, debtOf, pHiOf, poolOfAsset, NSYM };
