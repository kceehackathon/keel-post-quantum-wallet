"use strict";
// P13 A3 fixture: the REAL M3 system — KeelParams, KeelLedger, KeelRender (R1 + R2 + R3), KeelPolicy, WQOR,
// DepositBoxFactory, KeelPools, KeelCredit, ClaimDesk and KeelAccounts (which creates its KeelAccountsExt) — on the
// base MockPqcPrecompile with real ML-DSA-87 signatures. fUSD has 6 decimals, fETH 18; pool 0 is fETH/fUSD seeded at
// the design depth (30 fETH / 90,000 fUSD) by a Keel account's strong-key first mint, the collateral ceiling's
// ratchet is started right after it (keeper pokeCeiling), a saver deposits 300,000 fUSD (cash to borrow) and the
// market is warmed for 26 h with hourly keeper pokes.
//
// The manipulating whale trades ONLY through KeelAccounts, as the model's whale does (MODEL_FINDINGS: "the whale
// trades only through Keel, with sybil accounts"): strong-key swaps of at most 9.9% of the input reserve, each sized
// so that its fee-inclusive anchor loss fits the sybil's remaining qStranger (1,000 a day), spread over as many
// sybil accounts as the push needs. KeelPools' credit slot is the real KeelCredit, so there is no uncapped push.
//
// Deployment order (P17, M3): the M2 order plus KeelCredit(ledger, pools, params, policy) before ClaimDesk;
// KeelAccounts' constructor arguments are unchanged (credit now non-zero). Wiring: ledger.wire(accounts, policy,
// pools, credit, desk, factory, params); policy.wire(accounts, 0, credit); pools.wire(accounts, credit);
// credit.wire(accounts); pools.listPool(fETH); reserve seed; first mint;
// credit.pokeCeiling(fETH) right after it (keepers: and at least daily).
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");
const F = require("./fixture");
const M = require("./fixture_m2");
const PF = require("../pools/fixture");

const { U, H, Dest, ZERO32, EMPTY } = F;
const { WAD, ETH, RAY2 } = M;
const SEED_UNITS = 1000n;
const P0 = 3_000n * U * WAD / ETH; // 3,000 fUSD per fETH (fUSD base units per fETH base unit x 1e18)
const LIQ = {}; // the liquidation mode argument was deleted with mode A (FORMAL_SAFETY C2): kept empty for old imports
const MAXU = 2n ** 256n - 1n;

/** IKeelAccounts + KeelAccounts' getters + every module error, so rv() and parseError find any revert. */
function mergedAbi() {
  const abi = M.mergedAbi();
  const credit = require("../../../artifacts/contracts/app/KeelCredit.sol/KeelCredit.json").abi;
  const seen = new Set(abi.filter((f) => f.type === "error").map((f) => f.name));
  for (const f of credit) if (f.type === "error" && !seen.has(f.name)) { seen.add(f.name); abi.push(f); }
  return abi;
}

async function deployM3(o = {}) {
  const [deployer, tripwire, stranger, keeper] = await ethers.getSigners();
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
  const credit = await F.deploy("KeelCredit", [ledger.target, pools.target, params.target, policy.target], deployer);

  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await F.deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, pools.target, credit.target, desk.target, ethers.ZeroAddress,
    params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accounts = await (await ethers.getContractFactory("KeelAccounts", deployer)).deploy(...args, { gasLimit: 30_000_000 });
  await accounts.waitForDeployment();
  if (accounts.target !== predicted) throw new Error("fixture: CREATE prediction failed");
  const ext = await ethers.getContractAt("KeelAccountsExt", await accounts.EXT());
  const accountsC = new ethers.Contract(accounts.target, mergedAbi(), deployer);

  await (await ledger.wire(accounts.target, policy.target, pools.target, credit.target, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, credit.target)).wait();
  await (await pools.wire(accounts.target, credit.target)).wait();
  await (await credit.wire(accounts.target)).wait();
  for (const t of [fUSD, fETH]) {
    await (await t.mint(ledger.target, SEED_UNITS)).wait();
    await (await ledger.listMarket(t.target, t === fUSD ? "fUSD" : "fETH")).wait();
  }
  await (await pools.listPool(1)).wait();
  // fUSD reserve seed (D63): 2,000 fUSD swept into the reserve
  await (await fUSD.mint(ledger.target, 2_000n * U)).wait();
  await (await ledger.sweepToReserve(0)).wait();

  const sys = { deployer, tripwire, stranger, keeper, mocks, kat, ledger, render, policy, params, wqor, factory, pools, credit,
    desk, accounts: accountsC, ext, tokens: [fUSD, fETH], fUSD, fETH, ctorArgs: args, sybils: [] };
  sys.kitSystem = { contracts: { KeelAccounts: accountsC } };

  const lp = await F.newAccount(sys, { label: "m3-seed-lp", session: false });
  await F.fund(sys, lp.address, (o.seedX ?? 30n) * ETH, 1);
  await F.fund(sys, lp.address, (o.seedU ?? 90_000n) * U, 0);
  await (await F.eq(sys, lp, "addLiquidity", [0, (o.seedX ?? 30n) * ETH, (o.seedU ?? 90_000n) * U, 0n])).wait();
  await (await credit.connect(keeper).pokeCeiling(1)).wait();
  sys.seedLp = lp;
  sys.saver = await F.newAccount(sys, { label: "m3-saver", session: false });
  await F.fund(sys, sys.saver.address, (o.savers ?? 300_000n) * U, 0);
  await warm(sys, o.warm ?? 26 * H);
  return sys;
}

