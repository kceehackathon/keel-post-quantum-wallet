"use strict";
// KeelParams after the admin quorum, the price brake and every setter were deleted (FORMAL_SAFETY C6): every
// parameter is a constant in code (the fUSD unit is the only immutable). These tests pin the launch values, show that
// no function can change them (ABI and bytecode), and check that the fixed values still sit inside the hard bounds the
// deleted setters enforced, so the deletion loosened nothing.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;

const rpc = (m, p = []) => hre.network.provider.send(m, p);
const DAY = 24 * 3600;

const M_KEYS = ["r1Bps", "uStarBps", "r2Bps", "reserveFactorBps", "cfBps", "ltBps", "ceilingBps", "borrowCapUBps", "bufferBps", "collateralEnabled", "borrowEnabled"];
const P_KEYS = ["feeBps", "protocolFeeBps", "lpCfBps", "lpLtBps"];
const L_KEYS = ["eNewPerDayUsd", "ePayeePerDayUsd", "eSwapPerDayUsd", "eBorrowMaxUsd", "dailyTotalUsd"];
const plain = (r, keys) => Object.fromEntries(keys.map((k) => [k, typeof r[k] === "bigint" ? Number(r[k]) : r[k]]));

const VOL = { r1Bps: 400, uStarBps: 7000, r2Bps: 15000, reserveFactorBps: 1000, cfBps: 5000, ltBps: 6000, ceilingBps: 500, borrowCapUBps: 7500, bufferBps: 3000, collateralEnabled: true, borrowEnabled: true };
const FUSD = { r1Bps: 600, uStarBps: 8000, r2Bps: 10000, reserveFactorBps: 1000, cfBps: 8000, ltBps: 8500, ceilingBps: 0, borrowCapUBps: 8500, bufferBps: 3000, collateralEnabled: true, borrowEnabled: true };
const WQOR = { ...VOL, uStarBps: 6000, r2Bps: 20000, cfBps: 4000, ltBps: 5000, ceilingBps: 250 };
const POOL = { feeBps: 30, protocolFeeBps: 5, lpCfBps: 6000, lpLtBps: 7000 };
const ZERO_M = Object.fromEntries(M_KEYS.map((k) => [k, k.endsWith("Enabled") ? false : 0]));
const ZERO_P = Object.fromEntries(P_KEYS.map((k) => [k, 0]));

// The hard bounds of the deleted KeelParams setters (git history: KeelParams.sol before the C6 fix).
const B = { MAX_R1: 1000, MAX_R2: 30000, MIN_USTAR: 5000, MAX_USTAR: 9500, MAX_RHO: 2000, MAX_CF_VOL: 6000, MAX_LT_VOL: 7000, MIN_GAP_VOL: 800,
  MAX_CF_FUSD: 8000, MAX_LT_FUSD: 8500, MIN_GAP_FUSD: 500, MAX_LP_CF: 7000, MAX_LP_LT: 8000, MIN_LP_GAP: 800, MAX_CEILING: 1000,
  MAX_BORROW_CAP_U: 9500, MIN_BUFFER: 1000, MIN_FEE: 5, MAX_FEE: 100 };

async function deploy(decimals = 6) {
  return (await ethers.getContractFactory("KeelParams")).deploy(decimals);
}

