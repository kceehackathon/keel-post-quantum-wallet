"use strict";
// P13 A1 authority table: every external function of KeelAccounts (and every later-phase selector of IKeelAccounts)
// x {wallet key in session, wallet key with no session, wallet key after session expiry, strong key valid, strong key
// of another account, strong key replayed, strong key expired, stranger}, each cell asserting success or the exact
// named error that ARCHITECTURE 6.2 implies, against the real merged system. A wallet-key cell that succeeds on a
// function A6.2 reserves for the strong key would be a critical finding; the expected table encodes none, so a pass
// means none was found.
//
// Cell semantics. E cells call with an empty signature (or no PQAuth) from the account. Q cells carry an ML-DSA-87
// signature over the contract's render of the call: "valid" by the account's own key; "other" by another account's
// registered key over this account's text; "replay" sends the valid calldata a second time; "expired" lands one block
// after its deadline. "stranger" is an unopened, unkeyed address submitting the account's valid signed calldata
// (functions with a PQAuth) or calling the function itself (functions without one). "n/a" = the function takes no
// signature, so the strong-key cells do not exist for it.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");

const { Dest, EMPTY, U, H, ZERO32 } = F;
const CELLS = ["Ein", "Eno", "Eexp", "Q", "Qother", "Qreplay", "Qexp", "stranger"];
const IFACE = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);

