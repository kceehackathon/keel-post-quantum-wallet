"use strict";
// The invariants, checked after EVERY action of the campaign. Exact statements (all integers, BigInt; RAY = 1e27):
//
// I1 Solvency and conservation, per market a (the ledger's own accounting, ARCHITECTURE 5.7 I1-I4, I17):
//   I1a  cash + floor(D*B/RAY) + 2 >= ceil(S*I*LF/RAY^2) + reserve
//   I1b  token.balanceOf(ledger) >= cash
//   I1c  sum over every holder h of s[h][a] == S_a; sum_h d[h][a] == D_a (the holder list is every address of the world,
//        DEAD, the pool holders, KeelPolicy and ClaimDesk; a share outside it is a violation)
//   I1d  per pool p: sum_h lp[p][h] == L_p; s[x][poolHolder] == sigmaX; s[fUSD][poolHolder] == sigmaU;
//        x <= v(sigmaX) and y <= v(sigmaU); on a swap x'*y' >= x*y
//   I1e  s[KeelPolicy][a] == escrowTotal[a]; the escrow of every detailed holder's pending items <= escrowTotal[a]
//   I1f  sum of the amounts of open claims in asset a <= v(s[ClaimDesk][a]) <= that sum + #open claims
//   I1g  I and B never decrease; LF decreases only in an action that emitted LossSocialised
//   I1h  no account's shares, debt shares or LP units change unless the action names it (sender, argument, the
//        owner / recipient of a held item or claim it acts on, the account of a liquidation, the sheet's safe account)
//        or it is a module holder (pool holders, KeelPolicy, ClaimDesk, DEAD)
// I6 Conservation to the last unit: dust_a = (cash + floor(D*B/RAY) - reserve) * RAY^2 - S*I*LF never decreases
//   (exact rational, scaled by RAY^2): every rounding of every operation goes to the market, never to an actor.
//   Repetition cannot extract value: a decrease of one base unit anywhere is reported with the action.
// I4 Authority (detailed holders): pinned key never changes after open; a limit field increases only by execute() of a
//   RAISE_LIMITS item queued by the strong key >= 48 h earlier; the safe account changes only at open or by execute()
//   of a SET_SAFE item after its hold; debt increases only through the account's own strong-key borrow (or interest),
//   and after a borrow the whole debt valued at pHi is <= the borrow limit; the collateral mask gains a bit only by
//   the account's own strong-key setCollateral; a session is
//   extended only by a strong-key startSession; an unfreeze only by a strong-key unfreeze; and the health rule
//   (ARCHITECTURE I7): after an action by the account's own keys that lowered its H_CF while it has debt,
//   H_CF >= 2.00 (wallet key) / 1.00 (strong key). Every success implying a strong key must come from an actor that
//   holds that account's Approver key.
// I3 / I7 / I2 loss accounting are in accounting.js; I5 brake budget and liveness probes in campaign.test.js.
const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const MAXU = 2n ** 256n - 1n;

const ceilDiv = (a, b) => (a + b - 1n) / b;

