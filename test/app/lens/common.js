"use strict";
// P45 helpers: the real merged system from the accounts fixture plus a deployed KeelLens.
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("../accounts/fixture");

/** The real system (accounts fixture) with KeelLens deployed against its KeelAccounts. */
async function deployWithLens(o = {}) {
  const sys = await F.deploySystem(o);
  sys.lens = await F.deploy("KeelLens", [sys.accounts.target], sys.deployer);
  return sys;
}

/** An ethers Result (or struct, or array) as plain nested arrays of BigInt / string / boolean, for deep equality. */
function plain(x) {
  if (x && typeof x.toArray === "function") return x.toArray(true).map(plain);
  if (Array.isArray(x)) return x.map(plain);
  return x;
}

/** Every leaf of a (plain) value is zero / false / the zero hash / the zero address (or `allowed` leaves). */
function isAllZero(x) {
  if (Array.isArray(x)) return x.every(isAllZero);
  if (typeof x === "bigint") return x === 0n;
  if (typeof x === "boolean") return x === false;
  if (typeof x === "string") return /^0x0*$/.test(x);
  return x === 0 || x == null;
}

/** Move the clock so the next block lands at `t` (never earlier than the latest block + 1). */
async function jumpTo(t) {
  const now = await kit.now();
  await kit.setTime(Math.max(t, now + 1));
}

/** Land a timestamp at least 20 s after an hour boundary and 100 s before the next (probes mine a few blocks). */
function safeLanding(t) {
  const m = t % 3600;
  if (m < 20) return t + (20 - m);
  if (m > 3500) return t + (3600 - m) + 20;
  return t;
}

module.exports = { ethers, kit, F, deployWithLens, plain, isAllZero, jumpTo, safeLanding };
