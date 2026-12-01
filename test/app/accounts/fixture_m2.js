"use strict";
// P13 A2 fixture: the REAL M2 system — KeelParams, KeelLedger, KeelRender (R1 + R2), KeelPolicy, WQOR,
// DepositBoxFactory, KeelPools, ClaimDesk and KeelAccounts (which creates its KeelAccountsExt) — on the base
// MockPqcPrecompile. fUSD has 6 decimals, fETH 18; pool 0 is fETH/fUSD seeded at the design depth (30 fETH /
// 90,000 fUSD) by a Keel account's strong-key first mint, then warmed up.
//
// The manipulating whale: KeelPools' KeelCredit slot is a PoolsModuleHarness (contracts/test/keel/p20), so the
// whale can push the pool by any amount in one call through liquidationSale (the uncapped sale path; equivalent
// to several 10%-depth strong-key swaps in one block). There is no KeelCredit in M2, so nothing else uses the slot.
//
// Deployment order (P17, M2): the M1 order plus KeelPools(ledger, params) before ClaimDesk; KeelAccounts' constructor
// arguments are unchanged (pools now non-zero) and it creates KeelAccountsExt itself (its first CREATE, nonce 1).
// Wiring: ledger.wire(accounts, policy, pools, 0, desk, factory, params); policy.wire(accounts, 0, 0);
// pools.wire(accounts, credit|0); pools.listPool(fETH) (KeelParams has no wiring).
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");
const F = require("./fixture");
const PF = require("../pools/fixture");

const { U, H, ZERO32 } = F;
const WAD = 10n ** 18n;
const ETH = 10n ** 18n;
const RAY2 = 10n ** 54n;
const SEED_UNITS = 1000n;
const MODE = { EVERYDAY: 0, STRONG: 1, LIQUIDATION: 2, AGENT: 3 };

async function deployM2(o = {}) {
  const signers = await ethers.getSigners();
  const [deployer, tripwire, stranger, keeper] = signers;
  const mocks = await kit.installPrecompiles();
  const kat = await kit.registerKat(mocks);
  const fUSD = await kit.deployToken("Decimals6Token", deployer);
  const fETH = await F.deploy("KeelTestToken", ["fETH", "fETH", 18], deployer);

  const params = await F.deploy("KeelParams", [6], deployer);
  const ledger = await F.deploy("KeelLedger", [], deployer);
  const render = await F.deploy("KeelRender", [ledger.target], deployer);
  const policy = await F.deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const wqor = await F.deploy("WQOR", [], deployer);
  const factory = await F.deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const pools = await F.deploy("KeelPools", [ledger.target, params.target], deployer);
  const whaleTool = await F.deploy("PoolsModuleHarness", [U], deployer);

  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await F.deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, pools.target, ethers.ZeroAddress, desk.target, ethers.ZeroAddress,
    params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accounts = await (await ethers.getContractFactory("KeelAccounts", deployer)).deploy(...args, { gasLimit: 30_000_000 });
  await accounts.waitForDeployment();
  if (accounts.target !== predicted) throw new Error("fixture: CREATE prediction failed");
  const ext = await ethers.getContractAt("KeelAccountsExt", await accounts.EXT());
  // clients talk to KeelAccounts with the IKeelAccounts ABI (the A2 functions are reached through its fallback),
  // plus KeelAccounts' own getters and errors
  const accountsC = new ethers.Contract(accounts.target, mergedAbi(), deployer);

  await (await ledger.wire(accounts.target, policy.target, pools.target, ethers.ZeroAddress, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, ethers.ZeroAddress)).wait();
  await (await pools.wire(accounts.target, whaleTool.target)).wait();
  for (const t of [fUSD, fETH]) {
    await (await t.mint(ledger.target, SEED_UNITS)).wait();
    await (await ledger.listMarket(t.target, t === fUSD ? "fUSD" : "fETH")).wait();
  }
  await (await pools.listPool(1)).wait();

  const sys = { deployer, tripwire, stranger, keeper, mocks, kat, ledger, render, policy, params, wqor, factory, pools, whaleTool,
    desk, accounts: accountsC, ext, tokens: [fUSD, fETH], fUSD, fETH, ctorArgs: args };
  sys.kitSystem = { contracts: { KeelAccounts: accountsC } };

  // seed pool 0 at the design depth from a Keel account (strong-key first mint), then warm it up
  const lp = await F.newAccount(sys, { label: "m2-seed-lp" });
  await F.fund(sys, lp.address, (o.seedX ?? 30n) * ETH, 1);
  await F.fund(sys, lp.address, (o.seedU ?? 90_000n) * U, 0);
  await (await F.eq(sys, lp, "addLiquidity", [0, (o.seedX ?? 30n) * ETH, (o.seedU ?? 90_000n) * U, 0n])).wait();
  sys.seedLp = lp;
  await kit.increaseTime(1801);

  // the whale: a Keel account (deposits need an open owner) with deep pockets, pushing through the harness
  sys.whale = await F.newAccount(sys, { label: "m2-whale", session: false });
  return sys;
}