/** Opcodes of runtime code (PUSH data skipped, CBOR metadata stripped). */
function opcodes(hex) {
  const h = hex.replace(/^0x/, "");
  const metaLen = parseInt(h.slice(-4), 16);
  const code = Buffer.from(h.slice(0, h.length - 4 - metaLen * 2), "hex");
  const ops = new Set();
  for (let i = 0; i < code.length; i++) {
    const op = code[i];
    ops.add(op);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return ops;
}

describe("params: KeelParams (constants, no setter)", function () {
  let snap;
  before(async () => { snap = await rpc("evm_snapshot"); });
  after(async () => { await rpc("evm_revert", [snap]); });

  it("params.launch_values_table", async () => {
    for (const dec of [6, 8, 18]) {
      const P = await deploy(dec);
      const unit = 10n ** BigInt(dec);
      expect(await P.fusdUnit()).to.equal(unit);
      const expectMarkets = [FUSD, VOL, VOL, WQOR];
      for (let i = 0; i < 4; i++) expect(plain(await P.marketParams(i), M_KEYS), "market " + i).to.deep.equal(expectMarkets[i]);
      for (let i = 0; i < 3; i++) expect(plain(await P.poolParams(i), P_KEYS), "pool " + i).to.deep.equal(POOL);
      // any other id is "not a market / not a pool": the zero struct (borrowing and collateral disabled)
      for (const i of [4, 5, 7, 8, 100, 255]) expect(plain(await P.marketParams(i), M_KEYS), "market " + i).to.deep.equal(ZERO_M);
      for (const i of [3, 4, 7, 255]) expect(plain(await P.poolParams(i), P_KEYS), "pool " + i).to.deep.equal(ZERO_P);
      const l = await P.defaultLimits();
      expect(Object.fromEntries(L_KEYS.map((k) => [k, l[k]]))).to.deep.equal({
        eNewPerDayUsd: 100n * unit, ePayeePerDayUsd: 500n * unit, eSwapPerDayUsd: 500n * unit,
        eBorrowMaxUsd: 0n, // P13 A3b: the borrow limit starts at 0 for every account
        dailyTotalUsd: 25000n * unit,
      });
    }
    await expect((await ethers.getContractFactory("KeelParams")).deploy(19)).to.be.reverted; // OutOfBounds in the constructor
  });

  it("params.no_function_can_change_anything (ABI and bytecode)", async () => {
    const P = await deploy(6);
    // ABI: views and pure functions only; none of the deleted entry points exists
    const mutators = [];
    P.interface.forEachFunction((f) => { if (f.stateMutability !== "view" && f.stateMutability !== "pure") mutators.push(f.format()); });
    expect(mutators).to.deep.equal([]);
    for (const fn of ["wire", "setPools", "setMarketParams", "setPoolParams", "setDefaultLimits", "listAsset", "setPause", "setBrake", "isPaused", "isBraked", "pausedUntil", "brakedUntil", "pendingLt", "adminQuorum", "priceBrake", "deployer"]) {
      expect(P.interface.getFunction(fn), fn).to.equal(null);
    }
    let events = 0; P.interface.forEachEvent(() => { events++; });
    expect(events, "no events: nothing ever changes").to.equal(0);
    // bytecode: no SSTORE, no external call of any kind, no SELFDESTRUCT, no DELEGATECALL, no CREATE: whatever the
    // calldata, a call cannot write state (the fallback does not exist either)
    const ops = opcodes(await ethers.provider.getCode(P.target));
    for (const [name, op] of [["SSTORE", 0x55], ["CALL", 0xf1], ["CALLCODE", 0xf2], ["DELEGATECALL", 0xf4], ["CREATE", 0xf0], ["CREATE2", 0xf5], ["SELFDESTRUCT", 0xff], ["TSTORE", 0x5d]]) {
      expect(ops.has(op), `${name} in KeelParams' runtime code`).to.equal(false);
    }
    // and its storage is empty: every value lives in code (the unit is an immutable)
    for (let slot = 0; slot < 16; slot++) expect(await ethers.provider.getStorage(P.target, slot), `slot ${slot}`).to.equal(ethers.ZeroHash);
    // an arbitrary call from anyone reverts (no fallback / receive)
    const [, stranger] = await ethers.getSigners();
    await expect(stranger.sendTransaction({ to: P.target, data: "0x12345678" })).to.be.reverted;
    await expect(stranger.sendTransaction({ to: P.target, value: 1n })).to.be.reverted;
  });

  it("params.values_identical_after_a_year_and_any_calls", async () => {
    const P = await deploy(6);
    const read = async () => {
      const o = [];
      for (let i = 0; i < 6; i++) o.push(plain(await P.marketParams(i), M_KEYS));
      for (let i = 0; i < 4; i++) o.push(plain(await P.poolParams(i), P_KEYS));
      const l = await P.defaultLimits();
      o.push(L_KEYS.map((k) => String(l[k])));
      o.push(String(await P.fusdUnit()));
      return o;
    };
    const before = await read();
    const signers = await ethers.getSigners();
    for (const s of signers.slice(0, 5)) {
      for (const data of ["0x", "0x00000000", ethers.id("setMarketParams(uint8,(uint16,uint16,uint32,uint16,uint16,uint16,uint16,uint16,uint16,bool,bool))").slice(0, 10), ethers.id("wire(address,address,address,address)").slice(0, 10)]) {
        await s.sendTransaction({ to: P.target, data }).catch(() => null);
      }
    }
    await rpc("evm_increaseTime", [365 * DAY]);
    await rpc("evm_mine");
    expect(await read()).to.deep.equal(before);
  });

  it("params.fixed_values_inside_the_deleted_setters_bounds", async () => {
    // Deleting the setters must not loosen anything: every fixed value satisfies the hard bounds the admin path had.
    const P = await deploy(18);
    for (let i = 0; i < 4; i++) {
      const p = plain(await P.marketParams(i), M_KEYS);
      expect(p.r1Bps).to.be.at.most(B.MAX_R1);
      expect(p.r2Bps).to.be.at.most(B.MAX_R2);
      expect(p.reserveFactorBps).to.be.at.most(B.MAX_RHO);
      expect(p.uStarBps).to.be.within(B.MIN_USTAR, B.MAX_USTAR);
      expect(p.borrowCapUBps).to.be.at.most(B.MAX_BORROW_CAP_U);
      expect(p.bufferBps).to.be.within(B.MIN_BUFFER, 10000);
      if (i === 0) {
        expect(p.ceilingBps).to.equal(0);
        expect(p.cfBps).to.be.at.most(B.MAX_CF_FUSD);
        expect(p.ltBps).to.be.at.most(B.MAX_LT_FUSD);
        expect(p.ltBps - p.cfBps).to.be.at.least(B.MIN_GAP_FUSD);
      } else {
        expect(p.ceilingBps).to.be.at.most(B.MAX_CEILING);
        expect(p.cfBps).to.be.at.most(B.MAX_CF_VOL);
        expect(p.ltBps).to.be.at.most(B.MAX_LT_VOL);
        expect(p.ltBps - p.cfBps).to.be.at.least(B.MIN_GAP_VOL);
      }
    }
    for (let i = 0; i < 3; i++) {
      const q = plain(await P.poolParams(i), P_KEYS);
      expect(q.feeBps).to.be.within(B.MIN_FEE, B.MAX_FEE);
      expect(q.protocolFeeBps * 3).to.be.at.most(q.feeBps);
      expect(q.lpCfBps).to.be.at.most(B.MAX_LP_CF);
      expect(q.lpLtBps).to.be.at.most(B.MAX_LP_LT);
      expect(q.lpLtBps - q.lpCfBps).to.be.at.least(B.MIN_LP_GAP);
    }
    // default limits within the per-account hard maxima (KeelConstants MAX_*), and the default borrow limit is 0
    const u = 10n ** 18n;
    const l = await P.defaultLimits();
    const max = { eNewPerDayUsd: 500n * u, ePayeePerDayUsd: 2500n * u, eSwapPerDayUsd: 5000n * u, eBorrowMaxUsd: 0n, dailyTotalUsd: 250000n * u };
    for (const k of L_KEYS) expect(l[k] <= max[k], k).to.equal(true);
  });
});
