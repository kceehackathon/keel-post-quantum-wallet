"use strict";
// P13 fixture: the REAL merged system (KeelParams, KeelLedger, KeelRender, KeelPolicy, ClaimDesk, DepositBoxFactory,
// WQOR, KeelAccounts) on the base MockPqcPrecompile (real ML-DSA-87 triples, registered only after off-chain
// verification). Only KeelPools (P20, not landed) is mocked, and only when a test needs a non-fUSD asset.
//
// Deployment order (the deploy script follows it). ClaimDesk(ledger, accounts) and KeelAccounts(..., claimDesk, ...)
// reference each other, so the deployer precomputes KeelAccounts' CREATE address:
//   1 KeelParams(fusdDecimals)   2 KeelLedger()   3 KeelRender(ledger)   4 KeelPolicy(ledger, params)
//   5 WQOR()   6 DepositBoxFactory(ledger, wqor)   [7 KeelPools from M2]
//   8 ClaimDesk(ledger, predictedAccounts)  with predictedAccounts = getCreateAddress(deployer, nonce + 1)
//   9 KeelAccounts(ledger, policy, render, pools|0, credit|0, claimDesk, guardians|0, params, katPk, katSig, katMsg)
//      (the constructor refuses a ClaimDesk whose accounts() is not itself)
//  10 ledger.wire(accounts, policy, pools|0, credit|0, claimDesk, boxFactory, params)
//  11 policy.wire(accounts, guardians|0, credit|0)
//  (KeelParams has no wiring: every parameter is fixed in it)
//  12 seed SEED_UNITS of fUSD into the ledger, ledger.listMarket(fUSD, "fUSD")
const hre = require("hardhat");
const { ethers } = hre;
const kit = require("../helpers");

const Dest = { SAVED_PAYEE: 0, NEW: 1 };
const Auth = { NONE: 0, E: 1, EQ: 2, QR: 3, G: 4, W: 5, A: 6, R: 7, ANY: 8, AGENT: 9 };
const Kind = { NONE: 0, SEND: 1, WITHDRAW: 2, SAVE_PAYEE: 3, RAISE_LIMITS: 4, SET_GUARDIANS: 5, SET_SAFE: 6 };
const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };
const U = 10n ** 6n; // fUSD has 6 decimals in the fixture
const H = 3600, D = 86400;
const SEED_UNITS = 1000n;
const ZERO32 = ethers.ZeroHash;

async function deploy(name, args = [], signer) {
  const c = await (await ethers.getContractFactory(name, signer)).deploy(...args);
  await c.waitForDeployment();
  return c;
}

/**
 * @param {object} [o]
 * @param {boolean} [o.pools] deploy P13PoolsMock as KeelPools and list a second asset "fETH" (8 decimals).
 */
async function deploySystem(o = {}) {
  const signers = await ethers.getSigners();
  const [deployer, tripwire, stranger, keeper, ...rest] = signers;
  const mocks = await kit.installPrecompiles();
  const kat = await kit.registerKat(mocks);
  const fUSD = await kit.deployToken("Decimals6Token", deployer);

  const params = await deploy("KeelParams", [6], deployer);
  const ledger = await deploy("KeelLedger", [], deployer);
  const render = await deploy("KeelRender", [ledger.target], deployer);
  const policy = await deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const wqor = await deploy("WQOR", [], deployer);
  const factory = await deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const pools = o.pools ? await deploy("P13PoolsMock", [], deployer) : null;

  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, pools ? pools.target : ethers.ZeroAddress, ethers.ZeroAddress,
    desk.target, ethers.ZeroAddress, params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accounts = await deploy("KeelAccounts", args, deployer);
  if (accounts.target !== predicted) throw new Error("fixture: CREATE address prediction failed");

  await (await ledger.wire(accounts.target, policy.target, pools ? pools.target : ethers.ZeroAddress, ethers.ZeroAddress, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, ethers.ZeroAddress)).wait();
  await (await fUSD.mint(ledger.target, SEED_UNITS)).wait();
  await (await ledger.listMarket(fUSD.target, "fUSD")).wait();

  const tokens = [fUSD];
  if (pools) {
    const fETH = await kit.deployToken("Decimals8Token", deployer);
    await (await fETH.mint(ledger.target, SEED_UNITS)).wait();
    await (await ledger.listMarket(fETH.target, "fETH")).wait();
    tokens.push(fETH);
  }

  const sys = { deployer, tripwire, stranger, keeper, others: rest, mocks, kat, ledger, render, policy, params, wqor, factory,
    pools, desk, accounts, tokens, fUSD, ctorArgs: args };
  sys.kitSystem = { contracts: { KeelAccounts: accounts } };
  return sys;
}

let labelN = 0;
/** A fresh keyed wallet (registered strong key), opened and in a session unless told otherwise. */
async function newAccount(sys, opts = {}) {
  const label = `p13/${opts.label ?? "acct"}/${++labelN}/${Date.now()}`;
  const a = await kit.freshAccount(sys.kitSystem, { label, ...opts });
  a.c = sys.accounts.connect(a.wallet);
  return a;
}

