"use strict";
// P12 test fixture: KeelPolicy wired to P12AccountsDriver (as KeelAccounts), two EOAs as Guardians and KeelCredit,
// P12LedgerMock for escrow and P12ParamsMock (or the real KeelParams) for default limits. Every transaction is sent
// with an explicit gas limit at an exact timestamp (ctx.t), so boundary tests are deterministic and a refused call is
// a mined, reverted transaction (never a failed estimate at some other time).
const hre = require("hardhat");
const { ethers } = hre;

const rpc = (m, p = []) => hre.network.provider.send(m, p);
const H = 3600;
const D = 86400;
const GAS = 6_000_000;

// enums (KeelTypes.sol)
const Dest = { SAVED_PAYEE: 0, NEW: 1 };
const Auth = { NONE: 0, E: 1, EQ: 2, QR: 3, G: 4, W: 5, A: 6, R: 7, ANY: 8, AGENT: 9 };
const Kind = {
  NONE: 0, SEND: 1, WITHDRAW: 2, SAVE_PAYEE: 3, RAISE_LIMITS: 4, SET_GUARDIANS: 5, SET_SAFE: 6,
  RECOVERY_GUARDIANS: 7, RECOVERY_LOST_KEY: 8, ADOPT_KEY_OLD: 9, ADOPT_KEY_GUARDIANS: 10,
};
const State = { NONE: 0, PENDING: 1, EXECUTED: 2, CANCELLED: 3 };
const L_KEYS = ["eNewPerDayUsd", "ePayeePerDayUsd", "eSwapPerDayUsd", "eBorrowMaxUsd", "dailyTotalUsd"];

let addrCounter = 0;
/** A fresh, deterministic address that is not a signer. */
const addr = (tag = "x") => ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes(`p12/${tag}/${++addrCounter}`)).slice(0, 42));

async function latestTs() {
  return Number((await ethers.provider.getBlock("latest")).timestamp);
}

/**
 * Deploy a fresh policy system.
 * @param {object} [o]
 * @param {boolean} [o.realParams] use the real KeelParams instead of P12ParamsMock.
 * @param {number} [o.decimals] fUSD decimals (default 6).
 */
async function deployPolicy(o = {}) {
  const decimals = o.decimals ?? 6;
  const [deployer, guardians, credit, stranger] = await ethers.getSigners();
  const params = await (await ethers.getContractFactory(o.realParams ? "KeelParams" : "P12ParamsMock")).deploy(decimals);
  const ledger = await (await ethers.getContractFactory("P12LedgerMock")).deploy();
  const policy = await (await ethers.getContractFactory("KeelPolicy")).deploy(ledger.target, params.target);
  const driver = await (await ethers.getContractFactory("P12AccountsDriver")).deploy(policy.target, ledger.target);
  await (await policy.wire(driver.target, guardians.address, credit.address)).wait();
  const U = 10n ** BigInt(decimals);
  const ctx = new Ctx({ deployer, guardians, credit, stranger, params, ledger, policy, driver, U });
  ctx.t = (Math.floor((await latestTs()) / D) + 2) * D; // a day boundary in the future
  return ctx;
}

class Ctx {
  constructor(f) {
    Object.assign(this, f);
    this.t = 0;
  }

  /** Set the timestamp of the next mined transaction to ctx.t, then advance ctx.t by one second. */
  async _next() {
    await rpc("evm_setNextBlockTimestamp", ["0x" + BigInt(this.t).toString(16)]);
    this.t += 1;
  }

  /** Mine an empty block at ctx.t (so views see that time). */
  async mineAt(ts) {
    if (ts !== undefined) this.t = ts;
    await this._next();
    await rpc("evm_mine");
  }

  enc(fn, args) {
    return this.policy.interface.encodeFunctionData(fn, args);
  }

  /** Send a policy call as KeelAccounts (through the driver) at ctx.t. Resolves to the receipt; rejects on revert. */
  async acc(fn, ...args) {
    await this._next();
    const tx = await this.driver.fwd(this.enc(fn, args), { gasLimit: GAS });
    return tx.wait();
  }

  /** As acc, but returns the promise of the transaction (for chai's revertedWith... matchers). */
  async accTx(fn, ...args) {
    await this._next();
    return this.driver.fwd(this.enc(fn, args), { gasLimit: GAS });
  }

  /** Static (eth_call) of a policy call as KeelAccounts against the latest block; returns the decoded result. */
  async accStatic(fn, ...args) {
    const ret = await this.driver.fwd.staticCall(this.enc(fn, args));
    return this.policy.interface.decodeFunctionResult(fn, ret);
  }

  /** Send any contract call at ctx.t (from its connected signer) with the fixed gas limit. */
  async at(contract, fn, ...args) {
    await this._next();
    return contract[fn](...args, { gasLimit: GAS });
  }

  /** Driver send (A6.6). Returns {heldId, receipt}. */
  async send(account, to, asset, amount, value, dest, by, allowHold = by === Auth.EQ) {
    await this._next();
    const tx = await this.driver.send(account, to, asset, amount, value, dest, by, allowHold, { gasLimit: GAS });
    const r = await tx.wait();
    const ev = this.events(r, "SendDone", this.driver)[0];
    return { heldId: ev ? ev.args.heldId : 0n, receipt: r };
  }

  /** Driver execute; returns the receipt. */
  async execute(heldId, content) {
    await this._next();
    return (await this.driver.execute(heldId, content, { gasLimit: GAS })).wait();
  }

  /** Parsed logs named `name` emitted by `c` (default: the policy). */
  events(receipt, name, c = this.policy) {
    const out = [];
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== c.target.toLowerCase()) continue;
      try {
        const p = c.interface.parseLog(log);
        if (p && p.name === name) out.push(p);
      } catch (_) { /* other contract */ }
    }
    return out;
  }

  /** The Held event of a receipt: {heldId, content, readyAt, expiresAt, kind}. */
  held(receipt) {
    const e = this.events(receipt, "Held")[0];
    if (!e) return null;
    return { heldId: e.args.heldId, content: e.args.content, readyAt: Number(e.args.readyAt), expiresAt: Number(e.args.expiresAt), kind: Number(e.args.kind) };
  }

  /** Limits object scaled to whole fUSD. */
  limits(eNew, ePayee, eSwap, eBorrow, total) {
    const U = this.U;
    return { eNewPerDayUsd: BigInt(eNew) * U, ePayeePerDayUsd: BigInt(ePayee) * U, eSwapPerDayUsd: BigInt(eSwap) * U, eBorrowMaxUsd: BigInt(eBorrow) * U, dailyTotalUsd: BigInt(total) * U };
  }

  /** Save a payee and wait until it is active (ctx.t moves to activeAt). Returns {heldId, activeAt}. */
  async activePayee(account, payee) {
    const r = await this.acc("queuePayee", account, payee, ethers.ZeroHash);
    const h = this.held(r);
    this.t = h.readyAt;
    return { heldId: h.heldId, activeAt: h.readyAt, content: h.content };
  }
}

const plainLimits = (l) => Object.fromEntries(L_KEYS.map((k) => [k, l[k]]));

module.exports = { rpc, H, D, GAS, Dest, Auth, Kind, State, L_KEYS, addr, latestTs, deployPolicy, plainLimits };
