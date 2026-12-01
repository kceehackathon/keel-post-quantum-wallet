// Shared pieces of the Diana TESTNET helpers in scripts/keeper (keeper.mjs, faucet.mjs). Diana only (EVM 9800,
// Cosmos qorechain-diana); every entry point calls guard() first, which refuses any other chain (mainnet 9801 included).
// Secrets: the dev account from KEEL_ENV_FILE (scripts/lib/env.mjs); the keeper account is generated on first use and
// stored in the git-ignored .env.live (scripts/live/lib/live.mjs liveAccount). Nothing secret is printed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import * as live from "../live/lib/live.mjs";

const require = createRequire(import.meta.url);
export { live };
export const REPO = live.REPO;
export const DEFAULT_DEPLOYMENT = "diana-m4";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { createLogReader } = require("../../sdk/keel/logs.js");

export function loadManifest(name = process.env.KEEL_DEPLOYMENT || DEFAULT_DEPLOYMENT) {
  if (!/^diana-[a-z0-9-]+$/.test(name)) throw new Error(`refusing: ${name} is not a Diana deployment name`);
  const m = JSON.parse(readFileSync(join(REPO, "deployments", `${name}.json`), "utf8"));
  if (m.chainId !== 9800) throw new Error(`refusing: manifest ${name} is for chain ${m.chainId}`);
  return m;
}

export async function guard() { await live.guardChain(); }

export const provider = new ethers.JsonRpcProvider(live.qc.EVM_RPC, 9800, { staticNetwork: ethers.Network.from(9800), batchMaxCount: 1, cacheTimeout: -1 });

export const ABI = {
  accounts: ["event AccountOpened(address indexed account, bytes32 pkHash, bytes32 sheetTip, address safeAccount)", "function isOpen(address) view returns (bool)"],
  ledger: ["function flush(address owner, uint8 asset) returns (uint256 credited)", "event Deposited(address indexed account, uint8 asset, uint256 amount, uint256 repaid)"],
  factory: ["function boxOf(address owner) view returns (address)"],
  token: ["function balanceOf(address) view returns (uint256)", "function mint(address to, uint256 amount)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"],
};

/** Block where KeelAccounts was created (events start there). */
export async function deployBlock(m) {
  const rc = await provider.getTransactionReceipt(m.txHashes.KeelAccounts);
  return Number(rc.blockNumber);
}

export function logReader(m) { return createLogReader({ provider, fromBlock: () => deployBlock(m) }); }

export const toQor = (uqor) => (Number(uqor) / 1e6).toFixed(6);
export const qorOf = (a) => (a.startsWith("qor1") ? a : live.qc.evmToQor(ethers.getAddress(a)));
export const evmOf = (a) => (a.startsWith("qor1") ? ethers.getAddress(live.qc.qorToEvm(a)) : ethers.getAddress(a));

/** Fees as ethers sets them on Diana (base fee 100 gwei, tip 12.5 gwei: maxFeePerGas 212.5 gwei). */
export async function feeFields() {
  const fd = await provider.getFeeData();
  return { maxFeePerGas: fd.maxFeePerGas ?? fd.gasPrice, maxPriorityFeePerGas: fd.maxPriorityFeePerGas ?? 0n };
}

/** Wait until the `pending` EVM nonce of `addr` is above `before` (a window tx consumed the sequence). */
export async function waitNonceAbove(addr, before, tries = 40) {
  for (let i = 0; i < tries; i++) { if ((await provider.getTransactionCount(addr, "pending")) > before) return; await sleep(1500); }
  throw new Error(`nonce of ${addr} did not move past ${before}`);
}

/**
 * A live window of `acct` that admits `targets` (all of them) with at least `txs` txs and `uqor` value left; opens one
 * (scoped to exactly `targets`) otherwise. Opening REPLACES any current window (LIVE_GATES W9).
 */
export async function ensureWindow(acct, targets, { txs = 2, uqor = 500_000n, open = { blocks: 3000, maxTxs: 20, maxValue: 2_000_000 }, log = () => {} } = {}) {
  const want = targets.map((t) => t.toLowerCase());
  const w = await live.windowOf(acct.qor);
  const listed = w?.found ? (w.allowed_targets ?? []).map((t) => t.toLowerCase()) : [];
  const admits = w?.found && w.live && !w.native_only && (listed.length === 0 || want.every((t) => listed.includes(t)));
  if (admits && BigInt(w.remaining_txs) >= BigInt(txs) && BigInt(w.remaining_value) >= BigInt(uqor) && Number(w.remaining_blocks ?? 1e9) > 60) return { reused: true, window: w };
  const before = await provider.getTransactionCount(acct.evm, "pending");
  const r = await live.openWindow(acct, { ...open, allowedTargets: want });
  await waitNonceAbove(acct.evm, before);
  log({ event: "window-opened", account: acct.evm, targets: want, cosmosTx: r.broadcast?.txhash, height: r.result?.height, feeUqor: r.feeUqor, ...open });
  return { reused: false, opened: r, window: await live.windowOf(acct.qor) };
}

/** Send an EVM tx from `acct` (gasLimit = estimate x 1.15) and wait for the receipt. */
export async function sendFrom(acct, to, data) {
  const wallet = new ethers.Wallet(acct.privateKey, provider);
  const est = await provider.estimateGas({ from: acct.evm, to, data });
  const gasLimit = (est * 115n + 99n) / 100n;
  const nonce = await provider.getTransactionCount(acct.evm, "pending");
  const tx = await wallet.sendTransaction({ to, data, gasLimit, nonce, ...(await feeFields()) });
  for (let i = 0; i < 80; i++) {
    const rc = await provider.getTransactionReceipt(tx.hash);
    if (rc) { if (rc.status !== 1) throw new Error(`tx ${tx.hash} reverted`); return { hash: tx.hash, block: rc.blockNumber, gasUsed: rc.gasUsed, gasLimit, estimate: est, feeWei: rc.gasUsed * rc.gasPrice }; }
    await sleep(1500);
  }
  throw new Error(`no receipt for ${tx.hash}`);
}

/** One process at a time per account: Cosmos and EVM txs share the sequence (DEPLOY_RUNBOOK 2.4). */
export function serial() {
  let tail = Promise.resolve();
  return (fn) => { const run = tail.then(fn, fn); tail = run.then(() => {}, () => {}); return run; };
}
