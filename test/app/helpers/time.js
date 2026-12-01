"use strict";
// Time and block helpers for Hardhat tests. Test code only.
const hre = require("hardhat");

const rpc = (m, p = []) => hre.network.provider.send(m, p);
const SECOND = 1;
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

/** Current block number. @returns {Promise<number>} */
const blockNumber = async () => Number(BigInt(await rpc("eth_blockNumber")));

/** Timestamp of the latest block (seconds). @returns {Promise<number>} */
async function now() {
  const b = await rpc("eth_getBlockByNumber", ["latest", false]);
  return Number(BigInt(b.timestamp));
}

/** Mine `n` blocks (default 1) in one call. */
async function mine(n = 1) {
  await rpc("hardhat_mine", ["0x" + BigInt(n).toString(16)]);
}

/** Mine until the latest block number is `target` (no-op if already there; throws if past it). */
async function mineTo(target) {
  const cur = await blockNumber();
  if (target < cur) throw new RangeError(`mineTo: block ${target} is in the past (now ${cur})`);
  if (target > cur) await mine(target - cur);
}

/** Advance the clock by `seconds` and mine one block. @returns {Promise<number>} the new timestamp */
async function increaseTime(seconds) {
  await rpc("evm_increaseTime", ["0x" + BigInt(seconds).toString(16)]);
  await mine(1);
  return now();
}

/** Mine one block with exactly this timestamp (must be later than the latest block's). */
async function setTime(timestamp) {
  await rpc("evm_setNextBlockTimestamp", ["0x" + BigInt(timestamp).toString(16)]);
  await mine(1);
}

module.exports = { rpc, SECOND, MINUTE, HOUR, DAY, blockNumber, now, mine, mineTo, increaseTime, setTime };
