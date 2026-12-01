"use strict";
// P13 A3 authority table: borrow, setCollateral (on / off), repay, setAutoRepay, liquidate (pool sale; liquidator
// mode and the repay-and-take mode were deleted, FORMAL_SAFETY C2) x the eight contexts of the A1 table (authority.test.js) plus four more (wallet key and
// strong key while frozen), on the REAL M3 system. Expected outcomes
// follow the v2 rules (KeelAccountsExt NatSpec): borrowing and collateral toggles by the strong key only; repay by
// msg.sender with nothing else; auto-repay by the wallet key in a session; liquidation by anyone. A wallet-key
// cell that succeeds on a strong-key-only row is flagged CRITICAL.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const M = require("./fixture_m3");

const { EMPTY, U } = F;
const { ETH, MAXU } = M;
const CELLS = ["Ein", "Eno", "Eexp", "Q", "Qother", "Qreplay", "Qexp", "stranger", "Efz", "Qfz"]; // (the tripwire contexts left with the tripwire)

describe("accounts A3: authority table (real M3 system)", function () {
  this.timeout(0);
  let sys, base, ctx;
  before(async () => {
    sys = await M.deployM3();
    // ann: 2 fETH and 5,000 fUSD, both collateral, 1,000 fUSD borrowed (H_CF ~ 6), in a session
    const ann = await F.newAccount(sys, { label: "a3auth-ann", sessionBlocks: 15_000 });
    const bob = await F.newAccount(sys, { label: "a3auth-bob", sessionBlocks: 15_000 });
    await M.enableBorrowing(sys, ann); // P13 A3b: ann's owner switched borrowing on (borrow limit raised, 48 h)
    await F.fund(sys, ann.address, 5_000n * U, 0);
    await F.fund(sys, ann.address, 2n * ETH, 1);
    await (await F.eq(sys, ann, "setCollateral", [[1, false], true])).wait();
    await (await F.eq(sys, ann, "setCollateral", [[0, false], true])).wait();
    await (await F.eq(sys, ann, "borrow", [0, 1_000n * U])).wait();
    const stranger = ethers.Wallet.createRandom().connect(ethers.provider);
    await kit.rpc("hardhat_setBalance", [stranger.address, "0x" + (10n ** 21n).toString(16)]);
    ctx = { ann, bob, stranger };
    base = await kit.rpc("evm_snapshot");
  });

  function errName(e) {
    const d = e.data ?? e.error?.data ?? e.info?.error?.data;
    if (!d || d === "0x") return `revert(${(e.shortMessage ?? e.message).slice(0, 60)})`;
    for (const c of [sys.accounts, sys.policy, sys.ledger, sys.desk, sys.render, sys.pools, sys.credit]) {
      try { const p = c.interface.parseError(d); if (p) return p.name; } catch (_) { /* next */ }
    }
    return `unknown(${d.slice(0, 10)})`;
  }
  const attempt = async (wallet, data) => {
    try { await (await wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 4_000_000 })).wait(); return "ok"; } catch (e) {
      try { await ethers.provider.call({ from: wallet.address, to: sys.accounts.target, data, gasLimit: 4_000_000 }); } catch (e2) { return errName(e2); }
      return errName(e);
    }
  };

  async function runCell(fn, args, cell, hasAuth) {
    await kit.rpc("evm_revert", [base]);
    base = await kit.rpc("evm_snapshot");
    const actor = ctx.ann;
    const enc = (extra) => sys.accounts.interface.encodeFunctionData(fn, hasAuth ? [...args, extra] : args);
    if (cell === "Eno") await (await actor.c.endSession()).wait();
    if (cell === "Eexp") {
      const u = (await kit.blockNumber()) + 3;
      await (await F.eq(sys, actor, "startSession", [u])).wait();
      await kit.mineTo(u + 1);
    }
    if (cell === "Efz" || cell === "Qfz") await (await actor.c.freeze()).wait();
    if (cell.startsWith("E")) return attempt(actor.wallet, enc(EMPTY));
    if (!hasAuth) return cell === "stranger" ? attempt(ctx.stranger, enc()) : "n/a";
    if (cell === "stranger") return attempt(ctx.stranger, await F.sign(sys, actor, fn, [...args, undefined]));
    if (cell === "Q" || cell === "Qfz") return attempt(actor.wallet, await F.sign(sys, actor, fn, [...args, undefined]));
    if (cell === "Qother") return attempt(actor.wallet, await F.sign(sys, actor, fn, [...args, undefined], { key: kit.keyOf(ctx.bob.address) }));
    if (cell === "Qreplay") {
      const data = await F.sign(sys, actor, fn, [...args, undefined]);
      const first = await attempt(actor.wallet, data);
      if (first !== "ok") return first;
      return attempt(actor.wallet, data);
    }
    const b = await kit.blockNumber();
    const data = await F.sign(sys, actor, fn, [...args, { deadlineBlock: b + 2 }]);
    await kit.mineTo(b + 3);
    return attempt(actor.wallet, data);
  }

  it("accounts.authority_table_A3_every_function_x_authority", async () => {
    const Q = { Q: "ok", Qother: "BadSignature", Qreplay: "NonceUsed", Qexp: "Expired" };
    const NA = { Q: "n/a", Qother: "n/a", Qreplay: "n/a", Qexp: "n/a", Qfz: "n/a" };
    const PK = { Ein: "PhoneKeyRequired", Eno: "PhoneKeyRequired", Eexp: "PhoneKeyRequired" };
    const TW = {}; // the tripwire was deleted
    const ann = ctx.ann.address;
    // [label, fn, args (without PQAuth), hasAuth, strongOnly, expected]
    const rows = [
      ["borrow", "borrow", [0, 100n * U], true, true, { ...PK, ...Q, stranger: "NotOpen", Efz: "AccountFrozen", Qfz: "AccountFrozen", ...TW }],
      ["borrow fETH", "borrow", [1, ETH / 50n], true, true, { ...PK, ...Q, stranger: "NotOpen", Efz: "AccountFrozen", Qfz: "AccountFrozen", ...TW }],
      ["setCollateral LP on", "setCollateral", [[0, true], true], true, true, { ...PK, ...Q, stranger: "NotOpen", Efz: "PhoneKeyRequired", Qfz: "ok", ...TW }],
      ["setCollateral fUSD off", "setCollateral", [[0, false], false], true, true, { ...PK, ...Q, stranger: "NotOpen", Efz: "AccountFrozen", Qfz: "AccountFrozen", ...TW }],
      ["repay", "repay", [0, 10n * U], false, false, { Ein: "ok", Eno: "ok", Eexp: "ok", ...NA, stranger: "BadAmount", Efz: "ok" }],
      ["setAutoRepay", "setAutoRepay", [true], false, false, { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...NA, stranger: "NotOpen", Efz: "AccountFrozen" }],
      ["liquidate (pool sale)", "liquidate", [ann, 0, [1, false], MAXU], false, false, { Ein: "NotLiquidatable", Eno: "NotLiquidatable", Eexp: "NotLiquidatable", ...NA, stranger: "NotLiquidatable", Efz: "NotLiquidatable" }],
    ];
    const mism = [];
    const lines = [];
    let tested = 0;
    for (const [label, fn, args, hasAuth, strongOnly, exp] of rows) {
      const line = [label];
      for (const cell of CELLS) {
        const want = exp[cell];
        const out = want === "n/a" ? "n/a" : await runCell(fn, args, cell, hasAuth);
        if (want !== "n/a") tested++;
        line.push(out);
        if (out !== want) mism.push(`${label} [${cell}]: expected ${want}, got ${out}`);
        if (strongOnly && cell.startsWith("E") && out === "ok") mism.push(`CRITICAL ${label} [${cell}] with the wallet key alone`);
      }
      lines.push(line);
    }
    console.log(`      ${"function".padEnd(22)} ${CELLS.map((c) => c.padEnd(16)).join("")}`);
    for (const l of lines) console.log(`      ${l[0].padEnd(22)} ${l.slice(1).map((x) => String(x).slice(0, 15).padEnd(16)).join("")}`);
    console.log(`      cells tested: ${tested}; mismatches: ${mism.length}`);
    expect(mism, mism.join("\n")).to.deep.equal([]);
  });
});
