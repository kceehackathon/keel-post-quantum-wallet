"use strict";
// Diana (testnet, EVM chain 9800) deployment with the dev account. Secrets come from the env file named by
// KEEL_ENV_FILE (or the repo's .env.local), through scripts/lib/env.mjs; nothing secret is printed or written.
//
// Measured chain rules this follows (docs/DEPLOY_RUNBOOK.md, docs/LIVE_GATES.md):
//  - contract creation is refused in a scoped window, so every deployment tx runs inside an UNSCOPED window;
//  - window value is consumed by gasLimit x maxFeePerGas, and Diana bills max(gasUsed, gasLimit / 2), so
//    gasLimit = ceil(estimate x 1.15);
//  - opening a window advances the EVM nonce and replaces any live window: the nonce is re-read before every tx;
//  - public endpoints are rate-limited: REST calls go through scripts/live/lib/live.mjs (back-off).
const { join } = require("node:path");
const { existsSync, readFileSync } = require("node:fs");
const { pathToFileURL } = require("node:url");
const { ethers } = require("ethers");
const { deployM1, DeployError, gasLimitFor } = require("./core");
const { katVector } = require("./kat");
const { katInCreation } = require("./kat-probe");
const { compileDeployContracts } = require("./compile");

const REPO = join(__dirname, "..", "..", "..");
const EXPLORER = "https://explore.qore.network";
const DEFAULT_NAME = "diana-m1";
const manifestPathOf = (name) => join(REPO, "deployments", `${name}.json`);
const journalPathOf = (name) => join(REPO, "deployments", `${name}.journal.json`);
const MANIFEST = manifestPathOf(DEFAULT_NAME);
const JOURNAL = journalPathOf(DEFAULT_NAME);
/** A deployment name: diana-<lowercase letters, digits, dashes> (D52: a new deployment gets a new name). */
function checkName(name) {
  if (!/^diana-[a-z0-9-]+$/.test(name)) throw new DeployError("BadOption", `deployment name ${name} must look like diana-m1b`);
  return name;
}
const imp = (rel) => import(pathToFileURL(join(REPO, rel)).href);

async function dianaContext() {
  const qc = await imp("scripts/lib/qore-cosmos.mjs");
  const { requireDevAccount } = await imp("scripts/lib/env.mjs");
  const live = await imp("scripts/live/lib/live.mjs");
  const dev = requireDevAccount();
  const provider = new ethers.JsonRpcProvider(qc.EVM_RPC, 9800, { staticNetwork: ethers.Network.from(9800), batchMaxCount: 1, pollingInterval: 1500 });
  const net = await provider.getNetwork();
  if (net.chainId !== 9800n) throw new DeployError("WrongChain", `EVM RPC ${qc.EVM_RPC} reports chain ${net.chainId}, expected 9800`);
  const n = await live.rest("/cosmos/base/tendermint/v1beta1/node_info");
  if (n.json?.default_node_info?.network !== qc.CHAIN_ID) throw new DeployError("WrongChain", `LCD reports network ${n.json?.default_node_info?.network}, expected ${qc.CHAIN_ID}`);
  const wallet = new ethers.Wallet(dev.privateKey, provider);
  if (wallet.address !== dev.evm) throw new DeployError("BadKey", "dev key does not match its address");
  return { qc, live, dev, provider, wallet };
}

/** pqcVerify on the REAL precompile by eth_call: the KAT vector must give true, the flipped one false. */
async function checkKatOnChain(provider, kat) {
  const iface = new ethers.Interface(["function pqcVerify(bytes publicKey, bytes signature, bytes message) view returns (bool)"]);
  const call = async (msg) => {
    const out = await provider.call({ to: "0x0000000000000000000000000000000000000a01", data: iface.encodeFunctionData("pqcVerify", [kat.katPk, kat.katSig, msg]) });
    return out;
  };
  const good = await call(kat.katMsg), bad = await call(kat.katMsgFlipped);
  const one = ethers.zeroPadValue("0x01", 32), zero = ethers.ZeroHash;
  return { valid: good, tampered: bad, ok: good === one && bad === zero };
}

const toQor = (wei) => ethers.formatUnits(wei, 18);
const uqorOf = (wei) => (BigInt(wei) + 10n ** 12n - 1n) / 10n ** 12n;