/** A keyed wallet that has not opened (its key is registered with the status mock). */
const keyedWallet = (sys, label) => newAccount(sys, { label, open: false });

/** Deposit `amount` of asset `asset` for `owner` (mint to its box, flush by the keeper). */
async function fund(sys, owner, amount, asset = 0) {
  const box = await sys.factory.boxOf(owner);
  await (await sys.tokens[asset].mint(box, amount)).wait();
  await (await sys.ledger.connect(sys.keeper).flush(owner, asset)).wait();
}

/** Signed calldata (strong key of `acct` unless opts.key). */
const sign = (sys, acct, fn, args, opts) => kit.signAction(acct.wallet ?? acct, sys.accounts, fn, args, opts);

/** Send raw calldata from a wallet to KeelAccounts; returns the tx promise. */
const sendData = (sys, wallet, data, extra = {}) => wallet.sendTransaction({ to: sys.accounts.target, data, ...extra });

/** Sign and send in one step; returns the tx promise. `from` defaults to the signer. */
async function eq(sys, acct, fn, args, opts = {}) {
  const data = await sign(sys, acct, fn, args, opts);
  return sendData(sys, opts.from ?? acct.wallet, data);
}

const bal = async (sys, who, asset = 0) => (await sys.ledger.supplyOf(asset, who)).amount;

/** Parsed events named `name` from contract `c` in a receipt. */
function events(receipt, c, name) {
  const out = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== c.target.toLowerCase()) continue;
    try { const p = c.interface.parseLog(log); if (p && p.name === name) out.push(p); } catch (_) { /* other */ }
  }
  return out;
}

/** The Held event {heldId, content, readyAt, kind} of a receipt. */
function held(sys, receipt) {
  const e = events(receipt, sys.policy, "Held")[0];
  return e ? { heldId: e.args.heldId, content: e.args.content, readyAt: Number(e.args.readyAt), expiresAt: Number(e.args.expiresAt), kind: Number(e.args.kind) } : null;
}

/** Save a payee (EQ) and wait until it is active. */
async function activePayee(sys, acct, payee) {
  const r = await (await eq(sys, acct, "savePayee", [payee, ZERO32])).wait();
  const h = held(sys, r);
  const now = await kit.now();
  if (h.readyAt > now) await kit.increaseTime(h.readyAt - now);
  return h;
}

/** Start a session for `acct` (EQ). */
async function login(sys, acct, blocks = 2000) {
  const until = (await kit.blockNumber()) + blocks;
  await (await eq(sys, acct, "startSession", [until])).wait();
  return until;
}

/** Recovery-sheet hash chain (A3.1): x_8 = seed, x_{i-1} = keccak("KEEL/SHEET/v1" || account || x_i); tip = x_0. */
function sheetChain(account, seedLabel) {
  const xs = new Array(9);
  xs[8] = ethers.id(seedLabel);
  for (let i = 8; i > 0; i--) xs[i - 1] = ethers.keccak256(ethers.solidityPacked(["string", "address", "bytes32"], ["KEEL/SHEET/v1", account, xs[i]]));
  return { tip: xs[0], pre: (i) => xs[i] };
}

/**
 * Expect `p` (a tx promise) to revert with custom error `name` (from whichever system contract declares it), with
 * `args` if given. Usage: await rv(sys, tx, "LimitExceeded", 1)
 */
async function rv(sys, p, name, ...args) {
  const { expect } = require("chai");
  const cands = [sys.accounts, sys.policy, sys.ledger, sys.desk, sys.render, sys.pools, sys.ext].filter(Boolean);
  const c = cands.find((x) => { try { return !!x.interface.getError(name); } catch (_) { return false; } });
  if (!c) throw new Error(`rv: no system contract declares ${name}`);
  const m = expect(p).to.be.revertedWithCustomError(c, name);
  return args.length ? m.withArgs(...args) : m;
}

/** Create a base world: alice (open, session, 10,000 fUSD), bob (open, session), carol (keyed, not open). */
async function world(sys, { aliceFunds = 10_000n * U } = {}) {
  const alice = await newAccount(sys, { label: "alice", sessionBlocks: 5000 });
  const bob = await newAccount(sys, { label: "bob", sessionBlocks: 5000 });
  const carol = await keyedWallet(sys, "carol");
  if (aliceFunds) await fund(sys, alice.address, aliceFunds);
  return { alice, bob, carol };
}

const stranger = (tag) => ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes(`p13/stranger/${tag}`)).slice(0, 42));

module.exports = { Dest, Auth, Kind, EMPTY, U, H, D, ZERO32, deploy, deploySystem, newAccount, keyedWallet, fund, sign, sendData, eq, bal,
  events, held, activePayee, login, sheetChain, stranger, rv, world };
