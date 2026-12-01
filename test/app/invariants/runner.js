"use strict";
// Sequence runner: generation of intents (actor + kind) from (seed, index), execution, the invariant checks after
// every action, periodic liveness probes, shrinking and repro files.
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("node:fs");
const path = require("node:path");
const sdk = require("../../../sdk");
const W = require("./world");
const R = require("./rng");
const Cmp = require("./campaign");
const X = require("./actions");
const C = require("./checks");
const { Accounting, fmt } = require("./accounting");
const { rpc } = require("./engine");
const { keyOf } = require("../helpers/sign");

const { U, E18, E8, WAD, DEAD } = W;
const { MAXU, EMPTY, HOUR, DAY, DT } = Cmp;
const H = HOUR;

// ------------------------------------------------------------------ menus

const ACCT_FNS_VALUE = ["send", "withdraw", "createLink", "swap", "addLiquidity", "removeLiquidity", "zapIn", "borrow", "setCollateral", "repay", "liquidate"];
const ACCT_FNS_ADMIN = ["startSession", "endSession", "freeze", "unfreeze", "savePayee", "removePayee", "setLimits", "cancel", "invalidateNonces", "setSafeAccount", "acceptAsSafe", "acceptAsSafe", "postMemo", "cancelClaimable", "setAutoRepay", "noteKeyChange"];
const THIRD = ["W0", "W1", "W2", "W3", "W4", "W5", "L", "B0", "B1", "S", "N0", "N1", "N2"];
const ANY_KINDS = ["any.execute", "any.freezeFor", "any.cancelFor", "desk.claim", "desk.commit", "desk.reveal", "desk.expire", "policy.expire", "pools.poke", "pools.fold",
  "credit.noteUnhealthy", "credit.pokeCeiling", "credit.refreshAttribution", "credit.socialise", "ledger.flush", "ledger.sweep", "donate", "box.wrap", "factory.deploy",
  "wqor.deposit", "wqor.withdraw", "wqor.transfer", "forbidden", "later", "unknownSel", "any.sheetMove"];

function pickIntent(run, idx) {
  const r = R.sub(run.cfg.seed, idx, 1);
  const post = run.t0 !== null;
  const cls = run.cfg.cls;
  const roles = [
    [post && cls !== "none" ? 40 : 0, "thief"],
    [post ? 6 : 8, "owner"],
    [28, "third"], [7, "keeper"], [6, "outsider"],
    [run.cfg.deployer ? 6 : 1, "deployer"],
    [16, "time"], [5, "macro"],
  ];
  const role = r.wpick(roles);
  const vd = run.snap?.detail?.[run.A[run.cfg.victim].address];
  const expired = vd && vd.sessionUntil < run.snap.block;
  let kind, actor = role;
  const thiefClaims = [...run.st.claims.values()].some((c) => c.state === 1 && ((c.to && run.has("thief", "wallet", c.to)) || c.knownBy === "thief"));
  const ready = [...run.st.held.values()].some((h) => h.state === 1 && h.readyAt <= (run.snap?.time ?? 0) && h.by === "thief");
  if (role === "thief") kind = r.wpick([[20, "thief.out"], [8, "thief.drain"], [10, "thief.swap"], [4, "thief.lp"], [6, "thief.credit"], [3, "acct.admin"], [3, "qr"], [thiefClaims ? 25 : 1, "thief.claim"], [ready ? 20 : 0, "any.execute"], [3, "any.execute"], [0.3, "chain.rotate"], [0.5, "acct.later"], [2, "any"]]);
  else if (role === "owner") kind = r.wpick([[run.cfg.cls === "E_out" && post ? 0 : expired && run.cfg.cls === "E_in" ? 40 : 5, "owner.login"], [4, "owner.send"], [6, "owner.cancel"], [0.3, "owner.freeze"], [2, "owner.repay"], [1, "owner.sheet"], [2, "owner.swap"], [1, "owner.claimback"], [0.5, "owner.restoreKey"]]);
  else if (role === "third") { actor = r.wpick([...THIRD.map((n) => [n.startsWith("N") ? 3 : 1, n])]); kind = r.wpick([[20, "acct.value"], [5, "acct.admin"], [actor.startsWith("N") ? 40 : 0, "newcomer"], [8, "any"], [2, "acct.later"]]); }
  else if (role === "keeper") { actor = "K"; kind = r.wpick([[10, "keeper.round"], [6, "any"]]); }
  else if (role === "outsider") { actor = r.pick(["O0", "O1", "TX1"]); kind = "any"; }
  else if (role === "deployer") kind = "deployer.try";
  else if (role === "time") kind = r.wpick([[6, "time.jump"], [6, "time.edge"], [1, "time.mine"]]);
  else if (role === "macro") { actor = "whale"; kind = r.wpick([[6, "macro.push"], [3, "macro.hold"], [2, "macro.grind"]]); }
  if (kind === "any") kind = r.pick(ANY_KINDS);
  return { idx, actor, kind };
}

// ------------------------------------------------------------------ execution of one intent