/** Window check before each tx (or pair): live, unscoped, enough txs and value. */
function windowGuard(ctx) {
  return async ({ label, txs, valueWei }) => {
    const w = await ctx.live.windowOf(ctx.dev.qor);
    const why = !w?.found ? "no window" : !w.live ? "window not live" : (w.allowed_targets ?? []).length ? "window is scoped (creation refused)" : w.native_only ? "window is native-only" : null;
    if (why) throw new DeployError("Window", `${label}: ${why}. Rerun with KEEL_OPEN_WINDOW=1 (or node scripts/diana-setup.mjs window) and the deployment resumes`);
    if (BigInt(w.remaining_txs) < BigInt(txs) || BigInt(w.remaining_value) < uqorOf(valueWei)) {
      throw new DeployError("Window", `${label}: window too small (remaining ${w.remaining_txs} txs, ${w.remaining_value} uqor; need ${txs} txs, ${uqorOf(valueWei)} uqor). Rerun with KEEL_OPEN_WINDOW=1 to resume`);
    }
  };
}

/** Open an unscoped deploy window if the live one cannot hold `txs` txs and `valueUqor`. Waits for the nonce to move. */
async function ensureWindow(ctx, { txs, valueUqor, blocks = 3000, log = console.log }) {
  const w = await ctx.live.windowOf(ctx.dev.qor);
  const usable = w?.found && w.live && !(w.allowed_targets ?? []).length && !w.native_only && BigInt(w.remaining_txs) >= BigInt(txs) && BigInt(w.remaining_value) >= BigInt(valueUqor);
  if (usable) { log(`window: live, unscoped, ${w.remaining_txs} txs and ${w.remaining_value} uqor left: reused`); return null; }
  const before = await ctx.provider.getTransactionCount(ctx.dev.evm, "pending");
  log(`window: opening an UNSCOPED window (${blocks} blocks, ${txs} txs, ${valueUqor} uqor cap)`);
  const r = await ctx.live.openWindow(ctx.dev, { blocks, maxTxs: txs, maxValue: valueUqor });
  for (let i = 0; i < 40; i++) { if ((await ctx.provider.getTransactionCount(ctx.dev.evm, "pending")) > before) break; await new Promise((s) => setTimeout(s, 1500)); }
  log(`window: opened, Cosmos tx ${r.broadcast?.txhash} at height ${r.result?.height}, fee ${r.feeUqor} uqor`);
  return r;
}

/** Gas to assume in a dry run for steps that cannot be estimated before their dependencies exist: the local run. */
function localFallbackGas() {
  const p = join(REPO, "deployments", "local.journal.json");
  if (!existsSync(p)) return {};
  const j = JSON.parse(readFileSync(p, "utf8"));
  const out = {};
  for (const [id, r] of Object.entries(j.steps ?? {})) if (r.gasUsed !== undefined) out[id] = BigInt(r.gasUsed);
  return out;
}

/**
 * @param {object} hre Hardhat runtime (for artifacts only; the provider and key are our own).
 * @param {{dryRun?: boolean, openWindow?: boolean, fusdAddress?: string, log?: Function, windowValueUqor?: bigint, windowTxs?: number}} opt
 */