/** Keeper: poke the pool and the ceiling ratchet. */
async function keeperPoke(sys) {
  await (await sys.pools.connect(sys.keeper).poke(0)).wait();
  await (await sys.credit.connect(sys.keeper).pokeCeiling(1)).wait();
}
/** `seconds` of hourly keeper pokes. */
async function warm(sys, seconds, step = H) {
  for (let t = 0; t < seconds; t += step) { await kit.increaseTime(Math.min(step, seconds - t)); await keeperPoke(sys); }
}

async function poolState(sys) { const s = await sys.pools.pool(0); return { x: s.curveX, y: s.curveU, L: s.lpTotal, sX: s.sharesX, sU: s.sharesU }; }
async function spotWad(sys) { const s = await poolState(sys); return (s.y * WAD) / s.x; }

// ---------------------------------------------------------------- the whale (sybils, strong-key swaps only)

let sybilN = 0;
async function sybil(sys) {
  const s = await F.newAccount(sys, { label: `m3-whale-${++sybilN}`, session: false });
  sys.sybils.push(s);
  return s;
}

/** fUSD loss of a strong-key swap of `a` at the current state (KeelPools' STRONG anchors), and its output. */
async function quote(sys, buyX, a) {
  const s = await poolState(sys);
  const o = await sys.pools.oracle(0), e = await sys.pools.oracleExt(0);
  const inEff = (a * 9970n) / 10000n;
  if (buyX) {
    const out = (s.x * inEff) / (s.y + inEff);
    const lo = e.floorWad < o.low24Wad ? e.floorWad : o.low24Wad;
    const v = (out * lo) / WAD;
    return { out, loss: a > v ? a - v : 0n };
  }
  const out = (s.y * inEff) / (s.x + inEff);
  const hi = e.peakWad > o.high24Wad ? e.peakWad : o.high24Wad;
  const v = (a * hi) / WAD;
  return { out, loss: v > out ? v - out : 0n };
}

/**
 * Push pool 0's spot to within `tol` of targetWad by strong-key swaps of sybil accounts (each swap <= 9.9% of the
 * input reserve, its anchor loss <= 95% of the sybil's remaining qStranger). Returns the number of swaps.
 */
async function pushTo(sys, targetWad, tol = 2n) {
  let swaps = 0;
  for (let guard = 0; guard < 2000; guard++) {
    const s = await poolState(sys);
    const cur = (s.y * WAD) / s.x;
    const d = cur > targetWad ? cur - targetWad : targetWad - cur;
    if (d * 1000n <= targetWad * tol) return swaps;
    const buyX = targetWad > cur;
    let amt = PF.amountToSpot(s.x, s.y, targetWad, buyX);
    const cap = ((buyX ? s.y : s.x) * 99n) / 1000n;
    if (amt > cap) amt = cap;
    if (amt === 0n) return swaps;
    // a sybil with allowance left
    let w = null, left = 0n;
    const now = await kit.now();
    // sybils created after a snapshot the test reverted to no longer exist on chain
    const live = [];
    for (const c of sys.sybils) if (await sys.accounts.isOpen(c.address)) live.push(c);
    sys.sybils = live;
    for (const c of sys.sybils) {
      if (c.exhaustedAt && now - c.exhaustedAt < 86_400) continue;
      const q = (await sys.policy.allowancesOf(c.address)).qStrangerDay;
      if (q > 20n * U) { w = c; left = q; break; }
    }
    if (!w) { w = await sybil(sys); left = 1_000n * U; }
    for (let k = 0; k < 60; k++) { const { loss } = await quote(sys, buyX, amt); if (loss * 100n <= left * 95n) break; amt = (amt * 2n) / 3n; }
    if (amt === 0n) continue;
    const have = await F.bal(sys, w.address, buyX ? 0 : 1);
    if (have < amt) await F.fund(sys, w.address, amt - have + (buyX ? 10n * U : 10n ** 15n), buyX ? 0 : 1);
    try {
      // explicit gas limit: after evm_increaseTime the node's estimate can miss the cost of rolling buckets over
      await (await F.sendData(sys, w.wallet, await F.sign(sys, w, "swap", [0, buyX, amt, 0n]), { gasLimit: 3_000_000 })).wait();
      swaps++;
    } catch (e) {
      if (!String(e.message).includes("LimitExceeded")) throw e;
      w.exhaustedAt = await kit.now(); // its allowance is used up for today: skip it for 24 h
      if (w.exhaustedAt && left === 1_000n * U) throw new Error(`whale: a fresh sybil cannot swap ${amt}: ${e.message.slice(0, 120)}`);
    }
  }
  throw new Error("whale pushTo did not converge");
}

