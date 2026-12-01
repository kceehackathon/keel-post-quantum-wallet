"use strict";
// The guided coverage tour: one deterministic sequence, run first by every campaign, that reaches with a SUCCESSFUL
// call every selector the random generator reaches only rarely (long holds, the deployer's refused calls, a full
// liquidation ending in socialisation, ...). It is a happy-path walk through the authority table, not an attack, and
// every step is checked by the same invariants as the random sequences (the victim of this sequence is V0, acting as
// its own owner; nobody's key is compromised).
const { ethers } = require("hardhat");
const sdk = require("../../../sdk");
const W = require("./world");
const X = require("./actions");

const { U, E18, WAD } = W;
const MAXU = 2n ** 256n - 1n;
const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };
const H = 3600, D = 86400;

function steps() {
  const S = [];
  const add = (actor, label, f) => S.push({ actor, label, f });
  const acc = (t) => t.sys.accounts;
  const q = async (t, who, fn, args) => { const s = await t.e.signFor(t.A[who].address, fn, args); return t.e.send(t.A[who].wallet, acc(t).target, s.data); };
  const w = (t, who, fn, args) => t.e.send(t.A[who].wallet, acc(t).target, acc(t).interface.encodeFunctionData(fn, args));
  const any = (t, wallet, c, fn, args, o) => t.e.send(wallet, c.target, c.interface.encodeFunctionData(fn, args), o);
  const held = (r) => r.events?.find((x) => x.name === "Held");
  const jump = async (t, dt) => { const l = await t.e.latest(); await t.e.timeTo(l.t + dt); return { ok: true, events: [] }; };
  const keep = {};
  const login = (who) => add(who === "V0" ? "owner" : who, `login ${who}`, async (t) => { const l = await t.e.latest(); return q(t, who, "startSession", [BigInt(l.n + 17_000), null]); });

  add("owner", "postMemo (wallet key)", (t) => w(t, "V0", "postMemo", [ethers.id("memo"), "0x1234"]));
  add("owner", "invalidateNonces", (t) => w(t, "V0", "invalidateNonces", [77n, 1n]));
  add("K", "noteKeyChange(V0)", (t) => any(t, t.A.K.wallet, acc(t), "noteKeyChange", [t.A.V0.address]));
  add("owner", "createLink 5 fUSD", async (t) => { keep.secret = ethers.id("tour-secret"); const r = await q(t, "V0", "createLink", [0, 5n * U, ethers.keccak256(keep.secret), null]); keep.link = r.events?.find((x) => x.name === "LinkCreated")?.args.id; return r; });
  add("O0", "commit to the link", (t) => any(t, t.A.O0.wallet, t.sys.desk, "commit", [ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "bytes32", "address"], [keep.link, keep.secret, t.A.P0.address]))]));
  add("O0", "reveal the link to the payee", (t) => any(t, t.A.O0.wallet, t.sys.desk, "reveal", [keep.link, keep.secret, t.A.P0.address]));
  add("owner", "claimable to O0, then cancelClaimable", async (t) => { const r = await w(t, "V0", "send", [t.A.O0.address, 0, 2n * U, 1, ethers.ZeroHash, EMPTY]); keep.c1 = r.events?.find((x) => x.name === "ClaimableCreated")?.args.id; return r; });
  add("owner", "cancelClaimable", (t) => w(t, "V0", "cancelClaimable", [keep.c1]));
  add("owner", "claimable to O1", async (t) => { const r = await w(t, "V0", "send", [t.A.O1.address, 0, 3n * U, 1, ethers.ZeroHash, EMPTY]); keep.c2 = r.events?.find((x) => x.name === "ClaimableCreated")?.args.id; return r; });
  add("O1", "claim", (t) => any(t, t.A.O1.wallet, t.sys.desk, "claim", [keep.c2]));
  add("owner", "claimable to O0 (left to expire)", async (t) => { const r = await w(t, "V0", "send", [t.A.O0.address, 0, 4n * U, 1, ethers.ZeroHash, EMPTY]); keep.c3 = r.events?.find((x) => x.name === "ClaimableCreated")?.args.id; return r; });
  for (let i = 0; i < 4; i++) add("owner", `held send ${i} (strong key, above qStranger)`, async (t) => { const r = await q(t, "V0", "send", [t.A.O1.address, 0, 1_200n * U, 1, ethers.ZeroHash, null]); keep[`h${i}`] = held(r); return r; });
  add("owner", "cancel held 0 (strong key)", (t) => q(t, "V0", "cancel", [keep.h0.args.heldId, null]));
  add("K", "cancelFor held 1 (relayed strong-key text)", async (t) => { const s = await t.e.signFor(t.A.V0.address, "cancelFor", [t.A.V0.address, keep.h1.args.heldId, null]); return t.e.send(t.A.K.wallet, acc(t).target, s.data); });
  add("time", "+24 h + 1 s", (t) => jump(t, D + 1));
  add("K", "execute held 2", (t) => any(t, t.A.K.wallet, acc(t), "execute", [keep.h2.args.heldId, keep.h2.args.content]));
  add("time", "+8 d", (t) => jump(t, 8 * D));
  add("K", "policy.expire held 3", (t) => any(t, t.A.K.wallet, t.sys.policy, "expire", [keep.h3.args.heldId]));
  add("owner", "lower limits (no signature)", (t) => w(t, "V0", "setLimits", [{ eNewPerDayUsd: 90n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U }, EMPTY]));
  add("owner", "raise limits (strong key, held 48 h)", async (t) => { const r = await q(t, "V0", "setLimits", [{ eNewPerDayUsd: 100n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U }, null]); keep.raise = held(r); return r; });
  add("owner", "savePayee(O0) (held 24 h)", (t) => q(t, "V0", "savePayee", [t.A.O0.address, ethers.ZeroHash, null]));
  add("owner", "removePayee(O0)", (t) => w(t, "V0", "removePayee", [t.A.O0.address]));
  add("owner", "freeze", (t) => w(t, "V0", "freeze", []));
  add("owner", "unfreeze (strong key)", (t) => q(t, "V0", "unfreeze", [null]));
  add("K", "freezeFor(V0) (relayed)", async (t) => { const s = await t.e.signFor(t.A.V0.address, "freezeFor", [t.A.V0.address, null]); return t.e.send(t.A.K.wallet, acc(t).target, s.data); });
  add("owner", "unfreeze again", (t) => q(t, "V0", "unfreeze", [null]));
  add("owner", "endSession", (t) => w(t, "V0", "endSession", []));
  add("owner", "startSession", async (t) => { const l = await t.e.latest(); return q(t, "V0", "startSession", [BigInt(l.n + 17_000), null]); });
  add("time", "+2 d", (t) => jump(t, 2 * D));
  add("K", "execute the raise", (t) => any(t, t.A.K.wallet, acc(t), "execute", [keep.raise.args.heldId, keep.raise.args.content]));
  login("V0");
  add("owner", "everyday swap", (t) => w(t, "V0", "swap", [0, true, 10n * U, 0n, EMPTY]));
  add("owner", "strong-key swap", (t) => q(t, "V0", "swap", [0, false, 10n ** 16n, 0n, null]));
  add("owner", "addLiquidity (strong key)", async (t) => { const s = await t.sys.pools.pool(0); return q(t, "V0", "addLiquidity", [0, 10n ** 17n, (10n ** 17n * s.curveU) / s.curveX + 10n, 0n, null]); });
  add("owner", "removeLiquidity (wallet key)", async (t) => q(t, "V0", "removeLiquidity", [0, (await t.sys.pools.lpOf(0, t.A.V0.address)) / 2n, 0n, 0n, null]));
  add("owner", "zapIn (strong key)", (t) => q(t, "V0", "zapIn", [0, false, 100n * U, 0n, null]));
  add("owner", "setAutoRepay(false) (wallet key)", (t) => w(t, "V0", "setAutoRepay", [false]));
  login("B0");
  add("B0", "borrow 60 fUSD (strong key)", (t) => q(t, "B0", "borrow", [0, 60n * U, null]));
  add("B0", "repay 10 fUSD", (t) => w(t, "B0", "repay", [0, 10n * U]));
  add("B0", "setAutoRepay(true)", (t) => w(t, "B0", "setAutoRepay", [true]));
  add("K", "deposit into B0's box with auto-repay", async (t) => { const box = await t.sys.factory.boxOf(t.A.B0.address); await (await t.sys.fUSD.mint(box, 5n * U)).wait(); return any(t, t.A.K.wallet, t.sys.ledger, "flush", [t.A.B0.address, 0]); });
  add("B0", "setCollateral fUSD on (strong key)", (t) => q(t, "B0", "setCollateral", [[0, false], true, null]));
  add("B0", "setCollateral pool 0 LP on (strong key)", (t) => q(t, "B0", "setCollateral", [[0, true], true, null]));
  // a crash that liquidates B1 completely and leaves bad debt for socialisation
  add("whale", "crash pool 0 to x0.3", async (t) => { for (let i = 0; i < 6; i++) await X.whalePush(t.run, null, 0, (W.P0[0] * 30n) / 100n); return { ok: true, events: [] }; });
  for (let i = 0; i < 16; i++) add("whale", `hold and poke ${i}`, async (t) => { await jump(t, 1800); await any(t, t.A.K.wallet, t.sys.pools, "poke", [0]); await X.whalePush(t.run, null, 0, (W.P0[0] * 30n) / 100n); return { ok: true, events: [] }; });
  add("K", "noteUnhealthy(B1)", (t) => any(t, t.A.K.wallet, t.sys.credit, "noteUnhealthy", [t.A.B1.address]));
  add("time", "+31 min", (t) => jump(t, 31 * 60));
  login("L");
  add("L", "pool-sale liquidation of B1 by L", (t) => w(t, "L", "liquidate", [t.A.B1.address, 0, [1, false], MAXU]));
  for (let i = 0; i < 24; i++) add("K", `pool-sale liquidation of B1 (${i})`, async (t) => { const r = await w(t, "K", "liquidate", [t.A.B1.address, 0, [1, false], MAXU]); return r.ok ? r : { ok: true, events: [] }; });
  add("K", "socialise B1's bad debt", (t) => any(t, t.A.K.wallet, t.sys.credit, "socialise", [t.A.B1.address, 0]));
  add("whale", "restore pool 0", async (t) => { for (let i = 0; i < 6; i++) await X.whalePush(t.run, null, 0, W.P0[0]); return { ok: true, events: [] }; });
  add("K", "pools.fold", (t) => any(t, t.A.K.wallet, t.sys.pools, "fold", [0]));
  add("K", "pokeCeiling(1)", (t) => any(t, t.A.K.wallet, t.sys.credit, "pokeCeiling", [1]));
  add("K", "refreshAttribution(B0)", (t) => any(t, t.A.K.wallet, t.sys.credit, "refreshAttribution", [t.A.B0.address]));
  add("O0", "donate fUSD to the ledger", async (t) => { await (await t.sys.fUSD.mint(t.A.O0.address, 1_000n)).wait(); return t.e.send(t.A.O0.wallet, t.sys.fUSD.target, t.e.ifs.ERC20.encodeFunctionData("transfer", [t.sys.ledger.target, 1_000n]), { key: "ERC20.transfer (donation)" }); });
  add("K", "sweepToReserve(0)", (t) => any(t, t.A.K.wallet, t.sys.ledger, "sweepToReserve", [0]));
  add("O0", "WQOR deposit", (t) => any(t, t.A.O0.wallet, t.sys.wqor, "deposit", [], { value: 10n ** 16n }));
  add("O0", "WQOR transfer", (t) => any(t, t.A.O0.wallet, t.sys.wqor, "transfer", [t.A.O1.address, 10n ** 15n]));
  add("O0", "WQOR withdraw", (t) => any(t, t.A.O0.wallet, t.sys.wqor, "withdraw", [10n ** 15n]));
  add("O0", "factory.deploy + native into V0's box + wrapNative", async (t) => { await any(t, t.A.O0.wallet, t.sys.factory, "deploy", [t.A.V0.address]); const box = await t.sys.factory.boxOf(t.A.V0.address); t.e.regBox(box); await t.e.send(t.A.O0.wallet, box, "0x", { value: 10n ** 16n, key: "DepositBox.<value>" }); return t.e.send(t.A.O0.wallet, box, t.e.ifs.DepositBox.encodeFunctionData("wrapNative", [])); });
  add("K", "flush V0's WQOR", (t) => any(t, t.A.K.wallet, t.sys.ledger, "flush", [t.A.V0.address, 3]));
  // the deployer after the seal: every entry point it ever had, and the deleted KeelParams setters, must revert
  add("deployer", "after the seal: list, wire, seal and the deleted admin setters all revert", async (t) => {
    const r = { pick: (a) => a[0], int: (lo) => lo };
    let okN = 0, n = 0;
    for (const [c, fn, args] of X.deployerCalls(t.run, r)) {
      n++;
      const res = await t.e.send(t.sys.deployer, c.target, c.interface.encodeFunctionData(fn, args));
      if (res.ok) { okN++; t.run.unexpected.push({ msg: `tour: deployer ${fn} succeeded after the seal`, cls: "C10" }); }
    }
    return okN === 0 ? { ok: true, events: [] } : { ok: false, err: `${okN}/${n} deployer calls succeeded` };
  });
  add("time", "+7 d + 1 s", (t) => jump(t, 7 * D + 1));
  add("time", "+7 d", (t) => jump(t, 7 * D));
  add("owner", "re-login after the holds", async (t) => { const l = await t.e.latest(); return q(t, "V0", "startSession", [BigInt(l.n + 17_000), null]); });
  add("time", "+30 d (the claimable expires)", (t) => jump(t, 30 * D));
  add("K", "desk.expire", (t) => any(t, t.A.K.wallet, t.sys.desk, "expire", [keep.c3]));
  add("N0", "newcomer opens without a safe account", async (t) => { const s = await t.e.signFor(t.A.N0.address, "open", [ethers.ZeroHash, ethers.ZeroAddress, null]); return t.e.send(t.A.N0.wallet, acc(t).target, s.data); });
  add("owner", "sheetMove V0 to its safe account", async (t) => { const r = await any(t, t.A.O0.wallet, acc(t), "sheetMove", [t.A.V0.address, t.A.V0.sheet.pre(1)]); if (r.ok) t.A.V0.sheetIdx = 1; return r; });
  add("owner", "V3 (no debt) moves with the sheet", async (t) => { const r = await any(t, t.A.O0.wallet, acc(t), "sheetMove", [t.A.V3.address, t.A.V3.sheet.pre(1)]); if (r.ok) t.A.V3.sheetIdx = 1; return r; });
  add("owner", "V2 repays", (t) => w(t, "V2", "repay", [0, 10n * U]));
  return S;
}

module.exports = { steps };
