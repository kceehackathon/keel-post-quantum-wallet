"use strict";
// Keel deployment entry point: the WHOLE system (milestone M4) by default; `--m1` runs the old M1-only deployment.
//
//   LOCAL (no QOR, no network):
//   npm run deploy:local                                         in-process Hardhat chain, ephemeral; writes deployments/local.json
//   npx hardhat run scripts/deploy/index.js --network localhost  a running `npx hardhat node` (resumable)
//   flags (or env): --seed-liquidity (KEEL_SEED_LIQUIDITY=1), --dry-run (KEEL_DRY_RUN=1)
//   Every real run ends with KeelLedger.seal() and an on-chain check that it holds (no flag: it is not optional).
//
//   DIANA testnet (needs the dev key: KEEL_ENV_FILE=<absolute path of the env file> unless the repo has its own .env.local):
//   node scripts/deploy/index.js --network diana --name diana-m4 --dry-run          estimate every step, send nothing
//   node scripts/deploy/index.js --network diana --name diana-m4 --open-window      open an UNSCOPED window, deploy (or resume), seal
//   node scripts/deploy/index.js --network diana --name diana-m4 --seed-liquidity   first liquidity (strong-key add), then wait 30 min
//   (the seal is the last transaction of every run; first liquidity needs no special power, so it also works after it)
//   (with `hardhat run` pass options as env vars: KEEL_DEPLOYMENT=<name>, KEEL_OPEN_WINDOW=1, ...)
//
// Inputs (all optional; there is no admin and no reporter to name):
//   KEEL_FUSD / KEEL_FETH / KEEL_FBTC=0x...   use an existing token instead of deploying a test token (fUSD 6 decimals)
//   KEEL_RESERVE_SEED=<whole fUSD>   reserve seed (default 2,000, D63)
//   KEEL_SEED_FETH="30:90000" KEEL_SEED_FBTC="1:90000"   first-liquidity depth in whole units "<token>:<fUSD>" (0 skips a pool)
//   KEEL_WINDOW_VALUE_UQOR, KEEL_WINDOW_TXS   override the window size; KEEL_GAS_PRICE_GWEI   price used for the dry-run total
// A failed run is resumed by running the same command again: the journal deployments/<name>.journal.json says where.
const argv = process.argv.slice(2);
const argFlag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const net = argFlag("network");
if (net && !process.env.HARDHAT_NETWORK) process.env.HARDHAT_NETWORK = net === "local" ? "hardhat" : net;
const env = (k) => process.env[k] && process.env[k] !== "0";
const flag = (cli, envName) => argv.includes(`--${cli}`) || env(envName);

/** "30:90000" -> {x: "30", u: "90000"} */
function seedFromEnv(v) {
  if (v === undefined || v === "") return undefined;
  const [x, u] = String(v).split(":");
  if (x === undefined || u === undefined) throw new Error(`seed depth ${v} must look like 30:90000 (<token units>:<fUSD units>)`);
  return { x, u };
}