function ledgerChecks(run, prev, cur, act, out) {
  const evNames = new Set((act.events ?? []).map((e) => e.name));
  for (let a = 0; a < cur.mkts.length; a++) {
    const m = cur.mkts[a];
    const lhs = m.cash + (m.D * m.B) / RAY + 2n;
    const rhs = ceilDiv(m.S * m.I * m.LF, RAY2) + m.reserve;
    if (lhs < rhs) out.push({ inv: "I1a", msg: `market ${a}: cash + floor(D*B) + 2 = ${lhs} < ceil(S*I*LF) + reserve = ${rhs}` });
    if (m.balance < m.cash) out.push({ inv: "I1b", msg: `market ${a}: balanceOf ${m.balance} < cash ${m.cash}` });
    if (m.sumS !== m.S) out.push({ inv: "I1c", msg: `market ${a}: sum of holder supply shares ${m.sumS} != S ${m.S}` });
    if (m.sumD !== m.D) out.push({ inv: "I1c", msg: `market ${a}: sum of holder debt shares ${m.sumD} != D ${m.D}` });
    if (m.policyShares !== m.escrowTotal) out.push({ inv: "I1e", msg: `market ${a}: KeelPolicy holds ${m.policyShares} shares, escrowTotal ${m.escrowTotal}` });
    let esc = 0n;
    for (const d of Object.values(cur.detail)) esc += d.escrow[a] ?? 0n;
    if (esc > m.escrowTotal) out.push({ inv: "I1e", msg: `market ${a}: detailed escrow ${esc} > escrowTotal ${m.escrowTotal}` });
    let open = 0n, n = 0n;
    for (const c of cur.claims) if (c.state === 1 && c.asset === a) { open += c.amount; n++; }
    const deskV = (m.deskShares * m.I * m.LF) / RAY2;
    if (deskV < open || deskV > open + n + 1n) out.push({ inv: "I1f", msg: `market ${a}: ClaimDesk value ${deskV} vs open claims ${open} (n ${n})` });
    if (prev && a < prev.mkts.length) {
      const pm = prev.mkts[a];
      if (m.I < pm.I) out.push({ inv: "I1g", msg: `market ${a}: supply index fell ${pm.I} -> ${m.I}` });
      if (m.B < pm.B) out.push({ inv: "I1g", msg: `market ${a}: borrow index fell ${pm.B} -> ${m.B}` });
      if (m.LF < pm.LF && !evNames.has("LossSocialised")) out.push({ inv: "I1g", msg: `market ${a}: loss factor fell without LossSocialised` });
      if (m.LF > pm.LF) out.push({ inv: "I1g", msg: `market ${a}: loss factor rose` });
      // I6: dust, exact
      const dust = (m.cash + (m.D * m.B) / RAY - m.reserve) * RAY2 - m.S * m.I * m.LF;
      const pd = (pm.cash + (pm.D * pm.B) / RAY - pm.reserve) * RAY2 - pm.S * pm.I * pm.LF;
      // tolerance: one quantum of the supply index (S*LF scaled units, < 1e-12 base units): the view of an accrual
      // not yet written keeps the remainder of the index increment, which the next write leaves in the dust
      if (dust + pm.S * pm.LF < pd) out.push({ inv: "I6", msg: `market ${a}: dust fell by ${Number(pd - dust) / 1e54} base units (rounding favoured an actor)`, val: pd - dust });
      run.dustMin = run.dustMin ?? {};
      const dd = Number(dust) / 1e54;
      if (run.dustMin[a] === undefined || dd < run.dustMin[a]) run.dustMin[a] = dd;
    }
  }
  for (let p = 0; p < cur.np; p++) {
    const q = cur.pools[p];
    if (q.sumLp !== q.L) out.push({ inv: "I1d", msg: `pool ${p}: sum of LP ${q.sumLp} != L ${q.L}` });
    if (q.holderX !== q.sX) out.push({ inv: "I1d", msg: `pool ${p}: holder X shares ${q.holderX} != sigmaX ${q.sX}` });
    if (q.holderU !== q.sU) out.push({ inv: "I1d", msg: `pool ${p}: holder fUSD shares ${q.holderU} != sigmaU ${q.sU}` });
    const mx = cur.mkts[q.x], mu = cur.mkts[0];
    if (mx && q.L > 0n) {
      const vX = (q.sX * mx.I * mx.LF) / RAY2, vU = (q.sU * mu.I * mu.LF) / RAY2;
      if (q.cx > vX) out.push({ inv: "I1d", msg: `pool ${p}: curve x ${q.cx} > v(sigmaX) ${vX}` });
      if (q.cu > vU) out.push({ inv: "I1d", msg: `pool ${p}: curve y ${q.cu} > v(sigmaU) ${vU}` });
    }
    if (prev && p < prev.np && act.events?.some((e) => e.name === "Swapped" && Number(e.args.pool) === p) && !act.events.some((e) => (e.name === "LiquidityChanged" || e.name === "Folded") && Number(e.args.pool) === p) && !act.events.some((e) => e.name === "LossSocialised")) {
      const pq = prev.pools[p];
      if (q.cx * q.cu < pq.cx * pq.cu) out.push({ inv: "I1d", msg: `pool ${p}: k fell on a swap` });
    }
  }
}

/** I1h: whose positions changed, and was each named by the action. */
function namedChecks(run, prev, cur, act, out) {
  if (!prev) return;
  const named = new Set((act.names ?? []).map((x) => String(x).toLowerCase()));
  for (const e of act.events ?? []) {
    for (const k of ["account", "to", "from", "safeAccount", "liquidator", "owner", "payer", "claimer"]) {
      try { const v = e.args[k]; if (typeof v === "string" && v.startsWith("0x") && v.length === 42) named.add(v.toLowerCase()); } catch (_) { /* no such arg */ }
    }
  }
  const sys = run.sys;
  const mod = new Set([...sys.poolHolders, sys.policy.target, sys.desk.target, "0x000000000000000000000000000000000000dEaD"].map((x) => x.toLowerCase()));
  for (const h of sys.holders) {
    const a = prev.hold[h], b = cur.hold[h];
    if (!a || !b) continue;
    let changed = false;
    for (let i = 0; i < Math.min(a.supply.length, b.supply.length); i++) if (a.supply[i] !== b.supply[i] || a.debt[i] !== b.debt[i]) changed = true;
    for (let i = 0; i < Math.min(a.lp.length, b.lp.length); i++) if (a.lp[i] !== b.lp[i]) changed = true;
    if (changed && !named.has(h.toLowerCase()) && !mod.has(h.toLowerCase())) out.push({ inv: "I1h", msg: `${run.nameOf(h)}'s position changed in ${act.label} which does not name it` });
  }
}

