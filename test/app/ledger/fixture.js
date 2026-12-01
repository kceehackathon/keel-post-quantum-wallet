"use strict";
// P10 test fixture: a real KeelLedger + DepositBoxFactory + WQOR wired to configurable module mocks
// (contracts/test/keel/p10/LedgerMocks.sol) and a params mock (or the real KeelParams), with markets of several decimals.
const { ethers } = require("hardhat");
const { expect } = require("chai");

const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const SEED = 1000n;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const MAX = ethers.MaxUint256;
const YEAR = 31_536_000;

const ceilDiv = (a, b) => (a + b - 1n) / b;

// launch-like rate parameters (A9): fUSD 6% / 80% / 100% / 10%, volatile 4% / 70% / 150% / 10%
const FUSD_RATES = [600, 8000, 10000, 1000];
const VOL_RATES = [400, 7000, 15000, 1000];

async function deploy(name, args = [], signer) {
  const f = await ethers.getContractFactory(name, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

/**
 * @param {object} [o]
 * @param {number[]} [o.decimals] decimals of the markets to list (first is "fUSD", asset 0). Default [6, 8, 18].
 * @param {boolean} [o.list] list the markets (default true).
 * @param {boolean} [o.wire] wire the ledger (default true).
 */
async function setup(o = {}) {
  const signers = await ethers.getSigners();
  const [deployer, stranger, ...rest] = signers;
  const ledger = await deploy("KeelLedger", [], deployer);
  const wqor = await deploy("WQOR", [], deployer);
  const factory = await deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const mods = {};
  for (const k of ["accounts", "policy", "pools", "credit", "desk"]) {
    mods[k] = await deploy("LedgerModuleMock", [], deployer);
    await mods[k].setLedger(ledger.target);
  }
  const params = await deploy("LedgerParamsMock", [], deployer);
  if (o.wire !== false) {
    await ledger.wire(mods.accounts.target, mods.policy.target, mods.pools.target, mods.credit.target, mods.desk.target, factory.target, params.target);
  }
  const ctx = { deployer, stranger, others: rest, ledger, wqor, factory, mods, params, tokens: [], ids: [] };
  if (o.list !== false) {
    const decs = o.decimals ?? [6, 8, 18];
    for (let i = 0; i < decs.length; i++) await listToken(ctx, await deploy("KeelTestToken", [`T${decs[i]}`, `T${decs[i]}`, decs[i]], deployer), i === 0 ? "fUSD" : `T${decs[i]}x${i}`, i === 0 ? FUSD_RATES : VOL_RATES);
  }
  return ctx;
}

/** List `token` as the next market (deployer seeds SEED_UNITS) and set its rate parameters on the params mock. */
async function listToken(ctx, token, symbol, rates = VOL_RATES, seed = SEED) {
  if (token.mint) await (await token.mint(ctx.deployer.address, seed)).wait();
  await (await token.connect(ctx.deployer).transfer(ctx.ledger.target, seed)).wait();
  const id = Number(await ctx.ledger.marketCount());
  await (await ctx.ledger.connect(ctx.deployer).listMarket(token.target, symbol)).wait();
  if (ctx.params.set) await (await ctx.params.set(id, ...rates)).wait();
  ctx.tokens[id] = token;
  ctx.ids.push(id);
  return id;
}

/** Calldata for a ledger function. */
const enc = (ctx, fn, args) => ctx.ledger.interface.encodeFunctionData(fn, args);
/** Call the ledger as module `mod` (a LedgerModuleMock). Returns the tx promise. */
const as = (ctx, mod, fn, args) => ctx.mods[mod].exec(ctx.ledger.target, enc(ctx, fn, args));

/** Deposit `amount` of market `a` for `owner` through its box (mint to the box, then flush by anyone). */
async function deposit(ctx, owner, a, amount, by) {
  await ctx.mods.accounts.setOpen(owner, true);
  const box = await ctx.factory.boxOf(owner);
  await (await ctx.tokens[a].mint(box, amount)).wait();
  return (by ?? ctx.stranger) === null ? null : ctx.ledger.connect(by ?? ctx.stranger).flush(owner, a);
}

async function shares(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[0]; }
async function value(ctx, a, h) { return (await ctx.ledger.supplyOf(a, h))[1]; }
async function debtShares(ctx, a, h) { return (await ctx.ledger.debtOf(a, h))[0]; }
async function mkt(ctx, a) {
  const m = await ctx.ledger.market(a);
  return { cash: m.cash, S: m.supplyShares, D: m.debtShares, I: m.supplyIndex, B: m.borrowIndex, reserve: m.reserve, LF: m.lossFactor, last: m.lastAccrual };
}

/**
 * I1, I2 and I4 for market `a` (I3 is checked by the callers against the previous snapshot).
 * holders: every address that may hold supply or debt shares in `a`.
 */
async function checkInvariants(ctx, a, holders, label = "") {
  const m = await mkt(ctx, a);
  const bal = await ctx.tokens[a].balanceOf(ctx.ledger.target);
  const debtFloor = (m.D * m.B) / RAY;
  const claimsCeil = ceilDiv(m.S * m.I * m.LF, RAY2);
  expect(m.cash + debtFloor + 2n >= claimsCeil + m.reserve, `I1 ${label}: cash ${m.cash} + debt ${debtFloor} + 2 < claims ${claimsCeil} + reserve ${m.reserve}`).to.equal(true);
  expect(bal >= m.cash, `I2 ${label}: balanceOf ${bal} < cash ${m.cash}`).to.equal(true);
  let s = 0n, d = 0n;
  for (const h of new Set([DEAD, ...holders])) { s += await shares(ctx, a, h); d += await debtShares(ctx, a, h); }
  expect(s, `I4 supply shares ${label}`).to.equal(m.S);
  expect(d, `I4 debt shares ${label}`).to.equal(m.D);
  return m;
}

/** A fresh random-looking holder address (no key needed: ledger holders never sign here). */
let holderN = 0;
const newHolder = () => ethers.getAddress("0x" + ethers.keccak256(ethers.toUtf8Bytes("p10/holder/" + ++holderN)).slice(26));

module.exports = {
  RAY, RAY2, SEED, DEAD, MAX, YEAR, FUSD_RATES, VOL_RATES, ceilDiv,
  deploy, setup, listToken, enc, as, deposit, shares, value, debtShares, mkt, checkInvariants, newHolder,
};