/** KeelAccounts' ABI plus every IKeelAccounts function it reaches through the fallback (A2), plus the extension's errors. */
function mergedAbi() {
  const own = require("../../../artifacts/contracts/app/KeelAccounts.sol/KeelAccounts.json").abi;
  const iface = require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi;
  const ext = require("../../../artifacts/contracts/app/KeelAccountsExt.sol/KeelAccountsExt.json").abi;
  const key = (f) => `${f.type}:${f.name}:${(f.inputs || []).map((i) => i.type).join()}`;
  const seen = new Set(own.map(key));
  const out = [...own];
  for (const f of [...iface, ...ext]) if ((f.type === "function" || f.type === "error") && !seen.has(key(f))) { seen.add(key(f)); if (f.type === "error" || iface.includes(f)) out.push(f); }
  return out;
}

const encP = (sys, fn, args) => sys.pools.interface.encodeFunctionData(fn, args);
async function poolState(sys) {
  const s = await sys.pools.pool(0);
  return { x: s.curveX, y: s.curveU, L: s.lpTotal, sX: s.sharesX, sU: s.sharesU };
}
async function spotWad(sys) { const s = await poolState(sys); return (s.y * WAD) / s.x; }

/** Push pool 0's spot to targetWad with whale capital (deposited as needed). */
async function pushTo(sys, targetWad) {
  const s = await poolState(sys);
  const cur = (s.y * WAD) / s.x;
  if (cur === targetWad) return;
  const buyX = targetWad > cur;
  const amt = PF.amountToSpot(s.x, s.y, targetWad, buyX);
  if (amt === 0n) return;
  await F.fund(sys, sys.whale.address, amt + 10n, buyX ? 0 : 1);
  await (await sys.whaleTool.exec(sys.pools.target, encP(sys, "liquidationSale", [sys.whale.address, 0, !buyX, amt, 0]))).wait();
}

/** Hold the spot at target until pO is within `tol` of it, poking every 30 min. Returns hours taken. */
async function reach(sys, target, tol = 0.002) {
  await pushTo(sys, target);
  for (let i = 0; i < 400; i++) {
    const o = await sys.pools.oracle(0);
    if (Math.abs(Number(o.pOWad) / Number(target) - 1) < tol) return i * 0.5;
    await kit.increaseTime(1800);
    await (await sys.pools.poke(0)).wait();
    await pushTo(sys, target);
  }
  throw new Error("pO never reached the target");
}

/** Keep the spot at target for `seconds`, poking and re-pushing every `step`. */
async function holdFor(sys, target, seconds, step = 6 * H) {
  let left = seconds;
  while (left > 0) {
    const d = Math.min(step, left);
    await kit.increaseTime(d);
    left -= d;
    await (await sys.pools.poke(0)).wait();
    await pushTo(sys, target);
  }
}

/** Parsed Swapped events of KeelPools in a receipt. */
const swapped = (sys, r) => F.events(r, sys.pools, "Swapped");

module.exports = { mergedAbi, WAD, ETH, RAY2, MODE, deployM2, poolState, spotWad, pushTo, reach, holdFor, swapped, ZERO32 };