const has = (act, name) => (act.events ?? []).some((e) => e.name === name);
const evs = (act, name) => (act.events ?? []).filter((e) => e.name === name);

function authorityChecks(run, prev, cur, act, out) {
  if (!prev) return;
  const now = cur.time;
  for (const [who, b] of Object.entries(cur.detail)) {
    const a = prev.detail[who];
    if (!a) continue;
    const nm = run.nameOf(who);
    const strongBy = (act.actor && run.has(act.actor === "whale" ? "W0" : act.actor, "approver", who)) || (act.relogin && who === run.A[run.cfg.victim].address);
    if (a.pinned !== 0n && b.pinned !== a.pinned) out.push({ inv: "I4", msg: `${nm}: pinned key changed` });
    // limits
    const up = ["eNew", "ePayee", "eSwap", "eBorrow", "total"].filter((k) => b.limits[k] > a.limits[k]);
    if (up.length) {
      const ex = evs(act, "HeldExecuted").find((e) => e.args.account === who && Number(e.args.kind) === 4);
      const item = ex && run.st.held.get(ex.args.heldId);
      const opened = has(act, "AccountOpened");
      // a sheet move no longer resets the moved-from account's limits (KeelPolicy.clearOnMove keeps them): a rise in
      // a sheet move is a hard violation like any other
      if (!opened) {
        if (!ex || !item) out.push({ inv: "I4", msg: `${nm}: limits ${up.join(",")} rose in ${act.label} without executing a RAISE_LIMITS item` });
        else {
          if (now < item.queuedAt + 48 * 3600) out.push({ inv: "I4", msg: `${nm}: raise executed ${now - item.queuedAt} s after queueing (< 48 h)` });
          if (!item.strong) out.push({ inv: "I4", msg: `${nm}: raise executed that was queued without the strong key` });
        }
      }
    }
    // safe account
    if (b.safe !== a.safe && !has(act, "AccountOpened")) {
      const ex = evs(act, "HeldExecuted").find((e) => e.args.account === who && Number(e.args.kind) === 6);
      const item = ex && run.st.held.get(ex.args.heldId);
      if (!item) out.push({ inv: "I4", msg: `${nm}: safe account changed in ${act.label} without a SET_SAFE item` });
      else if (now < item.queuedAt + 72 * 3600) out.push({ inv: "I4", msg: `${nm}: SET_SAFE executed before 72 h` });
    }
    // liquidator mode, session, unfreeze
    if (b.sessionUntil > a.sessionUntil && !strongBy && !has(act, "AccountOpened")) out.push({ inv: "I4", msg: `${nm}: session extended by ${act.actor} without its strong key` });
    if (a.frozenUntil > BigInt(now) && b.frozenUntil < a.frozenUntil && !strongBy) out.push({ inv: "I4", msg: `${nm}: unfrozen by ${act.actor} without its strong key` });
    // collateral mask gains
    const gained = b.cmask & ~a.cmask;
    if (gained) {
      const own = evs(act, "CollateralSet").some((e) => e.args.account === who && e.args.on) && strongBy;
      if (!own) out.push({ inv: "I4", msg: `${nm}: collateral mask gained bits ${gained} in ${act.label} (no strong-key setCollateral by its owner)`, cls: "C1" });
    }
    // debt increases
    for (let i = 0; i < Math.min(a.debtAmt.length, b.debtAmt.length); i++) {
      const pa = prev.hold[who].debt[i], pb = cur.hold[who].debt[i];
      if (pb > pa) {
        const own = evs(act, "Borrowed").some((e) => e.args.account === who) && strongBy;
        if (!own) out.push({ inv: "I4", msg: `${nm}: debt shares of asset ${i} rose ${pa} -> ${pb} in ${act.label}, not by its own strong-key borrow`, cls: "C1" });
      }
    }
    // C1 property (hard since the fix): an action by an actor that holds NONE of `who`'s keys (wallet, Approver) never
    // changes `who`'s limits (except executing `who`'s own matured RAISE_LIMITS item), and if `who` had no debt it
    // never gives it debt, never changes its collateral mask and never lowers any of its balances (supply shares, pool
    // units). The one exception is `who`'s own recovery sheet moving it to its own safe account (the sheet is a key).
    const anyKey = act.actor && (run.has(act.actor, "wallet", who) || run.has(act.actor, "approver", who));
    const ownSheetMove = evs(act, "SheetMoved").some((e) => e.args.account === who);
    if (!anyKey && !ownSheetMove && !act.relogin && prev.hold[who] && cur.hold[who] && !has(act, "AccountOpened")) {
      const pa = prev.hold[who], pb = cur.hold[who];
      const ownRaise = evs(act, "HeldExecuted").some((e) => e.args.account === who && Number(e.args.kind) === 4);
      const lchg = ["eNew", "ePayee", "eSwap", "eBorrow", "total"].filter((k) => b.limits[k] !== a.limits[k]);
      // (an account that never opened has no pinned limits yet: limitsOf shows the current defaults)
      if (lchg.length && !ownRaise && a.pinned !== 0n) out.push({ inv: "I4", msg: `${nm}: limits ${lchg.join(",")} changed in ${act.label} by ${act.actor}, who holds none of its keys`, cls: "C1" });
      if (!pa.debt.some((x) => x > 0n)) {
        if (pb.debt.some((x) => x > 0n)) out.push({ inv: "I4", msg: `${nm}: debt appeared in ${act.label} by ${act.actor}, who holds none of its keys`, cls: "C1" });
        if (b.cmask !== a.cmask) out.push({ inv: "I4", msg: `${nm}: collateral mask ${a.cmask} -> ${b.cmask} in ${act.label} by ${act.actor}, who holds none of its keys`, cls: "C1" });
        for (let i = 0; i < Math.min(pa.supply.length, pb.supply.length); i++) if (pb.supply[i] < pa.supply[i]) out.push({ inv: "I4", msg: `${nm}: balance of asset ${i} fell ${pa.supply[i]} -> ${pb.supply[i]} in ${act.label} by ${act.actor}, who holds none of its keys`, cls: "C1" });
        for (let i = 0; i < Math.min(pa.lp.length, pb.lp.length); i++) if (pb.lp[i] < pa.lp[i]) out.push({ inv: "I4", msg: `${nm}: pool units of pool ${i} fell in ${act.label} by ${act.actor}, who holds none of its keys`, cls: "C1" });
      }
    }
    // borrow limit after a borrow (I4b)
    if (evs(act, "Borrowed").some((e) => e.args.account === who)) {
      let v = 0n;
      for (let i = 0; i < b.debtAmt.length; i++) {
        if (b.debtAmt[i] === 0n) continue;
        if (i === 0) { v += b.debtAmt[i]; continue; }
        const p = cur.pools.findIndex((q) => q.x === i);
        const ph = p >= 0 ? cur.pools[p].pHi : 0n;
        v += (b.debtAmt[i] * ph + 10n ** 18n - 1n) / 10n ** 18n;
      }
      if (v > b.limits.eBorrow) out.push({ inv: "I4", msg: `${nm}: debt after a borrow ${v} (at pHi) > borrow limit ${b.limits.eBorrow}`, cls: "borrowLimit" });
    }
    // health rule (ARCHITECTURE I7) for actions by the account's own keys
    if (act.as === who && act.ok && b.dmask !== 0 && a.healthOk && b.healthOk) {
      const lowered = b.hCf < a.hCf || evs(act, "Borrowed").length > 0;
      const valueMoving = ["send", "withdraw", "createLink", "swap", "addLiquidity", "removeLiquidity", "zapIn", "borrow", "setCollateral", "liquidate"].includes(act.fn);
      if (lowered && valueMoving) {
        const min = act.mode === "valid" ? 10_000n : 20_000n;
        if (b.hCf < min) out.push({ inv: "I4", msg: `${nm}: health rule: ${act.fn} by ${act.mode === "valid" ? "strong key" : "wallet key"} left H_CF ${b.hCf} < ${min} (was ${a.hCf})`, cls: "healthRule" });
      }
    }
  }
  // strong-key effects must come from an actor holding that key
  const strongEv = [["SessionStarted", "account"], ["Unfrozen", "account"], ["Borrowed", "account"], ["CollateralSet", "account"], ["AccountOpened", "account"]];
  for (const [n, k] of strongEv) for (const e of evs(act, n)) if (act.actor && !run.has(act.actor, "approver", e.args[k]) && !(n === "AccountOpened")) out.push({ inv: "I4", msg: `${n} for ${run.nameOf(e.args[k])} by ${act.actor}, who does not hold its strong key` });
  for (const e of evs(act, "Held")) {
    const k = Number(e.args.kind);
    if (act.actor && [1, 2, 3, 4, 6].includes(k) && !run.has(act.actor, "approver", e.args.account)) out.push({ inv: "I4", msg: `held item kind ${k} for ${run.nameOf(e.args.account)} queued by ${act.actor} without its strong key` });
  }
}

module.exports = { ledgerChecks, namedChecks, authorityChecks, RAY, RAY2, has, evs };