async function main() {
  const hre = require("hardhat");
  const name = hre.network.name;
  const dryRun = flag("dry-run", "KEEL_DRY_RUN");
  const openWindow = flag("open-window", "KEEL_OPEN_WINDOW");
  if (argv.includes("--handover") || env("KEEL_HANDOVER")) throw new Error("--handover no longer exists: every run ends with KeelLedger.seal() (there is no admin to hand over to)");
  if (process.env.KEEL_ADMIN_MEMBERS || process.env.KEEL_REPORTERS) throw new Error("KEEL_ADMIN_MEMBERS / KEEL_REPORTERS no longer exist: AdminQuorum and PriceBrake were deleted");
  const seedLiquidity = flag("seed-liquidity", "KEEL_SEED_LIQUIDITY");
  const m1 = argv.includes("--m1");
  const seedPools = {};
  if (seedFromEnv(process.env.KEEL_SEED_FETH)) seedPools.fETH = seedFromEnv(process.env.KEEL_SEED_FETH);
  if (seedFromEnv(process.env.KEEL_SEED_FBTC)) seedPools.fBTC = seedFromEnv(process.env.KEEL_SEED_FBTC);
  const reserveSeedFusd = process.env.KEEL_RESERVE_SEED !== undefined && process.env.KEEL_RESERVE_SEED !== "" ? BigInt(process.env.KEEL_RESERVE_SEED) : undefined;

  if (name === "hardhat" || name === "localhost") {
    if (m1) {
      const { deployLocal } = require("./lib/local");
      const r = await deployLocal(hre, { dryRun });
      if (!dryRun) console.log(`local M1 deployment complete: KeelAccounts ${r.manifest.contracts.KeelAccounts}`);
      return;
    }
    const { deployLocalFull } = require("./lib/local");
    const { reportDry } = require("./lib/full");
    const { ethers } = require("ethers");
    const r = await deployLocalFull(hre, {
      dryRun, seedLiquidity, seedPools: Object.keys(seedPools).length ? seedPools : undefined, reserveSeedFusd,
      fusdAddress: process.env.KEEL_FUSD || undefined, fethAddress: process.env.KEEL_FETH || undefined, fbtcAddress: process.env.KEEL_FBTC || undefined,
    });
    if (dryRun) {
      const price = ethers.parseUnits(process.env.KEEL_GAS_PRICE_GWEI || "112.5", "gwei");
      console.log(`(local dry run: gas price is the Diana price ${ethers.formatUnits(price, "gwei")} gwei, KEEL_GAS_PRICE_GWEI to change)`);
      reportDry(r, { gasPriceWei: price, maxFeePerGasWei: price * 2n });
    } else console.log(`local deployment complete: KeelAccounts ${r.manifest.contracts.KeelAccounts}${name === "hardhat" ? " (in-process chain: gone when this process exits)" : ""}`);
    return;
  }
  if (name === "diana") {
    const dianaName = argFlag("name") || process.env.KEEL_DEPLOYMENT || undefined;
    if (m1) {
      const { deployDiana } = require("./lib/diana");
      const r = await deployDiana(hre, {
        dryRun, openWindow, name: dianaName, reserveSeedFusd, fusdAddress: process.env.KEEL_FUSD || undefined,
        windowValueUqor: process.env.KEEL_WINDOW_VALUE_UQOR ? BigInt(process.env.KEEL_WINDOW_VALUE_UQOR) : undefined,
        windowTxs: process.env.KEEL_WINDOW_TXS ? Number(process.env.KEEL_WINDOW_TXS) : undefined,
      });
      if (!dryRun) console.log(`Diana M1 deployment complete: KeelAccounts ${r.manifest.contracts.KeelAccounts}`);
      return;
    }
    const { deployDianaFull } = require("./lib/diana");
    const { ethers } = require("ethers");
    const r = await deployDianaFull(hre, {
      dryRun, openWindow, name: dianaName, seedLiquidity, reserveSeedFusd,
      fusdAddress: process.env.KEEL_FUSD || undefined, fethAddress: process.env.KEEL_FETH || undefined, fbtcAddress: process.env.KEEL_FBTC || undefined,
      seedPools: Object.keys(seedPools).length ? seedPools : undefined,
      gasPriceWei: process.env.KEEL_GAS_PRICE_GWEI ? ethers.parseUnits(process.env.KEEL_GAS_PRICE_GWEI, "gwei") : undefined,
      windowValueUqor: process.env.KEEL_WINDOW_VALUE_UQOR ? BigInt(process.env.KEEL_WINDOW_VALUE_UQOR) : undefined,
      windowTxs: process.env.KEEL_WINDOW_TXS ? Number(process.env.KEEL_WINDOW_TXS) : undefined,
    });
    if (!dryRun) console.log(`Diana full deployment: KeelAccounts ${r.manifest.contracts.KeelAccounts}`);
    return;
  }
  throw new Error(`refusing: network ${name} is not local (hardhat/localhost) or diana; QoreChain mainnet (9801) is never a target`);
}

main().then(() => process.exit(0), (e) => { console.error(e?.message ?? e); if (e?.revertData) console.error(`revert data: ${e.revertData}`); process.exit(1); });