async function deployDiana(hre, opt = {}) {
  const log = opt.log ?? console.log;
  const name = checkName(opt.name ?? DEFAULT_NAME);
  log(`deployment name: ${name} (manifest deployments/${name}.json)`);
  const ctx = await dianaContext();
  const kat = katVector();
  const katChk = await checkKatOnChain(ctx.provider, kat);
  log(`KAT on the real pqcVerify precompile (eth_call): valid -> ${BigInt(katChk.valid)}, tampered -> ${BigInt(katChk.tampered)}${katChk.ok ? " (OK)" : " (FAIL)"}`);
  if (!katChk.ok) throw new DeployError("KnownAnswer", "the real precompile does not answer the KAT as KeelAccounts' constructor requires; not deploying");
  const katCreate = await katInCreation(ctx.provider, ctx.dev.evm, kat);
  log(`KAT inside a contract creation (eth_call, no override): valid -> ${BigInt(katCreate.valid || "0x0")}, tampered -> ${BigInt(katCreate.tampered || "0x0")}${katCreate.ok ? " (OK)" : " (FAIL)"}`);
  if (!katCreate.ok) throw new DeployError("KnownAnswer", "pqcVerify does not answer the KAT inside a creation context; KeelAccounts' constructor would revert; not deploying");
  const pqc = await ctx.live.pqcAccount(ctx.dev.qor);
  if (!pqc) throw new DeployError("NoPqKey", "the dev account has no registered PQC key (node scripts/diana-setup.mjs register)");
  const balance = await ctx.provider.getBalance(ctx.dev.evm);
  log(`deployer ${ctx.dev.evm} (${ctx.dev.qor}), balance ${toQor(balance)} QOR`);

  const fees = async () => {
    const fd = await ctx.provider.getFeeData();
    return { maxFeePerGas: fd.maxFeePerGas ?? fd.gasPrice, maxPriorityFeePerGas: fd.maxPriorityFeePerGas ?? 0n };
  };
  const artifact = (name) => { try { return hre.artifacts.readArtifactSync(name); } catch (_) { return null; } };
  if (opt.openWindow && !opt.dryRun) await ensureWindow(ctx, { txs: opt.windowTxs ?? 30, valueUqor: opt.windowValueUqor ?? 10_000_000n, log });

  const res = await deployM1({
    network: "diana",
    provider: ctx.provider,
    signer: ctx.wallet,
    artifact,
    tokenArtifact: compileDeployContracts().KeelTestFUSD,
    fusdAddress: opt.fusdAddress,
    manifestPath: opt.manifestPath ?? manifestPathOf(name),
    journalPath: opt.journalPath ?? journalPathOf(name),
    manifestNetwork: name,
    reserveSeedFusd: opt.reserveSeedFusd,
    kat,
    dryRun: !!opt.dryRun,
    fees,
    beforeTx: opt.dryRun ? null : windowGuard(ctx),
    explorer: EXPLORER,
    fallbackGas: localFallbackGas(),
    // KeelAccounts' creation used 5,105,471 gas locally (mock precompile; the real one costs ~0.1M more per verify,
    // LIVE_GATES W7) and Diana's RPC cannot estimate above 5,000,000. 7,000,000 leaves room and costs nothing
    // extra: the billing floor (gasLimit / 2 = 3.5M) is below the real use.
    gasLimitIfEstimateCapped: { "deploy.KeelAccounts": 7_000_000n },
    dryAccountsCheck: async () => ({ id: "check.KeelAccounts", label: "KeelAccounts KAT path: pqcVerify inside a creation (no state override)", source: "eth_call", result: katCreate.ok ? `valid -> 1, tampered -> 0, probe estimateGas ${katCreate.estimateGas}` : "FAIL" }),
    log,
  });

  if (opt.dryRun) {
    const f = await fees();
    const price = (await ctx.provider.send("eth_gasPrice", [])) ?? f.maxFeePerGas;
    const effective = BigInt(price);
    let expected = 0n, windowValue = 0n;
    for (const l of res.lines) if (l.gas) { const gl = gasLimitFor(l.gas); const billed = l.gas > gl / 2n ? l.gas : gl / 2n; expected += billed * effective; windowValue += gl * f.maxFeePerGas; }
    log("");
    log(`dry run: ${res.txCount} txs, Σ gas ${res.gasSum}, Σ gasLimit ${res.gasLimitSum}`);
    log(`  expected fee   ${toQor(expected)} QOR at eth_gasPrice ${ethers.formatUnits(effective, "gwei")} gwei (billed = max(gas, gasLimit/2))`);
    log(`  window value   ${toQor(windowValue)} QOR (Σ gasLimit x maxFeePerGas ${ethers.formatUnits(f.maxFeePerGas, "gwei")} gwei; a cap, not spent)`);
    if (res.missing.length) log(`  NOT ESTIMATED: ${res.missing.join(", ")}`);
    return { ...res, expectedFeeWei: expected, windowValueWei: windowValue, kat: katChk, balance };
  }
  const after = await ctx.provider.getBalance(ctx.dev.evm);
  log(`spent ${toQor(balance - after)} QOR in this run; balance now ${toQor(after)} QOR`);
  log("explorer links (format not verified; the explorer has no source verification):");
  for (const [n, a] of Object.entries(res.manifest.contracts)) log(`  ${n.padEnd(18)} ${EXPLORER}/address/${a}`);
  return { ...res, kat: katChk, spentWei: balance - after };
}


const DEFAULT_FULL_NAME = "diana-m4";

/**
 * FULL deployment (milestone M4) on Diana: modules, listings, optional --seed-liquidity, and the seal as the last step.
 * opt: dryRun, openWindow, name, seedLiquidity, fusdAddress, fethAddress, fbtcAddress,
 *      seedPools, reserveSeedFusd, windowValueUqor, windowTxs, log
 */