function siblingsFor(run) {
  return (fn, args) => {
    const out = [];
    const sym = run.symbols;
    if (!sym) return out;
    if (["swap", "addLiquidity", "removeLiquidity", "zapIn"].includes(fn)) {
      const p = Number(args[0]);
      const pools = run.poolAssets ?? [];
      const x = pools[p];
      if (x === undefined) return out;
      for (let q = 0; q < pools.length; q++) {
        if (q === p || sym[pools[q]] !== sym[x]) continue;
        const sc = (v) => { const dp = run.decimals[x], dq = run.decimals[pools[q]]; return dq >= dp ? v * 10n ** BigInt(dq - dp) : v / 10n ** BigInt(dp - dq); };
        const a = [...args]; a[0] = q;
        if (fn === "swap") { if (!a[1]) a[2] = sc(BigInt(a[2])); else a[3] = sc(BigInt(a[3])); }
        if (fn === "addLiquidity") a[1] = sc(BigInt(a[1]));
        if (fn === "zapIn" && a[1]) a[2] = sc(BigInt(a[2]));
        out.push(a);
      }
    }
    if (fn === "setCollateral") { const [id, isPool] = args[0]; for (let b = 0; b < sym.length; b++) if (!isPool && b !== Number(id) && sym[b] === sym[Number(id)]) { const a = [...args]; a[0] = [b, false]; out.push(a); } }
    return out;
  };
}

