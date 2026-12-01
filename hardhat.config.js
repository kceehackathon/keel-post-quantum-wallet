require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");

// Use the solc-js 0.8.28 package from node_modules (same approach as the prototypes): no compiler download.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  if (args.solcVersion === "0.8.28") {
    return { compilerPath: require.resolve("solc/soljson.js"), isSolcJs: true, version: "0.8.28", longVersion: "0.8.28+commit.7893614a" };
  }
  return runSuper();
});

// Diana testnet dev key from .env.local (git-ignored; created by scripts/dev-account.mjs). No key -> no accounts.
// EVM txs are admitted only with a registered PQC key and a live, unscoped EVM window: node scripts/diana-setup.mjs all
function dianaAccounts() {
  const fs = require("node:fs");
  const p = require("node:path").join(__dirname, ".env.local");
  if (!fs.existsSync(p)) return [];
  const m = fs.readFileSync(p, "utf8").match(/^\s*DIANA_PRIVATE_KEY\s*=\s*(0x[0-9a-fA-F]{64})\s*$/m);
  return m ? [m[1]] : [];
}

module.exports = {
  solidity: { version: "0.8.28", settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 } } },
  networks: {
    hardhat: { hardfork: "cancun", blockGasLimit: 60_000_000, initialBaseFeePerGas: 0, gasPrice: 0, accounts: { count: 10 } },
    diana: { url: process.env.DIANA_RPC ?? "https://evm-testnet.qore.host", chainId: 9800, accounts: dianaAccounts(), timeout: 120000 },
  },
  mocha: { timeout: 600000 },
};
