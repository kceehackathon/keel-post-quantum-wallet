"use strict";
// Gas rules of the deployment (docs/DEPLOY_RUNBOOK.md section 1, LIVE_GATES W7):
//  - Diana bills max(gasUsed, gasLimit / 2), so a limit well above the use costs money: limit = ceil(estimate x 1.10);
//  - eth_estimateGas / eth_call run with at most 5,000,000 gas on the public RPC, so a step that may need more is not
//    estimated at all: its limit is COMPUTED from the code it creates (creationBound), not a magic constant;
//  - runtime code is limited to 24,576 bytes and the per-tx cap is 30,000,000.
const { ethers } = require("ethers");

const GAS_NUM = 110n, GAS_DEN = 100n; // limit = ceil(estimate x 1.10)
const PQC_NUM = 105n; // steps whose estimate comes from a QorePQC path (the RPC over-estimates them by ~1.6x): estimate x 1.05
const ESTIMATE_CAP = 5_000_000n; // eth_estimateGas / eth_call gas on the Diana RPC (MEASURED)
const TX_CAP = 30_000_000n; // per-tx gas cap on Diana
const CODE_LIMIT = 24_576; // EIP-170 runtime bytes

const gasLimitFor = (est, num = GAS_NUM) => (BigInt(est) * num + GAS_DEN - 1n) / GAS_DEN;

/** Intrinsic calldata gas (EIP-2028: 4 per zero byte, 16 per non-zero byte). */
function calldataGas(hex) {
  const b = ethers.getBytes(hex);
  let g = 0n;
  for (const x of b) g += x === 0 ? 4n : 16n;
  return g;
}
const runtimeBytes = (art) => ((art.deployedBytecode ?? "0x").length - 2) / 2;

/**
 * Upper bound of the gas a contract creation needs, from the code itself:
 *   21,000 + 32,000 (CREATE) + calldata(initcode + constructor args) + 200 x runtime bytes (code deposit)
 *   + for every contract the constructor itself creates (KeelAccounts creates KeelAccountsExt): 32,000 + 200 x its runtime bytes
 *   + `execAllowance` for the constructor body.
 * @param {{deployedBytecode: string}} art artifact of the contract
 * @param {string} initData 0x initcode + encoded constructor args (the creation tx data)
 * @param {{execAllowance?: bigint, inner?: Array<{deployedBytecode: string}>}} [o]
 */
function creationBound(art, initData, o = {}) {
  let g = 21_000n + 32_000n + calldataGas(initData) + 200n * BigInt(runtimeBytes(art)) + (o.execAllowance ?? 60_000n);
  for (const inner of o.inner ?? []) g += 32_000n + 200n * BigInt(runtimeBytes(inner));
  return g;
}

module.exports = { GAS_NUM, GAS_DEN, PQC_NUM, ESTIMATE_CAP, TX_CAP, CODE_LIMIT, gasLimitFor, calldataGas, runtimeBytes, creationBound };
