"use strict";
// Deploying the token mocks from contracts/test/keel/common/KeelTestTokens.sol.
const hre = require("hardhat");

const TOKEN_NAMES = ["FeeOnTransferToken", "NoReturnToken", "FalseReturnToken", "HookToken", "Decimals6Token", "Decimals8Token"];

/** Deploy one token mock by contract name. @returns {Promise<import("ethers").Contract>} */
async function deployToken(name, deployer) {
  const f = await hre.ethers.getContractFactory(name, deployer);
  const t = await f.deploy();
  await t.waitForDeployment();
  return t;
}

/** Deploy every token mock. @returns {Promise<Record<string, import("ethers").Contract>>} */
async function deployAllTokens(deployer) {
  const out = {};
  for (const n of TOKEN_NAMES) out[n] = await deployToken(n, deployer);
  return out;
}

module.exports = { TOKEN_NAMES, deployToken, deployAllTokens };