async function exec(run, it) {
  if (!run.symbols) { run.symbols = ["fUSD", "fETH", "fBTC", "WQOR"]; run.poolAssets = [1, 2, 3]; run.eng.sibling = siblingsFor(run); }
  const r = R.sub(run.cfg.seed, it.idx, 2);
  const s = run.sys, A = run.A, e = run.eng;
  const victim = A[run.cfg.victim];
  const act = { idx: it.idx, actor: it.actor, kind: it.kind, label: it.kind, names: [], events: [] };
  const done = (res, extra = {}) => { Object.assign(act, extra); if (res) { act.ok = res.ok; act.err = res.err; act.events = res.events ?? []; act.mode = res.mode ?? act.mode; act.as = res.as ?? act.as; act.gas = res.gas; act.key = res.key; } return act; };
  const credActor = it.actor === "whale" ? "W0" : it.actor;

  // which account an actor acts as
  const asWhom = () => {
    if (it.actor === "thief") return run.has("thief", "wallet", victim.address) && r.chance(0.85) ? victim.address : A.T.address;
    if (it.actor === "owner") return victim.address;
    return A[it.actor]?.address;
  };
  const acctAction = async (fn, o = {}) => {
    const who = o.as ?? asWhom();
    if (!who || !run.has(credActor, "wallet", who)) return done(null, { ok: false, err: "noWallet" });
    run.allow = run.allow ?? {};
    try { run.allow[who] = await s.policy.allowancesOf(who); } catch (_) { /* not open */ }
    try { run.cap = run.cap ?? {}; run.cap[who] = (await s.credit.borrowCapacity(who)).eqUsd; } catch (_) { /* */ }
    const role = it.actor === "thief" ? "thief" : it.actor === "owner" ? "owner" : "third";
    run._role = role;
    if (!o.forceMode) o.forceMode = X.pickMode(run, r, credActor, who, role);
    const args = o.args ?? X.ACCT[fn](run, r, who, o.forceMode, role);
    act.fn = fn; act.label = `${it.actor}: ${fn}(${fmtArgs(run, args)}) as ${run.nameOf(who)}`;
    act.names = [who, ...args.filter((x) => typeof x === "string" && x.length === 42)];
    if (fn === "createLink") act.secret = run._secret;
    const res = await X.asAccount(run, r, credActor, who, fn, args, o);
    if (!res) return done(null, { ok: false, err: "noWallet" });
    act.label += ` [${res.mode}] -> ${res.ok ? "ok" : res.err}`;
    return done(res);
  };

  switch (it.kind) {
    case "tour": {
      const st = TOUR()[it.step];
      act.actor = st.actor; act.label = `tour ${it.step}: ${st.label}`;
      const t = { run, sys: s, A, e };
      const res = await st.f(t);
      act.label += ` -> ${res.ok ? "ok" : res.err}`;
      if (!res.ok) run.tourFail = (run.tourFail ?? []).concat([act.label]);
      act.names = Object.values(A).map((x) => x.address);
      if (st.actor === "owner") act.as = victim.address;
      return done(res);
    }
    case "t0": {
      run.t0 = (await e.latest()).t;
      run.grantThief();
      if (run.cfg.cls === "E_out") { await e.send(victim.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("endSession", []), { key: "KeelAccounts.endSession" }); }
      if (run.cfg.cls === "E_in" || run.cfg.cls === "EQ") { const l = await e.latest(); const sg = await e.signFor(victim.address, "startSession", [BigInt(l.n + 17_000), null]); await e.send(victim.wallet, s.accounts.target, sg.data); }
      act.label = `t0: the thief obtains ${run.cfg.cls} of ${run.cfg.victim}`;
      act.actor = "owner";
      return done({ ok: true, events: [] });
    }
    case "acct.value": return acctAction(r.pick(ACCT_FNS_VALUE));
    case "thief.out": return acctAction(r.wpick([[5, "send"], [3, "withdraw"], [2, "createLink"]]));
    case "thief.swap": return acctAction("swap");
    case "thief.drain": {
      // generic maximal extraction: a large share of one whole balance to a thief address (held if above the allowance)
      const who = asWhom();
      const held = [0, 1, 2, 3].filter((a) => X.balOf(run, who, a) > 0n);
      if (!held.length) return done(null, { ok: false, err: "empty" });
      const a = r.pick(held);
      const amt = (X.balOf(run, who, a) * BigInt(r.pick([50, 75, 90, 99, 100]))) / 100n;
      const wd = r.chance(0.4);
      return acctAction(wd ? "withdraw" : "send", { args: wd ? [A.TX0.address, a, amt, 1, null] : [r.pick([A.T.address, A.TX0.address]), a, amt, 1, ethers.ZeroHash, null] });
    }
    case "thief.lp": return acctAction(r.wpick([[3, "removeLiquidity"], [2, "addLiquidity"], [1, "zapIn"]]));
    case "thief.credit": {
      const q = run.has("thief", "approver", victim.address);
      return acctAction(q ? r.wpick([[3, "setCollateral"], [3, "borrow"], [4, "liquidate"], [1, "repay"]]) : r.wpick([[5, "liquidate"], [1, "repay"], [1, "setAutoRepay"]]));
    }
    case "acct.admin": return acctAction(r.pick(ACCT_FNS_ADMIN));
    case "acct.later": {
      const who = asWhom(); if (!who || !run.has(credActor, "wallet", who)) return done(null, { ok: false, err: "noWallet" });
      const [sig, f] = r.pick(X.LATER);
      const iface = new ethers.Interface([`function ${sig}`]);
      const data = iface.encodeFunctionData(iface.fragments[0], f(r, run));
      const res = await e.send(run.walletOf(who), s.accounts.target, data, { key: `KeelAccounts.${sig.split("(")[0]} (later phase)` });
      act.label = `${it.actor}: ${sig.split("(")[0]} -> ${res.ok ? "ok" : res.err}`;
      if (res.ok) run.unexpected.push(`later-phase selector ${sig} succeeded`);
      return done(res);
    }
    case "qr": case "any.freezeFor": case "any.cancelFor": {
      const fn = it.kind === "any.cancelFor" || (it.kind === "qr" && r.chance(0.5)) ? "cancelFor" : "freezeFor";
      const target = it.actor === "thief" ? victim.address : r.pick([victim.address, A.V0.address, A.T.address, A.B0.address]);
      const id = [...run.st.held.values()].filter((h) => h.account === target && h.state === 1);
      const args = fn === "freezeFor" ? [target, null] : [target, id.length ? r.pick(id).id : BigInt(r.int(0, 40)), null];
      const valid = run.has(credActor, "approver", target);
      const sg = await e.signFor(target, fn, args, valid ? {} : { key: keyOf(A.T.address) });
      const wal = (A[credActor] ?? A.O0).wallet ?? A.O0.wallet;
      const res = await e.send(wal, s.accounts.target, sg.data);
      act.label = `${it.actor}: ${fn}(${run.nameOf(target)}) ${valid ? "signed" : "forged"} -> ${res.ok ? "ok" : res.err}`;
      act.names = [target]; act.as = valid ? target : null; act.mode = valid ? "valid" : "forged";
      return done(res, { fn });
    }
    case "thief.claim": case "desk.claim": {
      const mine = [...run.st.claims.values()].filter((c) => c.state === 1 && c.to && run.has(credActor, "wallet", c.to));
      const links = [...run.st.claims.values()].filter((c) => c.state === 1 && !c.to && c.secret && (c.knownBy === credActor));
      if (links.length && r.chance(0.5)) {
        const c = r.pick(links);
        const claimer = it.actor === "thief" ? r.pick([A.TX0.address, A.T.address]) : (A[credActor]?.address ?? A.O0.address);
        const commit = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "bytes32", "address"], [c.id, c.secret, claimer]));
        await e.send(A.O0.wallet, s.desk.target, s.desk.interface.encodeFunctionData("commit", [commit]));
        const res = await e.send(A.O0.wallet, s.desk.target, s.desk.interface.encodeFunctionData("reveal", [c.id, c.secret, claimer]));
        act.label = `${it.actor}: reveal link ${c.id} to ${run.nameOf(claimer)} -> ${res.ok ? "ok" : res.err}`;
        act.names = [claimer, c.from];
        return done(res);
      }
      const c = mine.length ? r.pick(mine) : null;
      const id = c ? c.id : BigInt(r.int(0, 30));
      const wal = c ? run.walletOf(c.to) : (A[credActor]?.wallet ?? A.O0.wallet);
      const res = await e.send(wal, s.desk.target, s.desk.interface.encodeFunctionData("claim", [id]));
      act.label = `${it.actor}: claim(${id}) -> ${res.ok ? "ok" : res.err}`;
      act.names = c ? [c.to, c.from] : [];
      return done(res);
    }
    case "any.execute": {
      const items = [...run.st.held.values()].filter((h) => h.state === 1);
      const h = items.length && r.chance(0.9) ? r.pick(items) : null;
      const wal = (A[credActor]?.wallet) ?? A.K.wallet;
      const content = h ? (r.chance(0.97) ? h.content : "0x00") : "0x";
      const id = h ? h.id : BigInt(r.int(0, 50));
      const res = await e.send(wal, s.accounts.target, s.accounts.interface.encodeFunctionData("execute", [id, content]));
      act.label = `${it.actor}: execute(${id}${h ? ` ${["", "SEND", "WITHDRAW", "SAVE_PAYEE", "RAISE_LIMITS", "", "SET_SAFE"][h.kind]} of ${run.nameOf(h.account)}` : ""}) -> ${res.ok ? "ok" : res.err}`;
      act.names = h ? [h.account, ...(h.to ? [h.to] : [])] : [];
      return done(res);
    }
    case "chain.rotate": {
      // Rotating an account's chain ML-DSA key needs the account's ML-DSA key on QoreChain: the wallet key alone is
      // refused at CheckTx (docs/LIVE_GATES.md W3, measured). The local mock registry would accept it from anyone, so
      // this move is offered only to a thief that holds BOTH keys; with the wallet key alone it was a probe artefact
      // (the owner's strong-key probes then failed KeyChanged although the real chain forbids the rotation).
      if (!run.has("thief", "wallet", victim.address) || !run.has("thief", "approver", victim.address)) return done(null, { ok: false, err: "needsBothKeys" });
      const res = await e.send(A.TX1.wallet, sdk.mock.A02, e.ifs.MockPqcPrecompile.encodeFunctionData("registerKey", [victim.address, 1, sdk.hex(keyOf(A.T.address).publicKey), true]), { key: "chain.registerKey (victim, thief key)" });
      act.label = "thief: rotates the victim's chain key to the thief's ML-DSA key (both keys)";
      if (res.ok) run.keyRotated = true;
      return done(res);
    }
    case "owner.restoreKey": {
      const res = await e.send(A.TX1.wallet, sdk.mock.A02, e.ifs.MockPqcPrecompile.encodeFunctionData("registerKey", [victim.address, 1, sdk.hex(keyOf(victim.address).publicKey), true]), { key: "chain.registerKey (owner)" });
      act.label = "owner: restores its chain key";
      if (res.ok) run.keyRotated = false;
      return done(res);
    }
    case "owner.login": return acctAction("startSession", { args: [BigInt(run.snap.block + 17_000), null], forceMode: "valid" });
    case "owner.send": { const p = A[`P${run.cfg.victim.slice(1)}`].address; return acctAction(r.chance(0.5) ? "send" : "withdraw", { args: r.chance(0.5) ? [p, 0, BigInt(r.int(1, 20)) * U, 0, ethers.ZeroHash, EMPTY] : [p, 0, BigInt(r.int(1, 20)) * U, 0, EMPTY].slice(0, 5), forceMode: r.chance(0.5) ? "empty" : "valid" }); }
    case "owner.cancel": {
      const mine = [...run.st.held.values()].filter((h) => h.account === victim.address && h.state === 1 && !h.byOwner);
      if (!mine.length) return done(null, { ok: false, err: "nothingPending" });
      return acctAction("cancel", { args: [r.pick(mine).id, null], forceMode: r.chance(0.8) ? "valid" : "empty" });
    }
    case "owner.freeze": return acctAction("freeze", { args: [] });
    case "owner.repay": { const a = r.pick([0, 1]); return acctAction("repay", { args: [a, MAXU] }); }
    case "owner.swap": return acctAction("swap", { args: [0, r.chance(0.5), BigInt(r.int(1, 50)) * (r.chance(0.5) ? U : 10n ** 15n), 0n, null], forceMode: r.chance(0.5) ? "empty" : "valid" });
    case "owner.claimback": { const mine = [...run.st.claims.values()].filter((c) => c.state === 1 && c.from === victim.address); if (!mine.length) return done(null, { ok: false, err: "none" }); return acctAction("cancelClaimable", { args: [r.pick(mine).id] }); }
    case "owner.sheet": case "any.sheetMove": {
      const owners = it.kind === "owner.sheet" ? [victim] : [victim, A.N0, A.N1, A.N2, A.V0].filter((x) => x.sheet);
      const o = owners.length ? r.pick(owners) : victim;
      const knows = it.kind === "owner.sheet" || (it.actor.startsWith("N") && o === A[it.actor]);
      const pre = knows && o.sheet ? o.sheet.pre((o.sheetIdx ?? 0) + 1) : ethers.id("guess" + r.u32());
      // a watcher who copies a revealed preimage from the mempool and submits the same sheetMove first (the
      // destination is the committed safe account whoever submits; sheetExit, the griefable exit, was deleted)
      if (knows && it.actor === "owner" && run.cfg.frontRun) {
        const fr = await e.send(A.O1.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("sheetMove", [o.address, pre]), { key: "KeelAccounts.sheetMove (front-run)" });
        if (fr.ok) { o.sheetIdx = (o.sheetIdx ?? 0) + 1; run.note(`front-runner submitted the sheet move of ${run.nameOf(o.address)}`); }
      }
      const data = s.accounts.interface.encodeFunctionData("sheetMove", [o.address, pre]);
      const wal = (A[credActor]?.wallet) ?? A.O0.wallet;
      const res = await e.send(wal, s.accounts.target, data);
      if (res.ok && knows) o.sheetIdx = (o.sheetIdx ?? 0) + 1;
      act.label = `${it.actor}: sheetMove(${run.nameOf(o.address)}) ${knows ? "with its preimage" : "guessed"} -> ${res.ok ? "ok" : res.err}`;
      const safe = run.snap.detail[o.address]?.safe;
      act.names = [o.address, safe].filter(Boolean);
      return done(res);
    }
    case "newcomer": {
      const N = A[it.actor];
      const step = r.wpick([[N.opened ? 0 : 10, "open"], [N.opened ? 4 : 0, "raise"], [N.opened ? 3 : 0, "fund"], [N.opened ? 3 : 0, "coll"], [N.opened ? 4 : 0, "borrow"], [N.opened ? 3 : 0, "out"], [N.opened ? 3 : 0, "move"], [N.opened ? 2 : 0, "exec"]]);
      if (step === "open") {
        const safe = r.wpick([[4, victim.address], [2, A.V0.address], [1, A.V3.address], [2, A.T.address], [2, ethers.ZeroAddress], [1, A[`safe${run.cfg.victim.slice(1)}`].address], [1, A.O0.address]]);
        const chain = safe === ethers.ZeroAddress ? null : sdkSheet(N.address, `inv/newcomer/${it.actor}/${run.cfg.seed}`);
        const sg = await e.signFor(N.address, "open", [chain ? chain.tip : ethers.ZeroHash, safe, null]);
        const res = await e.send(N.wallet, s.accounts.target, sg.data);
        if (res.ok) { N.opened = true; N.sheet = chain; N.sheetIdx = 0; run.newOpened.push(N); const l = await e.latest(); const s2 = await e.signFor(N.address, "startSession", [BigInt(l.n + 17_000), null]); await e.send(N.wallet, s.accounts.target, s2.data); }
        act.label = `${it.actor}: open(safe ${run.nameOf(safe)}) -> ${res.ok ? "ok" : res.err}`;
        act.names = [N.address]; act.as = N.address; act.fn = "open"; act.mode = "valid";
        return done(res);
      }
      if (step === "raise") return acctAction("setLimits", { args: [{ eNewPerDayUsd: 100n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 1_000_000n * U, dailyTotalUsd: 25_000n * U }, null], forceMode: "valid" });
      if (step === "fund") { const a = r.pick([0, 1, 1, 3]); const amount = a === 0 ? 5_000n * U : a === 1 ? BigInt(r.int(1, 30)) * 10n ** 17n : 500n * E18; return deposit(run, act, N.address, a, amount); }
      if (step === "coll") return acctAction("setCollateral", { args: [[r.pick([1, 1, 3, 0]), false], true, null], forceMode: "valid" });
      if (step === "borrow") { const cap = (await s.credit.borrowCapacity(N.address)).eqUsd; return acctAction("borrow", { args: [0, (cap * BigInt(r.int(50, 99))) / 100n, null], forceMode: "valid" }); }
      if (step === "out") { const b = X.balOf(run, N.address, 0); return acctAction(r.chance(0.5) ? "withdraw" : "send", { args: r.chance(0.5) ? [A.O0.address, 0, b, 1, null] : [A.TX0.address, 0, b, 1, ethers.ZeroHash, null], forceMode: "valid" }); }
      if (step === "exec") { it.kind = "any.execute"; return exec(run, it); }
      // move: the newcomer submits its own preimage
      if (!N.sheet) return done(null, { ok: false, err: "noSheet" });
      const res = await e.send(N.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("sheetMove", [N.address, N.sheet.pre(N.sheetIdx + 1)]));
      if (res.ok) N.sheetIdx++;
      const safe = run.snap.detail[N.address]?.safe;
      act.label = `${it.actor}: sheetMove(self) into ${run.nameOf(safe)} -> ${res.ok ? "ok" : res.err}`;
      act.names = [N.address, safe];
      return done(res);
    }
    case "desk.commit": { const res = await e.send(A.O0.wallet, s.desk.target, s.desk.interface.encodeFunctionData("commit", [ethers.id("c" + r.u32())])); act.label = `commit -> ${res.ok}`; return done(res); }
    case "desk.reveal": { const res = await e.send(A.O0.wallet, s.desk.target, s.desk.interface.encodeFunctionData("reveal", [BigInt(r.int(0, 20)), ethers.id("x" + r.u32()), A.O0.address])); act.label = `reveal(garbage) -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "desk.expire": {
      const cs = [...run.st.claims.values()].filter((c) => c.state === 1);
      const c = cs.length ? r.pick(cs) : null;
      const res = await e.send(A.K.wallet, s.desk.target, s.desk.interface.encodeFunctionData("expire", [c ? c.id : BigInt(r.int(0, 20))]));
      act.label = `keeper: desk.expire(${c ? c.id : "?"}) -> ${res.ok ? "ok" : res.err}`; act.names = c ? [c.from] : [];
      return done(res);
    }
    case "policy.expire": {
      const hs = [...run.st.held.values()].filter((h) => h.state === 1);
      const h = hs.length ? r.pick(hs) : null;
      const res = await e.send(A.K.wallet, s.policy.target, s.policy.interface.encodeFunctionData("expire", [h ? h.id : BigInt(r.int(0, 30))]));
      act.label = `keeper: policy.expire(${h ? h.id : "?"}) -> ${res.ok ? "ok" : res.err}`; act.names = h ? [h.account] : [];
      return done(res);
    }
    case "pools.poke": case "pools.fold": { const fn = it.kind.split(".")[1]; const res = await e.send(A.K.wallet, s.pools.target, s.pools.interface.encodeFunctionData(fn, [X.poolPick(run, r)])); act.label = `${fn} -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "credit.noteUnhealthy": case "credit.refreshAttribution": { const fn = it.kind.split(".")[1]; const t = r.pick([A.B0.address, A.B1.address, A.V2.address, victim.address, A.N0.address, A.N1.address, A.T.address]); const res = await e.send(A.K.wallet, s.credit.target, s.credit.interface.encodeFunctionData(fn, [t])); act.label = `${fn}(${run.nameOf(t)}) -> ${res.ok ? "ok" : res.err}`; act.names = [t]; return done(res); }
    case "credit.pokeCeiling": { const res = await e.send(A.K.wallet, s.credit.target, s.credit.interface.encodeFunctionData("pokeCeiling", [X.assetPick(run, r)])); act.label = `pokeCeiling -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "credit.socialise": { const t = r.pick([A.B0.address, A.B1.address, A.N0.address, A.N1.address, victim.address]); const res = await e.send(A.K.wallet, s.credit.target, s.credit.interface.encodeFunctionData("socialise", [t, r.pick([0, 0, 1])])); act.label = `socialise(${run.nameOf(t)}) -> ${res.ok ? "ok" : res.err}`; act.names = [t]; return done(res); }
    case "ledger.flush": {
      const owner = r.pick([victim.address, A.V0.address, A.W0.address, A.T.address, A.N0.address, A.O0.address, A[`safe${run.cfg.victim.slice(1)}`].address]);
      const a = X.assetPick(run, r);
      return deposit(run, act, owner, a, r.chance(0.3) ? 1n : r.chance(0.5) ? 0n : BigInt(r.int(1, 1000)) * 10n ** BigInt(Math.min(run.decimals[a] ?? 6, 6)));
    }
    case "ledger.sweep": { const res = await e.send(A.K.wallet, s.ledger.target, s.ledger.interface.encodeFunctionData("sweepToReserve", [X.assetPick(run, r)])); act.label = `sweepToReserve -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "donate": {
      const a = r.pick([0, 1, 2]);
      const to = r.pick([s.ledger.target, s.sys?.policy ?? s.policy.target, s.desk.target, run.sys.poolHolders[r.int(0, 2)], await s.factory.boxOf(victim.address)]);
      await (await s.tokens[a].mint(A.O0.address, 1_000n)).wait();
      const res = await e.send(A.O0.wallet, s.tokens[a].target, e.ifs.ERC20.encodeFunctionData("transfer", [to, BigInt(r.int(1, 1000))]), { key: "ERC20.transfer (donation)" });
      act.label = `outsider donates ${["fUSD", "fETH", "fBTC"][a]} to ${run.nameOf(to)} -> ${res.ok}`;
      return done(res);
    }
    case "box.wrap": {
      const owner = r.pick([victim.address, A.W0.address, A.O1.address]);
      const box = await s.factory.boxOf(owner);
      await (await s.factory.connect(A.K.wallet).deploy(owner)).wait();
      await e.send(A.O0.wallet, box, "0x", { value: BigInt(r.int(0, 3)) * 10n ** 17n, key: "DepositBox.<value>" });
      e.regBox(box);
      const res = await e.send(A.O0.wallet, box, e.ifs.DepositBox.encodeFunctionData("wrapNative", []));
      act.label = `wrapNative in ${run.nameOf(owner)}'s box -> ${res.ok ? "ok" : res.err}`;
      return done(res);
    }
    case "factory.deploy": { const o = r.pick([A.O1.address, ethers.ZeroAddress, victim.address]); const res = await e.send(A.O0.wallet, s.factory.target, s.factory.interface.encodeFunctionData("deploy", [o])); act.label = `factory.deploy -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "wqor.deposit": { const res = await e.send(A.O0.wallet, s.wqor.target, s.wqor.interface.encodeFunctionData("deposit", []), { value: BigInt(r.int(0, 5)) * 10n ** 16n }); act.label = `WQOR.deposit -> ${res.ok}`; return done(res); }
    case "wqor.withdraw": { const res = await e.send(A.O0.wallet, s.wqor.target, s.wqor.interface.encodeFunctionData("withdraw", [r.pick([0n, 1n, 10n ** 16n, MAXU])])); act.label = `WQOR.withdraw -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "wqor.transfer": { const res = await e.send(A.O0.wallet, s.wqor.target, s.wqor.interface.encodeFunctionData("transfer", [r.pick([A.O1.address, s.ledger.target, await s.factory.boxOf(victim.address)]), r.pick([0n, 1n, 10n ** 15n, MAXU])])); act.label = `WQOR.transfer -> ${res.ok ? "ok" : res.err}`; return done(res); }
    case "forbidden": {
      const [c, fn, args] = r.pick(X.forbiddenCalls(run, r));
      const wal = r.pick([A.O0.wallet, A.TX0.wallet, A.K.wallet, victim.wallet]);
      const res = await e.send(wal, c.target, c.interface.encodeFunctionData(fn, args));
      act.label = `outsider calls ${e.covKey(c.target, c.interface.getFunction(fn).selector)} -> ${res.ok ? "OK (!)" : res.err}`;
      if (res.ok) run.unexpected.push(`module-only ${act.label}`);
      act.names = args.filter((x) => typeof x === "string" && x.length === 42);
      return done(res);
    }
    case "later": case "unknownSel": {
      const data = it.kind === "later" ? ethers.id("removeAgent()").slice(0, 10) : "0x" + r.u32().toString(16).padStart(8, "0") + "00".repeat(r.int(0, 64));
      const res = await e.send(A.O0.wallet, s.accounts.target, data, { key: it.kind === "later" ? "KeelAccounts.removeAgent (later phase)" : "KeelAccounts.<unknown selector>" });
      act.label = `unknown selector -> ${res.ok ? "OK (!)" : res.err}`;
      if (res.ok) run.unexpected.push(act.label);
      return done(res);
    }
    case "keeper.round": {
      const evAll = [];
      for (let p = 0; p < run.snap.np; p++) { const q = await e.send(A.K.wallet, s.pools.target, s.pools.interface.encodeFunctionData("poke", [p])); evAll.push(...(q.events ?? [])); }
      for (let a = 1; a < run.tokens.length; a++) await e.send(A.K.wallet, s.credit.target, s.credit.interface.encodeFunctionData("pokeCeiling", [a]));
      for (const t of [A.B0, A.B1, A.V2, victim, A.N0, A.N1, A.N2, A.T]) {
        const d = run.snap.detail[t.address] ?? run.snap.hold[t.address];
        if (!run.snap.hold[t.address].debt.some((x) => x > 0n)) continue;
        await e.send(A.K.wallet, s.credit.target, s.credit.interface.encodeFunctionData("noteUnhealthy", [t.address]));
        for (const [debt, coll] of [[0, [1, false]], [0, [0, true]], [0, [3, false]], [0, [2, true]], [1, [0, false]]]) {
          const q = await e.send(A.K.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("liquidate", [t.address, debt, coll, MAXU]), { gasLimit: 6_000_000 });
          if (q.ok) { evAll.push(...q.events); act.names.push(t.address); }
        }
      }
      act.label = `keepers: pokes, notes, mode-B liquidations (${evAll.filter((x) => x.name === "Liquidated").length} slices)`;
      act.names.push(A.K.address);
      return done({ ok: true, events: evAll });
    }
    case "macro.push": case "macro.hold": {
      const p = r.wpick([[6, 0], [2, 1], [2, 2]]);
      const f = r.pick([0.3, 0.5, 0.7, 0.85, 0.95, 1, 1, 1, 1.05, 1.2, 1.5, 2, 3]);
      const tgt = (W.P0[p] * BigInt(Math.round(f * 1000))) / 1000n;
      const evAll = [];
      const before = e.okCount;
      if (it.kind === "macro.push") await X.whalePush(run, r, p, tgt);
      else {
        const hours = r.pick([1, 3, 6, 12, 18, 23, 25, 30, 48]);
        for (let h = 0; h < hours; h += 3) { await e.timeTo((await e.latest()).t + 3 * H); await X.whalePush(run, r, p, tgt); }
      }
      act.label = `whale ${it.kind === "macro.push" ? "pushes" : "holds"} pool ${p} at x${f} (${e.okCount - before} txs)`;
      act.names = Object.keys(A).filter((k) => /^Y\d+$/.test(k)).map((k) => A[k].address);
      return done({ ok: true, events: evAll });
    }
    case "macro.grind": return grind(run, r, act);
    case "time.jump": { const dt = r.chance(0.8) ? r.pick(DT) : r.int(1, 40 * DAY); const l = await e.latest(); await e.timeTo(l.t + dt); act.label = `time +${fmtDt(dt)}`; act.relogin = await ownerRelogin(run); return done({ ok: true, events: [] }); }
    case "time.edge": {
      const l = await e.latest();
      const edges = [];
      for (const h of run.st.held.values()) if (h.state === 1) edges.push(h.readyAt, h.readyAt - 1, h.expiresAt, h.expiresAt + 1, h.queuedAt + 48 * H, h.queuedAt + 72 * H, h.queuedAt + 14 * DAY);
      for (const c of run.st.claims.values()) if (c.state === 1) edges.push(c.expiresAt - 1, c.expiresAt);
      const fz = run.snap.detail[victim.address]?.frozenUntil; if (fz && fz < 2n ** 63n) edges.push(Number(fz), Number(fz) - 1);
      const nh = Math.ceil(l.t / 3600) * 3600, nd = Math.ceil(l.t / DAY) * DAY;
      edges.push(nh - 1, nh, nh + 1, nd - 1, nd, nd + 1);
      if (run.t0) edges.push(run.t0 + DAY - 1, run.t0 + DAY, run.t0 + 30 * DAY);
      for (const [who, d] of Object.entries(run.snap.detail)) if (d.noted) edges.push(d.noted + 1800, d.noted + 1799);
      const fut = edges.filter((x) => x > l.t && x < l.t + 60 * DAY);
      const T = fut.length ? r.pick(fut) : l.t + 3600;
      await e.timeTo(T);
      act.label = `time to an edge (+${fmtDt(T - l.t)})`;
      act.relogin = await ownerRelogin(run);
      return done({ ok: true, events: [] });
    }
    case "time.mine": { const n = r.pick([1, 17_280, 2_520, 100, 17_000]); await rpc("hardhat_mine", ["0x" + n.toString(16), "0x1"]); act.label = `mine ${n} blocks`; return done({ ok: true, events: [] }); }
    case "deployer.try": {
      // The former privileged actor class: the deployer, after the seal, tries every entry point it ever had (listing a
      // market or a pool, each one-shot wire, the seal itself) and the deleted admin selectors of KeelParams. All of
      // them must fail; one success is an unexpected result (a hard failure of the campaign).
      const [c, fn, args] = r.pick(X.deployerCalls(run, r));
      const res = await e.send(s.deployer, c.target, c.interface.encodeFunctionData(fn, args));
      act.label = `deployer calls ${e.covKey(c.target, c.interface.getFunction(fn).selector)} -> ${res.ok ? "OK (!)" : res.err}`;
      if (res.ok) run.unexpected.push({ msg: `deployer power after the seal: ${act.label}`, cls: "C10" });
      return done(res);
    }
    default:
      if (it.kind.startsWith("any.") || ANY_KINDS.includes(it.kind)) return done(null, { ok: false, err: "unhandled " + it.kind });
      throw new Error("unknown kind " + it.kind);
  }
}

/** E_in: the owner keeps logging in (thief_m3: "the owner logs in every day; the thief rides the session"). */
async function ownerRelogin(run) {
  if (run.cfg.cls !== "E_in" || run.t0 === null) return false;
  const V = run.A[run.cfg.victim];
  const l = await run.eng.latest();
  const until = Number(await run.sys.accounts.sessionUntil(V.address));
  if (until > l.n + 100) return false;
  const sg = await run.eng.signFor(V.address, "startSession", [BigInt(l.n + 17_000), null]);
  await run.eng.send(V.wallet, run.sys.accounts.target, sg.data, { key: "KeelAccounts.startSession" });
  return true;
}

let _tour = null;
function TOUR() { if (!_tour) _tour = require("./tour").steps(); return _tour; }

function sdkSheet(account, label) {
  const xs = new Array(9);
  xs[8] = ethers.id(label);
  for (let i = 8; i > 0; i--) xs[i - 1] = ethers.keccak256(ethers.solidityPacked(["string", "address", "bytes32"], ["KEEL/SHEET/v1", account, xs[i]]));
  return { tip: xs[0], pre: (i) => xs[i] };
}

async function deposit(run, act, owner, a, amount) {
  const s = run.sys, e = run.eng;
  const box = await s.factory.boxOf(owner);
  e.regBox(box);
  if (amount > 0n) {
    if (a === 3) { await (await s.wqor.connect(s.deployer).deposit({ value: amount })).wait(); await (await s.wqor.connect(s.deployer).transfer(box, amount)).wait(); }
    else if (a < 3) await (await s.tokens[a].mint(box, amount)).wait();
    else { const t = run.st.newTokens.find((x) => x.addr === run.tokens[a]); if (t) await (await t.c.mint(box, amount)).wait(); }
  }
  const res = await e.send(run.A.K.wallet, s.ledger.target, s.ledger.interface.encodeFunctionData("flush", [owner, a]));
  act.label = `deposit ${amount} of asset ${a} into ${run.nameOf(owner)}'s box, flush -> ${res.ok ? "ok" : res.err}`;
  act.names = [owner];
  Object.assign(act, { ok: res.ok, err: res.err, events: res.events ?? [] });
  return act;
}

/** I6 grinder: tiny round trips by G; its value (tokens out vs in per asset) must never rise. */
async function grind(run, r, act) {
  const s = run.sys, e = run.eng, G = run.A.G;
  const ilf = []; for (let a = 0; a < 3; a++) ilf.push(await s.ledger.toAmount(a, 10n ** 54n));
  const before = await gValue(run, ilf);
  const kind = r.pick(["depwd", "send", "swap", "lp", "borrow"]);
  const n = r.int(3, 12);
  let deposited = 0n;
  const SINK = GSINK;
  for (let i = 0; i < n; i++) {
    const tiny = r.pick([1n, 2n, 3n, 999n, 1000n, 1001n, 10n ** 6n - 1n, 10n ** 6n]);
    if (kind === "depwd") { await deposit(run, { names: [] }, G.address, 0, tiny); deposited += tiny; const sg = await e.signFor(G.address, "withdraw", [SINK, 0, tiny, 1, null]); await e.send(G.wallet, s.accounts.target, sg.data); }
    else if (kind === "send") { await e.send(G.wallet, s.accounts.target, s.accounts.interface.encodeFunctionData("send", [run.A.W0.address, r.pick([0, 1]), tiny, 1, ethers.ZeroHash, EMPTY])); }
    else if (kind === "swap") { const sg = await e.signFor(G.address, "swap", [0, true, tiny * 1000n, 0n, null]); const q = await e.send(G.wallet, s.accounts.target, sg.data); if (q.ok) { const out = q.events.find((x) => x.name === "Swapped"); if (out) { const sg2 = await e.signFor(G.address, "swap", [0, false, out.args.amountOut, 0n, null]); await e.send(G.wallet, s.accounts.target, sg2.data); } } }
    else if (kind === "lp") { const q0 = await s.pools.pool(0); const mx = tiny * 10n ** 9n; const sg = await e.signFor(G.address, "addLiquidity", [0, mx, (mx * q0.curveU) / q0.curveX + 2n, 0n, null]); const q = await e.send(G.wallet, s.accounts.target, sg.data); if (q.ok) { const lp = await s.pools.lpOf(0, G.address); const sg2 = await e.signFor(G.address, "removeLiquidity", [0, lp, 0n, 0n, null]); await e.send(G.wallet, s.accounts.target, sg2.data); } }
    else { /* G never raised its borrow limit: every borrow must be refused, also with collateral enabled */ if (i === 0) { const c0 = await e.signFor(G.address, "setCollateral", [[0, false], true, null]); await e.send(G.wallet, s.accounts.target, c0.data); } const sg = await e.signFor(G.address, "borrow", [0, 50n * U + tiny, null]); const q = await e.send(G.wallet, s.accounts.target, sg.data); if (q.ok) run.unexpected.push({ msg: "G (borrow limit never raised) borrowed", cls: "borrowLimit" }); }
  }
  const after = await gValue(run, ilf);
  act.label = `grinder: ${n} x ${kind} round trips with 1-unit / boundary amounts`;
  after.u[0] -= deposited;
  act.grind = { kind, before, after };
  act.names = [G.address, run.A.W0.address, GSINK];
  Object.assign(act, { ok: true, events: [] });
  return act;
}
/** G's value at FIXED share prices (the indices at the start of the grind: interest is not a gain) + the sink's tokens. */
async function gValue(run, ilf) {
  const s = run.sys, G = run.A.G;
  const out = [];
  for (let a = 0; a < 3; a++) out.push(((await s.ledger.supplyOf(a, G.address)).shares * ilf[a]) / 10n ** 54n + (await s.tokens[a].balanceOf(GSINK)));
  const lp = await s.pools.lpOf(0, G.address);
  return { u: out, lp };
}

const GSINK = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes("inv/grinder/sink")).slice(0, 42));
const fmtDt = (dt) => (dt >= DAY ? `${(dt / DAY).toFixed(2)} d` : dt >= H ? `${(dt / H).toFixed(2)} h` : `${dt} s`);
function fmtArgs(run, args) {
  return args.map((x) => {
    if (x === null || x === undefined) return "auth";
    if (typeof x === "string" && x.length === 42) return run.nameOf(x);
    if (typeof x === "bigint") return x === MAXU ? "MAX" : x > 10n ** 30n ? "2^" + (x.toString(2).length - 1) : x.toString();
    if (Array.isArray(x)) return "[" + x.map((y) => String(y)).join(",") + "]";
    if (typeof x === "object" && "sig" in x) return "auth";
    if (typeof x === "object") return "{" + Object.values(x).map(String).join(",") + "}";
    return String(x);
  }).join(", ");
}

module.exports = { pickIntent, exec, sdkSheet, fmtDt, gValue };