/** Hold the spot at target until pO is within `tol` of it, poking every 30 min. Returns hours taken. */
async function reach(sys, target, tol = 0.003, maxH = 40) {
  await pushTo(sys, target);
  for (let i = 0; i < maxH * 2; i++) {
    const o = await sys.pools.oracle(0);
    if (Math.abs(Number(o.pOWad) / Number(target) - 1) < tol) return i * 0.5;
    await kit.increaseTime(1800);
    await keeperPoke(sys);
    await pushTo(sys, target);
  }
  throw new Error("pO never reached the target");
}

/** Keep the spot at target for `seconds`, poking and re-pushing every `step` (and running keepers if given). */
async function holdFor(sys, target, seconds, step = 3 * H, keepers) {
  let left = seconds;
  while (left > 0) {
    const d = Math.min(step, left);
    await kit.increaseTime(d);
    left -= d;
    await keeperPoke(sys);
    await pushTo(sys, target);
    if (keepers) await keepers();
  }
}

// ---------------------------------------------------------------- credit helpers

const health = async (sys, a) => { const h = await sys.credit.healthOf(a); return { hCf: h.hCfBps, hLt: h.hLtBps }; };
const debtOf = async (sys, a, asset = 0) => (await sys.ledger.debtOf(asset, a)).amount;

/** KeelConstants.MAX_BORROW_LIMIT_FUSD in the fixture's fUSD units. */
const MAX_BORROW_LIMIT = 1_000_000n * U;

/**
 * The owner switches borrowing on (P13 A3b): a strong-key setLimits raising only the borrow limit to `limitUsd`
 * (RAISE_LIMITS, held 48 h), keeper pokes every 6 h while it waits, then anyone executes it. Returns the held item.
 */
async function enableBorrowing(sys, acct, limitUsd = MAX_BORROW_LIMIT) {
  const cur = await sys.policy.limitsOf(acct.address);
  const l = { eNewPerDayUsd: cur.eNewPerDayUsd, ePayeePerDayUsd: cur.ePayeePerDayUsd, eSwapPerDayUsd: cur.eSwapPerDayUsd,
    eBorrowMaxUsd: limitUsd, dailyTotalUsd: cur.dailyTotalUsd };
  const h = F.held(sys, await (await F.eq(sys, acct, "setLimits", [l])).wait());
  if (!h) throw new Error("enableBorrowing: the raise was not held");
  await warm(sys, h.readyAt - (await kit.now()) + 1, 6 * H);
  await (await sys.accounts.connect(sys.keeper).execute(h.heldId, h.content)).wait();
  return h;
}

/** A funded Keel account that calls liquidations (pool sale only: its own balance is never used). */
async function liquidator(sys, label = "m3-liq", fundsU = 200_000n) {
  const l = await F.newAccount(sys, { label, sessionBlocks: 17_000 });
  await F.fund(sys, l.address, fundsU * U, 0);
  return l;
}

/**
 * Keepers: note the account unhealthy, and if noted >= 30 min ago and still unhealthy, liquidate in mode B (pool sale)
 * against fETH (or LP) collateral. Returns the number of slices done.
 */
async function keeperLiquidate(sys, account, { by, colls = [[1, false], [0, true]], maxSlices = 8 } = {}) {
  const caller = by ?? sys.keeper;
  let n = 0;
  await (await sys.credit.connect(caller).noteUnhealthy(account)).wait();
  for (let i = 0; i < maxSlices; i++) {
    let done = false;
    for (const c of colls) {
      try {
        await (await sys.accounts.connect(caller).liquidate(account, 0, c, MAXU, { gasLimit: 3_000_000 })).wait();
        n++; done = true; break;
      } catch (_) { /* not eligible for this collateral */ }
    }
    if (!done) break;
  }
  return n;
}

module.exports = {
  P0, LIQ, MAXU, WAD, ETH, RAY2, deployM3, mergedAbi, keeperPoke, warm, poolState, spotWad, pushTo, reach, holdFor, quote,
  sybil, health, debtOf, liquidator, keeperLiquidate, enableBorrowing, MAX_BORROW_LIMIT, Dest, ZERO32, EMPTY,
};