describe("accounts: authority table (A6.2)", function () {
  let sys, base, ctx;
  before(async () => {
    sys = await F.deploySystem();
    const w = await F.world(sys);
    const safe = await F.keyedWallet(sys, "auth-safe");
    // ann: opened with a safe account and sheet tip (so the sheet cells have something to move), in a session
    const ann = await F.keyedWallet(sys, "ann");
    const chain = F.sheetChain(ann.address, "auth/seed");
    await kit.acceptSafe(sys.accounts, safe.address, ann.address);
    await (await F.eq(sys, ann, "open", [chain.tip, safe.address])).wait();
    ann.opened = true;
    await F.login(sys, ann, 10_000);
    await F.fund(sys, ann.address, 10_000n * U);
    const payee = w.bob.address;
    await F.activePayee(sys, ann, payee);
    await (await F.eq(sys, ann, "send", [w.carol.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait(); // use qStranger
    const h1 = F.held(sys, await (await F.eq(sys, ann, "send", [w.carol.address, 0, 300n * U, Dest.NEW, ZERO32])).wait());
    const h2 = F.held(sys, await (await F.eq(sys, ann, "send", [w.carol.address, 0, 200n * U, Dest.NEW, ZERO32])).wait());
    await kit.increaseTime(24 * H + 5);
    const cr = await (await ann.c.send(ethers.Wallet.createRandom().address, 0, 3n * U, Dest.NEW, ZERO32, EMPTY)).wait();
    const claimId = F.events(cr, sys.desk, "ClaimableCreated")[0].args.id;
    const newSafe = await F.keyedWallet(sys, "auth-newsafe");
    await kit.acceptSafe(sys.accounts, newSafe.address, ann.address);
    const stranger = ethers.Wallet.createRandom().connect(ethers.provider);
    await kit.rpc("hardhat_setBalance", [stranger.address, "0x" + (10n ** 21n).toString(16)]);
    ctx = { ann, carol: w.carol, bob: w.bob, chain, h1, h2, claimId, payee, newSafe, stranger };
    base = await kit.rpc("evm_snapshot");
  });

  // (P13 A3b: the default borrow limit is 0, so "unchanged" is 0 here)
  const lower = () => ({ eNewPerDayUsd: 50n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U });
  const raise = () => ({ eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U });
  const E3 = (v) => ({ Ein: v, Eno: v, Eexp: v });
  const Qstd = (ok = "ok") => ({ Q: ok, Qother: "BadSignature", Qreplay: "NonceUsed", Qexp: "Expired" });
  const NA = { Q: "n/a", Qother: "n/a", Qreplay: "n/a", Qexp: "n/a" };

  // [label, actor, fn, args (without PQAuth), expected]
  const rows = () => {
    const c = ctx;
    return [
      ["open (unopened account)", "carol", "open", [ZERO32, ethers.ZeroAddress], { ...E3("PhoneKeyRequired"), ...Qstd(), Qreplay: "AlreadyOpen", stranger: "NoPqKey" }],
      ["open (already open)", "ann", "open", [ZERO32, ethers.ZeroAddress], { ...E3("AlreadyOpen"), Q: "AlreadyOpen", Qother: "AlreadyOpen", Qreplay: "AlreadyOpen", Qexp: "AlreadyOpen", stranger: "NoPqKey" }],
      ["startSession", "ann", "startSession", [() => 0], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "NotOpen" }],
      ["endSession", "ann", "endSession", [], { ...E3("ok"), ...NA, stranger: "NotOpen" }],
      ["freeze", "ann", "freeze", [], { ...E3("ok"), ...NA, stranger: "NotOpen" }],
      ["freezeFor (QR)", "ann", "freezeFor", [c.ann.address], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "ok" }],
      ["unfreeze", "ann", "unfreeze", [], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "NotOpen" }],
      ["send NEW", "ann", "send", [c.carol.address, 0, 5n * U, Dest.NEW, ZERO32], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      ["send SAVED_PAYEE", "ann", "send", [c.payee, 0, 5n * U, Dest.SAVED_PAYEE, ZERO32], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      ["send NEW above eNew", "ann", "send", [c.carol.address, 0, 101n * U, Dest.NEW, ZERO32], { Ein: "LimitExceeded", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      ["withdraw SAVED_PAYEE", "ann", "withdraw", [c.payee, 0, 5n * U, Dest.SAVED_PAYEE], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      ["withdraw NEW", "ann", "withdraw", [c.carol.address, 0, 5n * U, Dest.NEW], { Ein: "OutsideNeedsPayee", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      // qStranger is used up in the base state, and a link is never held: EQ above qStranger is LimitExceeded(6)
      ["createLink", "ann", "createLink", [0, 2n * U, ethers.id("auth-link")], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Qstd("LimitExceeded"), Qreplay: "LimitExceeded", stranger: "NotOpen" }],
      ["cancelClaimable", "ann", "cancelClaimable", [c.claimId], { ...E3("ok"), ...NA, stranger: "BadClaim" }],
      ["postMemo", "ann", "postMemo", [ZERO32, "0x1234"], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...NA, stranger: "NotOpen" }],
      ["savePayee", "ann", "savePayee", [ethers.Wallet.createRandom().address, ZERO32], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "NotOpen" }],
      ["removePayee", "ann", "removePayee", [c.payee], { ...E3("ok"), ...NA, stranger: "NotOpen" }],
      ["setLimits lower", "ann", "setLimits", [lower()], { ...E3("ok"), ...Qstd(), stranger: "NotOpen" }],
      ["setLimits raise", "ann", "setLimits", [raise()], { ...E3("BadLimits"), ...Qstd(), stranger: "NotOpen" }],
      ["cancel", "ann", "cancel", [c.h1.heldId], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Qstd(), stranger: "NotOpen" }],
      ["cancelFor (QR)", "ann", "cancelFor", [c.ann.address, c.h1.heldId], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "ok" }],
      ["execute (ANY)", "ann", "execute", [c.h2.heldId, c.h2.content], { ...E3("ok"), ...NA, stranger: "ok" }],
      ["invalidateNonces", "ann", "invalidateNonces", [77, 1], { ...E3("ok"), ...NA, stranger: "NotOpen" }],
      ["setSafeAccount", "ann", "setSafeAccount", [c.newSafe.address, ethers.id("auth-tip")], { ...E3("PhoneKeyRequired"), ...Qstd(), stranger: "NotOpen" }],
      ["sheetMove (W)", "ann", "sheetMove", [c.ann.address, c.chain.pre(1)], { ...E3("ok"), ...NA, stranger: "ok" }],
      ["noteKeyChange (ANY)", "ann", "noteKeyChange", [c.ann.address], { ...E3("ok"), ...NA, stranger: "ok" }],
    ];
  };

  function errName(e) {
    const d = e.data ?? e.error?.data ?? e.info?.error?.data;
    if (!d || d === "0x") return `revert(${(e.shortMessage ?? e.message).slice(0, 60)})`;
    for (const c of [sys.accounts, sys.policy, sys.ledger, sys.desk, sys.render]) {
      try { const p = c.interface.parseError(d); if (p) return p.name; } catch (_) { /* next */ }
    }
    return `unknown(${d.slice(0, 10)})`;
  }
  const attempt = async (wallet, data) => {
    try { await (await wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 3_000_000 })).wait(); return "ok"; } catch (e) {
      // a mined, reverted tx: re-run as a call at the same state to get the error data
      try { await ethers.provider.call({ from: wallet.address, to: sys.accounts.target, data, gasLimit: 3_000_000 }); } catch (e2) { return errName(e2); }
      return errName(e);
    }
  };

  async function runCell(row, cell) {
    const [, actorName, fn, rawArgs] = row;
    await kit.rpc("evm_revert", [base]);
    base = await kit.rpc("evm_snapshot");
    const actor = ctx[actorName];
    const frag = sys.accounts.interface.getFunction(fn);
    const hasAuth = frag.inputs.some((i) => i.baseType === "tuple" && i.components.some((x) => x.name === "sig"));
    const args = await Promise.all(rawArgs.map(async (a) => (typeof a === "function" ? (await kit.blockNumber()) + 400 : a)));
    if (fn === "startSession") args[0] = (await kit.blockNumber()) + 400;
    if (cell === "Eno" && actor.opened) await (await actor.c.endSession()).wait();
    if (cell === "Eexp" && actor.opened) {
      const u = (await kit.blockNumber()) + 3;
      await (await F.eq(sys, actor, "startSession", [u])).wait();
      await kit.mineTo(u + 1);
    }
    if (cell.startsWith("E")) {
      const data = sys.accounts.interface.encodeFunctionData(fn, hasAuth ? [...args, EMPTY] : args);
      return attempt(actor.wallet, data);
    }
    if (cell === "stranger") {
      const data = hasAuth ? await F.sign(sys, actor, fn, [...args, undefined]) : sys.accounts.interface.encodeFunctionData(fn, args);
      return attempt(ctx.stranger, data);
    }
    if (!hasAuth) return "n/a";
    if (cell === "Q") return attempt(actor.wallet, await F.sign(sys, actor, fn, [...args, undefined]));
    if (cell === "Qother") return attempt(actor.wallet, await F.sign(sys, actor, fn, [...args, undefined], { key: kit.keyOf(ctx.bob.address) }));
    if (cell === "Qreplay") {
      const data = await F.sign(sys, actor, fn, [...args, undefined]);
      const first = await attempt(actor.wallet, data);
      if (first !== "ok") return first; // the refusal comes before the nonce (e.g. AlreadyOpen)
      return attempt(actor.wallet, data);
    }
    if (cell === "Qexp") {
      const b = await kit.blockNumber();
      const data = await F.sign(sys, actor, fn, [...args, { deadlineBlock: b + 2 }]);
      await kit.mineTo(b + 3);
      return attempt(actor.wallet, data);
    }
    throw new Error(cell);
  }

  it("accounts.authority_table_every_function_x_authority", async () => {
    const got = [];
    let tested = 0;
    const mism = [];
    for (const row of rows()) {
      const line = [row[0]];
      for (const cell of CELLS) {
        const exp = row[4][cell];
        const out = exp === "n/a" ? "n/a" : await runCell(row, cell);
        if (exp !== "n/a") tested++;
        line.push(out);
        if (out !== exp) mism.push(`${row[0]} [${cell}]: expected ${exp}, got ${out}`);
        // the critical class: the wallet key alone achieving a strong-key-only action
        if (cell.startsWith("E") && out === "ok" && row[4].Ein !== "ok") mism.push(`CRITICAL ${row[0]} [${cell}] succeeded with the wallet key alone`);
      }
      got.push(line);
    }
    // later-phase selectors: refused in every cell (signatures cannot even be rendered for them)
    const later = IFACE.fragments.filter((f) => f.type === "function" && !sys.accounts.interface.getFunction(f.selector));
    for (const f of later) {
      const line = [`${f.name} (later phase)`];
      for (const cell of CELLS) {
        await kit.rpc("evm_revert", [base]);
        base = await kit.rpc("evm_snapshot");
        const sig = cell.startsWith("Q") ? ethers.hexlify(ethers.randomBytes(4627)) : "0x";
        const bn = await kit.blockNumber();
        const resolved = f.inputs.map((i) => (i.baseType === "tuple" && i.components.some((x) => x.name === "sig")
          ? { nonce: 1n, deadlineBlock: BigInt(bn + 10), sig }
          : ethers.AbiCoder.defaultAbiCoder().decode([i], new Uint8Array(32 * 8))[0]));
        const out = await attempt(cell === "stranger" ? ctx.stranger : ctx.ann.wallet, IFACE.encodeFunctionData(f, resolved));
        tested++;
        line.push(out);
        if (out !== "PhaseNotDeployed") mism.push(`${f.name} [${cell}]: expected PhaseNotDeployed, got ${out}`);
      }
      got.push(line);
    }
    console.log(`      ${"function".padEnd(28)} ${CELLS.map((c) => c.padEnd(18)).join("")}`);
    for (const l of got) console.log(`      ${l[0].padEnd(28)} ${l.slice(1).map((x) => String(x).slice(0, 17).padEnd(18)).join("")}`);
    console.log(`      cells tested: ${tested}; mismatches: ${mism.length}`);
    expect(mism, mism.join("\n")).to.deep.equal([]);
  });
});
