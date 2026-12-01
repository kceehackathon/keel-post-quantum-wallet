"use strict";
// P30 test fixture: the REAL KeelLedger, KeelParams, KeelPools, KeelPolicy and KeelCredit, wired to
// CreditAccountsStandIn (contracts/test/keel/p30) in place of KeelAccounts. The stand-in enforces "Approver key only"
// for borrow and collateral toggles, applies the health rule after value-reducing actions, and drives scenarios.
const { ethers } = require("hardhat");
const { rpc } = require("../helpers/time");

const WAD = 10n ** 18n;
const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const BPS = 10000n;
const INF = 2n ** 128n - 1n;
const MAXU = 2n ** 256n - 1n;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const MODE = { EVERYDAY: 0, STRONG: 1, LIQUIDATION: 2, AGENT: 3 };
const LIQ = { B: 1 }; // the pool sale is the only liquidation (repay-and-take and liquidator mode deleted, FORMAL_SAFETY C2)
const AUTH = { NONE: 0, E: 1, EQ: 2, QR: 3, G: 4, W: 5, A: 6, R: 7, ANY: 8, AGENT: 9 };
const ceilDiv = (a, b) => (a + b - 1n) / b;

async function deploy(name, args = [], signer) {
  const f = await ethers.getContractFactory(name, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

let holderN = 0;
/** A fresh holder address (ledger holders never sign: the stand-in is KeelAccounts). */
const newHolder = (tag = "h") => ethers.getAddress("0x" + ethers.keccak256(ethers.toUtf8Bytes(`p30/${tag}/${++holderN}`)).slice(26));

/**
 * @param {object} [o]
 * @param {number} [o.fusdDecimals] default 18 (as the reference model's design world)
 * @param {number[]} [o.xDecimals] decimals of assets 1..3 (default [18, 18, 18])
 * @param {function} [o.tokenFactory] (i) => token contract or null
 * @param {bigint|number} [o.reserve] fUSD reserve seed in whole fUSD (default 2,000, D63)
 * @param {boolean} [o.tunableParams] use KeelParamsTunable (TEST ONLY, starts at the real KeelParams values, settable by
 *   anyone) so a unit test can explore other parameter values; default: the real, fixed KeelParams
 */
async function setup(o = {}) {
  const [deployer, admin, , tripwire, stranger, claimDesk, guardians, ...others] = await ethers.getSigners();
  const fusdDec = o.fusdDecimals ?? 18;
  const xDec = o.xDecimals ?? [18, 18, 18];
  const U = 10n ** BigInt(fusdDec);
  const ledger = await deploy("KeelLedger", [], deployer);
  const wqor = await deploy("WQOR", [], deployer);
  const factory = await deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const realParams = await deploy("KeelParams", [fusdDec], deployer);
  const params = o.tunableParams ? await deploy("KeelParamsTunable", [realParams.target], deployer) : realParams;
  const pools = await deploy("KeelPools", [ledger.target, params.target], deployer);
  const policy = await deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const acct = await deploy("CreditAccountsStandIn", [], deployer);
  const credit = await deploy("KeelCredit", [ledger.target, pools.target, params.target, policy.target], deployer);
  await (await ledger.wire(acct.target, policy.target, pools.target, credit.target, claimDesk.address, factory.target, params.target)).wait();
  await (await policy.wire(acct.target, guardians.address, credit.target)).wait();
  await (await pools.wire(acct.target, credit.target)).wait();
  await (await credit.wire(acct.target)).wait();
  await (await acct.setup(pools.target, credit.target, policy.target, ledger.target, params.target)).wait();
  const tokens = [];
  const decs = [fusdDec, ...xDec];
  const syms = ["fUSD", "fETH", "fBTC", "WQOR"];
  for (let i = 0; i < 4; i++) {
    const custom = o.tokenFactory ? await o.tokenFactory(i, decs[i]) : null;
    const t = custom ?? (await deploy("KeelTestToken", [syms[i], syms[i], decs[i]], deployer));
    await (await t.mint(deployer.address, 1000n)).wait();
    await (await t.transfer(ledger.target, 1000n)).wait();
    await (await ledger.listMarket(t.target, syms[i])).wait();
    tokens.push(t);
  }
  for (let a = 1; a <= 3; a++) await (await pools.listPool(a)).wait();
  const ctx = { deployer, admin, tripwire, stranger, claimDesk, guardians, others, ledger, params, pools, policy, acct, credit, factory, tokens, U, decs };
  const reserve = BigInt(o.reserve ?? 2000);
  if (reserve > 0n) {
    await (await tokens[0].mint(ledger.target, reserve * U)).wait();
    await (await ledger.sweepToReserve(0)).wait();
  }
  return ctx;
}

const unitOf = (ctx, a) => 10n ** BigInt(ctx.decs[a]);
const usd = (ctx, n) => BigInt(Math.round(Number(n) * 1e6)) * ctx.U / 1_000_000n;
const amt = (ctx, a, n) => BigInt(Math.round(Number(n) * 1e6)) * unitOf(ctx, a) / 1_000_000n;

/** Deposit `amount` of asset `a` for `owner` (mint into its box, flush). */
async function deposit(ctx, owner, a, amount) {
  if (amount === 0n) return;
  const box = await ctx.factory.boxOf(owner);
  await (await ctx.tokens[a].mint(box, amount)).wait();
  await (await ctx.ledger.connect(ctx.stranger).flush(owner, a)).wait();
}

async function poolState(ctx, p) {
  const s = await ctx.pools.pool(p);
  return { x: s.curveX, y: s.curveU, L: s.lpTotal, sX: s.sharesX, sU: s.sharesU, asset: Number(s.x) };
}
async function spotWad(ctx, p) { const s = await poolState(ctx, p); return (s.y * WAD) / s.x; }
async function oracle(ctx, p) {
  const o = await ctx.pools.oracle(p);
  const e = await ctx.pools.oracleExt(p);
  return { spot: o.spotWad, twap: o.twapWad, pO: o.pOWad, low24: o.low24Wad, high24: o.high24Wad, kNow: o.kNow, k6h: o.k6h, kMin24: o.kMin24,
    low7d: e.low7dWad, high7d: e.high7dWad, kMin7d: e.kMin7d, peak: e.peakWad, floor: e.floorWad, bornAt: e.bornAt };
}
async function sup(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[1]; }
async function supShares(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[0]; }
async function debt(ctx, a, h) { return (await ctx.ledger.debtOf(a, h))[1]; }
async function mkt(ctx, a) {
  const m = await ctx.ledger.market(a);
  return { cash: m.cash, S: m.supplyShares, D: m.debtShares, I: m.supplyIndex, B: m.borrowIndex, reserve: m.reserve, LF: m.lossFactor };
}
async function health(ctx, h) { const r = await ctx.credit.healthOf(h); return { hCf: r.hCfBps, hLt: r.hLtBps }; }

/** Raw storage of KeelCredit (layout: 0 accounts, 1 _snap, 2 _noted, 3 _ceil, 4..11 _used). */
const coder = ethers.AbiCoder.defaultAbiCoder();
async function slotAt(ctx, key, keyType, slot) {
  const pos = ethers.keccak256(coder.encode([keyType, "uint256"], [key, slot]));
  return BigInt(await ethers.provider.getStorage(ctx.credit.target, pos));
}
/** The ratchet state of asset a: { v, t }. */
async function ceilState(ctx, a) {
  const w = await slotAt(ctx, a, "uint8", 3);
  return { v: w & (2n ** 128n - 1n), t: (w >> 128n) & (2n ** 64n - 1n) };
}
/** An account's attribution snapshot: { val, mask }. */
async function snapOf(ctx, h) {
  const w = await slotAt(ctx, h, "address", 1);
  return { val: w & (2n ** 128n - 1n), mask: Number((w >> 128n) & 255n) };
}
async function usedOf(ctx, a) { return BigInt(await ethers.provider.getStorage(ctx.credit.target, 4 + a)); }

// ---- time
async function nowTs() { const b = await ethers.provider.getBlock("latest"); return Number(b.timestamp); }
/** Set the next block's timestamp (strictly later than the latest). */
async function at(t) { await rpc("evm_setNextBlockTimestamp", [t]); }
async function advance(seconds) { await rpc("evm_increaseTime", [seconds]); await rpc("evm_mine", []); }

// ---- account actions through the stand-in
const A = (ctx) => ctx.acct;
async function setColl(ctx, h, id, on = true, isPool = false) { await (await A(ctx).setCollateral(h, id, isPool, on, true)).wait(); }
async function borrow(ctx, h, a, amount) { await (await A(ctx).borrow(h, a, amount, true)).wait(); }
async function repay(ctx, h, a, amount) { await (await A(ctx).repay(h, a, amount)).wait(); }
async function swap(ctx, h, p, buyX, amountIn) { await (await A(ctx).swap(h, p, buyX, amountIn, 0)).wait(); }
async function whaleSwap(ctx, h, p, buyX, amountIn) { await (await A(ctx).whaleSwap(h, p, buyX, amountIn)).wait(); }
async function pushTo(ctx, whale, p, targetWad) { await (await A(ctx).pushTo(whale, p, targetWad)).wait(); }
async function addLiq(ctx, h, p, x, u) { await (await A(ctx).addLiquidity(h, p, x, u)).wait(); }
async function removeLiq(ctx, h, p, lp) { await (await A(ctx).removeLiquidity(h, p, lp)).wait(); }
async function liquidate(ctx, liquidator, h, debtAsset, collId, mode, { isPool = false, maxRepay = MAXU } = {}) {
  if (mode !== LIQ.B) throw new Error("only the pool sale exists (mode A was deleted)");
  return A(ctx).liquidate(liquidator, h, debtAsset, collId, isPool, maxRepay);
}
async function pokeAll(ctx) { await (await A(ctx).pokeAll()).wait(); }

/** A whale with deep pockets in fUSD and every X (deposited once). */
async function whale(ctx, tag = "whale", usdN = 100_000_000, xN = 100_000) {
  const w = newHolder(tag);
  await deposit(ctx, w, 0, usd(ctx, usdN));
  for (let a = 1; a <= 3; a++) await deposit(ctx, w, a, amt(ctx, a, xN));
  return w;
}

/** Seed pool p with (x, u) base units from a fresh LP holder (strong-key first mint). */
async function seedPool(ctx, p, x, u, lpHolder) {
  const h = lpHolder ?? newHolder("lp");
  await deposit(ctx, h, p + 1, x);
  await deposit(ctx, h, 0, u);
  await addLiq(ctx, h, p, x, u);
  return h;
}

/**
 * The model's design world: pool 0 = 30 fETH / 90,000 fUSD (allPools: + fBTC 1.5 / 90,000, WQOR 45,000 / 45,000),
 * a saver with 300,000 fUSD, then `warm` seconds of keeper pokes (flat market).
 */
async function designWorld(ctx, o = {}) {
  ctx.lp0 = newHolder("lp0");
  await seedPool(ctx, 0, amt(ctx, 1, o.poolX ?? 30), usd(ctx, o.poolU ?? 90000), ctx.lp0);
  if (o.allPools) {
    await seedPool(ctx, 1, amt(ctx, 2, 1.5), usd(ctx, 90000), ctx.lp0);
    await seedPool(ctx, 2, amt(ctx, 3, 45000), usd(ctx, 45000), ctx.lp0);
  }
  ctx.saver = newHolder("saver");
  if ((o.savers ?? 300000) > 0) await deposit(ctx, ctx.saver, 0, usd(ctx, o.savers ?? 300000));
  const warm = o.warm ?? 26 * 3600;
  const step = o.warmStep ?? 3600;
  for (let t = 0; t < warm; t += step) { await advance(Math.min(step, warm - t)); await pokeAll(ctx); }
  return ctx;
}

/** Errors by name, for chai: await expect(tx).to.be.revertedWithCustomError(ctx.credit, name). */
module.exports = {
  WAD, RAY, RAY2, BPS, INF, MAXU, DEAD, MODE, LIQ, AUTH, ceilDiv, deploy, newHolder, setup, unitOf, usd, amt, deposit,
  poolState, spotWad, oracle, sup, supShares, debt, mkt, health, ceilState, snapOf, usedOf, nowTs, at, advance,
  setColl, borrow, repay, swap, whaleSwap, pushTo, addLiq, removeLiq, liquidate, pokeAll, whale, seedPool, designWorld,
};
