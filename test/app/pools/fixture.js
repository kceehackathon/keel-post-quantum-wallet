"use strict";
// P20 test fixture: the REAL KeelLedger, KeelParams and KeelPools, wired to PoolsModuleHarness stand-ins for
// KeelAccounts (also the wallet-key limits model), KeelCredit and the other modules (contracts/test/keel/p20).
const { ethers } = require("hardhat");
const { rpc } = require("../helpers/time");

const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const WAD = 10n ** 18n;
const E36 = 10n ** 36n;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const MODE = { EVERYDAY: 0, STRONG: 1, LIQUIDATION: 2, AGENT: 3 };
const ceilDiv = (a, b) => (a + b - 1n) / b;

async function deploy(name, args = [], signer) {
  const f = await ethers.getContractFactory(name, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

let holderN = 0;
/** A fresh holder address (ledger holders never sign here: the harness is KeelAccounts). */
const newHolder = (tag = "h") => ethers.getAddress("0x" + ethers.keccak256(ethers.toUtf8Bytes(`p20/${tag}/${++holderN}`)).slice(26));

/**
 * @param {object} [o]
 * @param {number} [o.fusdDecimals] default 6
 * @param {number[]} [o.xDecimals] decimals of assets 1..3 (default [18, 8, 18])
 * @param {boolean} [o.wirePools] wire KeelPools (default true)
 */
async function setup(o = {}) {
  const [deployer, admin, , tripwire, stranger, ...others] = await ethers.getSigners();
  const fusdDec = o.fusdDecimals ?? 6;
  const xDec = o.xDecimals ?? [18, 8, 18];
  const U = 10n ** BigInt(fusdDec);
  const ledger = await deploy("KeelLedger", [], deployer);
  const wqor = await deploy("WQOR", [], deployer);
  const factory = await deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const params = await deploy("KeelParams", [fusdDec], deployer);
  const pools = await deploy("KeelPools", [ledger.target, params.target], deployer);
  const acct = await deploy("PoolsModuleHarness", [U], deployer);
  const credit = await deploy("PoolsModuleHarness", [U], deployer);
  const misc = await deploy("PoolsModuleHarness", [U], deployer);
  await (await ledger.wire(acct.target, misc.target, pools.target, credit.target, misc.target, factory.target, params.target)).wait();
  const tokens = [];
  const decs = [fusdDec, ...xDec];
  const syms = ["fUSD", "fETH", "fBTC", "WQOR"];
  for (let i = 0; i < 4; i++) {
    const custom = o.tokenFactory ? await o.tokenFactory(i) : null;
    const t = custom ?? (await deploy("KeelTestToken", [syms[i], syms[i], decs[i]], deployer));
    await (await t.mint(deployer.address, 1000n)).wait();
    await (await t.transfer(ledger.target, 1000n)).wait();
    await (await ledger.listMarket(t.target, syms[i])).wait();
    tokens.push(t);
  }
  if (o.wirePools !== false) await (await pools.wire(acct.target, credit.target)).wait();
  for (let a = 1; a <= 3; a++) await (await pools.listPool(a)).wait();
  const ctx = { deployer, admin, tripwire, stranger, others, ledger, params, pools, acct, credit, misc, factory, tokens, U, decs };
  return ctx;
}

const unitOf = (ctx, a) => 10n ** BigInt(ctx.decs[a]);

/** Deposit `amount` of asset `a` for `owner` (mint into its box, flush). */
async function deposit(ctx, owner, a, amount) {
  const box = await ctx.factory.boxOf(owner);
  await (await ctx.tokens[a].mint(box, amount)).wait();
  await (await ctx.ledger.connect(ctx.stranger).flush(owner, a)).wait();
}

const encP = (ctx, fn, args) => ctx.pools.interface.encodeFunctionData(fn, args);
const encL = (ctx, fn, args) => ctx.ledger.interface.encodeFunctionData(fn, args);
/** Call KeelPools as module `mod` (acct | credit | misc). */
const asP = (ctx, mod, fn, args) => ctx[mod].exec(ctx.pools.target, encP(ctx, fn, args));
const asL = (ctx, mod, fn, args) => ctx[mod].exec(ctx.ledger.target, encL(ctx, fn, args));

async function last(ctx) {
  const a = ctx.acct;
  return { out: await a.lastOut(), notional: await a.lastNotional(), loss: await a.lastLoss(), ax: await a.lastAX(), au: await a.lastAU() };
}

/** Strong-key (or any mode) swap through the harness; returns the figures. */
async function swapAs(ctx, account, p, buyX, amountIn, mode = MODE.STRONG, minOut = 0n) {
  await (await ctx.acct.swapAs(ctx.pools.target, account, p, buyX, amountIn, minOut, mode)).wait();
  return last(ctx);
}
async function addAs(ctx, account, p, maxX, maxU, mode = MODE.STRONG) {
  await (await ctx.acct.addAs(ctx.pools.target, account, p, maxX, maxU, mode)).wait();
  return last(ctx);
}
async function removeAs(ctx, account, p, lp, mode = MODE.STRONG) {
  await (await ctx.acct.removeAs(ctx.pools.target, account, p, lp, mode)).wait();
  return last(ctx);
}

/** Attacker push without the 10% depth cap (KeelCredit's sale path; equivalent to several EQ swaps in one block). */
async function bigSwap(ctx, account, p, buyX, amountIn) {
  await (await asP(ctx, "credit", "liquidationSale", [account, p, !buyX, amountIn, 0])).wait();
}

async function poolState(ctx, p) {
  const s = await ctx.pools.pool(p);
  return { x: s.curveX, y: s.curveU, L: s.lpTotal, sX: s.sharesX, sU: s.sharesU, asset: Number(s.x) };
}
async function ilf(ctx, a) { return ctx.ledger.toAmount(a, RAY2); }
async function sharesOf(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[0]; }
async function valueOf(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[1]; }
async function spotWad(ctx, p) { const s = await poolState(ctx, p); return (s.y * WAD) / s.x; }

/** Seed pool p with (x, u) from a fresh LP holder (strong-key first mint). Returns the LP holder. */
async function seedPool(ctx, p, x, u, lpHolder) {
  const h = lpHolder ?? newHolder("lp");
  const a = p + 1;
  await deposit(ctx, h, a, x);
  await deposit(ctx, h, 0, u);
  await addAs(ctx, h, p, x, u, MODE.STRONG);
  return h;
}

/** The design pool: 30 fETH / 90,000 fUSD in pool 0, warmed up. */
async function designPool(ctx, o = {}) {
  const ux = unitOf(ctx, 1);
  const lp = await seedPool(ctx, 0, (o.x ?? 30n) * ux, (o.u ?? 90_000n) * ctx.U);
  if (o.warm !== false) { await rpc("evm_increaseTime", [1801]); await rpc("evm_mine", []); }
  return lp;
}

/** Amount of input (exact model) that moves the spot of the curve (x, y) to at least targetWad. */
function amountToSpot(x, y, targetWad, buyX, feeBps = 30n, protoBps = 5n) {
  const spot = (xx, yy) => (yy * WAD) / xx;
  const after = (amt) => {
    const inEff = (amt * (10000n - feeBps)) / 10000n;
    const toPool = amt - (amt * protoBps) / 10000n;
    if (buyX) { const out = (x * inEff) / (y + inEff); return spot(x - out, y + toPool); }
    const out = (y * inEff) / (x + inEff); return spot(x + toPool, y - out);
  };
  let lo = 0n, hi = buyX ? y * 1000n : x * 1000n;
  for (let i = 0; i < 400 && lo + 1n < hi; i++) {
    const mid = (lo + hi) / 2n;
    const s = after(mid);
    if (buyX ? s >= targetWad : s <= targetWad) hi = mid; else lo = mid;
  }
  return hi;
}

/** Push pool p's spot to targetWad with attacker capital (deposits what it needs). */
async function pushTo(ctx, attacker, p, targetWad) {
  const s = await poolState(ctx, p);
  const cur = (s.y * WAD) / s.x;
  if (cur === targetWad) return;
  const buyX = targetWad > cur;
  const amt = amountToSpot(s.x, s.y, targetWad, buyX);
  if (amt === 0n) return;
  const a = buyX ? 0 : p + 1;
  await deposit(ctx, attacker, a, amt + 10n);
  await bigSwap(ctx, attacker, p, buyX, amt);
}

module.exports = {
  RAY, RAY2, WAD, E36, DEAD, MODE, ceilDiv, deploy, newHolder, setup, unitOf, deposit, encP, encL, asP, asL, last,
  swapAs, addAs, removeAs, bigSwap, poolState, ilf, sharesOf, valueOf, spotWad, seedPool, designPool, amountToSpot, pushTo,
};
