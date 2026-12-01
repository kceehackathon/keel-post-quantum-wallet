"use strict";
// P13 A2 authority table: swap, addLiquidity, removeLiquidity, zapIn x the same eight contexts as the A1 table
// (authority.test.js), on the REAL M2 system. Expected outcomes follow the M2 rules: the wallet key
// may swap and remove liquidity inside a session, never add or zap; the strong key may do all four.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const M = require("./fixture_m2");

const { EMPTY, U } = F;
const { ETH, WAD } = M;
const CELLS = ["Ein", "Eno", "Eexp", "Q", "Qother", "Qreplay", "Qexp", "stranger"];

describe("accounts A2: authority table (real M2 system)", function () {
  let sys, base, ctx;
  before(async () => {
    sys = await M.deployM2();
    const ann = await F.newAccount(sys, { label: "a2auth-ann", sessionBlocks: 15_000 });
    const bob = await F.newAccount(sys, { label: "a2auth-bob", sessionBlocks: 15_000 });
    await F.fund(sys, ann.address, 20_000n * U, 0);
    await F.fund(sys, ann.address, 5n * ETH, 1);
    const spot = await M.spotWad(sys);
    await (await F.eq(sys, ann, "addLiquidity", [0, ETH, (ETH * spot) / WAD + 10n, 0n])).wait();
    const lp = await sys.pools.lpOf(0, ann.address);
    const stranger = ethers.Wallet.createRandom().connect(ethers.provider);
    await kit.rpc("hardhat_setBalance", [stranger.address, "0x" + (10n ** 21n).toString(16)]);
    ctx = { ann, bob, stranger, spot, lp };
    base = await kit.rpc("evm_snapshot");
  });

  function errName(e) {
    const d = e.data ?? e.error?.data ?? e.info?.error?.data;
    if (!d || d === "0x") return `revert(${(e.shortMessage ?? e.message).slice(0, 60)})`;
    for (const c of [sys.accounts, sys.policy, sys.ledger, sys.desk, sys.render, sys.pools]) {
      try { const p = c.interface.parseError(d); if (p) return p.name; } catch (_) { /* next */ }
    }
    return `unknown(${d.slice(0, 10)})`;
  }
  const attempt = async (wallet, data) => {
    try { await (await wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 3_000_000 })).wait(); return "ok"; } catch (e) {
      try { await ethers.provider.call({ from: wallet.address, to: sys.accounts.target, data, gasLimit: 3_000_000 }); } catch (e2) { return errName(e2); }
      return errName(e);
    }
  };

  async function runCell(fn, args, cell) {
    await kit.rpc("evm_revert", [base]);
    base = await kit.rpc("evm_snapshot");
    const actor = ctx.ann;
    if (cell === "Eno") await (await actor.c.endSession()).wait();
    if (cell === "Eexp") {
      const u = (await kit.blockNumber()) + 3;
      await (await F.eq(sys, actor, "startSession", [u])).wait();
      await kit.mineTo(u + 1);
    }
    if (cell.startsWith("E")) return attempt(actor.wallet, sys.accounts.interface.encodeFunctionData(fn, [...args, EMPTY]));
    if (cell === "stranger") return attempt(ctx.stranger, await F.sign(sys, actor, fn, [...args, undefined]));
    if (cell === "Q") return attempt(actor.wallet, await F.sign(sys, actor, fn, [...args, undefined]));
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

  it("accounts.authority_table_A2_every_function_x_authority", async () => {
    const Q = { Q: "ok", Qother: "BadSignature", Qreplay: "NonceUsed", Qexp: "Expired" };
    const small = ETH / 100n;
    const rows = [
      ["swap buy", "swap", [0, true, 50n * U, 0n], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Q, stranger: "NotOpen" }],
      ["swap sell", "swap", [0, false, small, 0n], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Q, stranger: "NotOpen" }],
      ["addLiquidity", "addLiquidity", [0, small, (small * ctx.spot) / WAD + 10n, 0n], { Ein: "PhoneKeyRequired", Eno: "PhoneKeyRequired", Eexp: "PhoneKeyRequired", ...Q, stranger: "NotOpen" }],
      ["removeLiquidity", "removeLiquidity", [0, ctx.lp / 100n, 0n, 0n], { Ein: "ok", Eno: "NoSession", Eexp: "NoSession", ...Q, stranger: "NotOpen" }],
      ["zapIn", "zapIn", [0, false, 100n * U, 0n], { Ein: "PhoneKeyRequired", Eno: "PhoneKeyRequired", Eexp: "PhoneKeyRequired", ...Q, stranger: "NotOpen" }],
    ];
    const mism = [];
    const lines = [];
    let tested = 0;
    for (const [label, fn, args, exp] of rows) {
      const line = [label];
      for (const cell of CELLS) {
        const out = await runCell(fn, args, cell);
        tested++;
        line.push(out);
        if (out !== exp[cell]) mism.push(`${label} [${cell}]: expected ${exp[cell]}, got ${out}`);
        if (cell.startsWith("E") && out === "ok" && (fn === "addLiquidity" || fn === "zapIn")) mism.push(`CRITICAL ${label} [${cell}] with the wallet key alone`);
      }
      lines.push(line);
    }
    console.log(`      ${"function".padEnd(18)} ${CELLS.map((c) => c.padEnd(18)).join("")}`);
    for (const l of lines) console.log(`      ${l[0].padEnd(18)} ${l.slice(1).map((x) => String(x).slice(0, 17).padEnd(18)).join("")}`);
    console.log(`      cells tested: ${tested}; mismatches: ${mism.length}`);
    expect(mism, mism.join("\n")).to.deep.equal([]);
  });
});