async function deployDianaFull(hre, opt = {}) {
  const { deployFull, reportDry } = require("./full");
  const log = opt.log ?? console.log;
  const name = checkName(opt.name ?? DEFAULT_FULL_NAME);
  log(`deployment name: ${name} (manifest deployments/${name}.json)`);
  const ctx = await dianaContext();
  const kat = katVector();
  const katChk = await checkKatOnChain(ctx.provider, kat);
  log(`KAT on the real pqcVerify precompile (eth_call): valid -> ${BigInt(katChk.valid)}, tampered -> ${BigInt(katChk.tampered)}${katChk.ok ? " (OK)" : " (FAIL)"}`);
  if (!katChk.ok) throw new DeployError("KnownAnswer", "the real precompile does not answer the KAT as KeelAccounts' constructor requires; not deploying");
  const katCreate = await katInCreation(ctx.provider, ctx.dev.evm, kat);
  log(`KAT inside a contract creation (eth_call, no override): valid -> ${BigInt(katCreate.valid || "0x0")}, tampered -> ${BigInt(katCreate.tampered || "0x0")}${katCreate.ok ? " (OK)" : " (FAIL)"}`);
  if (!katCreate.ok) throw new DeployError("KnownAnswer", "pqcVerify does not answer the KAT inside a creation context; KeelAccounts' constructor would revert; not deploying");
  const pqc = await ctx.live.pqcAccount(ctx.dev.qor);
  if (!pqc) throw new DeployError("NoPqKey", "the dev account has no registered PQC key (node scripts/diana-setup.mjs register)");
  const balance = await ctx.provider.getBalance(ctx.dev.evm);
  log(`deployer ${ctx.dev.evm} (${ctx.dev.qor}), balance ${toQor(balance)} QOR`);

  const fees = async () => {
    const fd = await ctx.provider.getFeeData();
    return { maxFeePerGas: fd.maxFeePerGas ?? fd.gasPrice, maxPriorityFeePerGas: fd.maxPriorityFeePerGas ?? 0n };
  };
  const artifact = (n) => { try { return hre.artifacts.readArtifactSync(n); } catch (_) { return null; } };
  const tok = compileDeployContracts();
  const fallbackGas = localFallbackGas();
  if (opt.openWindow && !opt.dryRun) {
    // size the window from the local run of the same plan: sum of measured gas x 1.2 x maxFeePerGas, 3,000 blocks (~72 min)
    const f = await fees();
    const sum = Object.values(fallbackGas).reduce((t, g) => t + g, 0n);
    const valueUqor = opt.windowValueUqor ?? ((sum * 12n * f.maxFeePerGas) / 10n / 10n ** 12n) + 1_000_000n;
    await ensureWindow(ctx, { txs: opt.windowTxs ?? Math.max(120, Object.keys(fallbackGas).length + 20), valueUqor, log });
  }
  const res = await deployFull({
    network: "diana",
    provider: ctx.provider,
    signer: ctx.wallet,
    artifact,
    tokenArtifacts: { fUSD: tok.KeelTestFUSD, asset: tok.KeelTestAsset },
    fusdAddress: opt.fusdAddress, fethAddress: opt.fethAddress, fbtcAddress: opt.fbtcAddress,
    manifestPath: opt.manifestPath ?? manifestPathOf(name),
    journalPath: opt.journalPath ?? journalPathOf(name),
    manifestNetwork: name,
    kat,
    seedLiquidity: !!opt.seedLiquidity,
    seedPools: opt.seedPools,
    reserveSeedFusd: opt.reserveSeedFusd,
    actor: { key: ctx.dev.pqc }, // the deployer's registered ML-DSA-87 key; the real pqcVerify checks every signature
    dryRun: !!opt.dryRun,
    fees,
    beforeTx: opt.dryRun ? null : windowGuard(ctx),
    explorer: EXPLORER,
    fallbackGas,
    dryAccountsCheck: async () => ({ id: "check.KeelAccounts", label: "KeelAccounts KAT path: pqcVerify inside a creation (no state override)", source: "eth_call", result: katCreate.ok ? `valid -> 1, tampered -> 0, probe estimateGas ${katCreate.estimateGas}` : "FAIL" }),
    log,
  });

  if (opt.dryRun) {
    const f = await fees();
    const price = BigInt((await ctx.provider.send("eth_gasPrice", [])) ?? f.maxFeePerGas);
    const rep = reportDry(res, { gasPriceWei: opt.gasPriceWei ?? price, maxFeePerGasWei: f.maxFeePerGas, log });
    log(`  deployer balance      ${toQor(balance)} QOR (${balance >= rep.feeWei ? "enough" : "NOT ENOUGH"} for the fees above; the faucet gives 100 QOR per 24 h)`);
    return { ...res, ...rep, kat: katChk, balance };
  }
  const after = await ctx.provider.getBalance(ctx.dev.evm);
  log(`spent ${toQor(balance - after)} QOR in this run; balance now ${toQor(after)} QOR`);
  return { ...res, kat: katChk, spentWei: balance - after };
}

module.exports = { localFallbackGas, deployDianaFull, DEFAULT_FULL_NAME, deployDiana, dianaContext, checkKatOnChain, ensureWindow, windowGuard, MANIFEST, JOURNAL, EXPLORER, manifestPathOf, journalPathOf, checkName };
