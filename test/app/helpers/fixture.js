"use strict";
// deploySystem(): deploys every Keel contract whose artifact exists, wires them, lists the launch markets, seeds the
// fUSD reserve, installs the precompile mocks and registers the known-answer vector. It tolerates any subset of the
// contracts (including none), and works both when KeelAccounts exists and when it does not (placeholder module).
const hre = require("hardhat");
const { installPrecompiles, registerKat, A01, A02 } = require("./precompiles");
const { deployToken } = require("./tokens");
const { rpc } = require("./time");

/** Keel contracts in a sensible deployment order (ARCHITECTURE section 2). A name is deployed only if its artifact exists. */
const KEEL_CONTRACTS = [
  "KeelParams", "KeelLedger", "WQOR", "DepositBoxFactory", "KeelRender", "KeelPolicy", "KeelPools", "KeelCredit", "ClaimDesk",
  "Guardians", "KeelAccounts", "KeelLens", "KeelMover7702",
];

/** Base units the ledger must already hold before a market is listed (KeelConstants.SEED_UNITS). */
const SEED_UNITS = 1000n;
/** fUSD (whole tokens) moved to the ledger and swept into the reserve at deployment (milestone M1 reserve seed). */
const RESERVE_SEED_FUSD = 2000n;
/** Name of the stand-in contract used for KeelAccounts while it does not exist. */
const PLACEHOLDER = "KeelAccountsPlaceholder";

// Names are matched without leading or trailing underscores (`ledger_` -> `ledger`), case-insensitively.
const norm = (s) => s.replace(/^_+|_+$/g, "").toLowerCase();

/**
 * Resolve one constructor input by its NAME. Address inputs match a deployed Keel contract (`ledger_` -> KeelLedger),
 * the precompile addresses (`pqcVerify`, `pqcKeyStatus`), the deployer (`owner`, `admin`, `deployer`) or the fUSD token.
 * `accounts` resolves to `ctx.accountsAddr` when that is known (the precomputed address of KeelAccounts, or the
 * placeholder), and any contract in `ctx.future` resolves to its precomputed address.
 * @returns {{ok: true, value: any} | {ok: false, reason: string, waitFor?: string}}
 */
function resolveParam(input, ctx) {
  const n = norm(input.name);
  if (input.type === "bytes") {
    if (n === "katpk") return { ok: true, value: ctx.kat.katPk };
    if (n === "katsig") return { ok: true, value: ctx.kat.katSig };
    if (n === "katmsg") return { ok: true, value: ctx.kat.katMsg };
  }
  if (input.type === "uint8" && n === "fusddecimals") return { ok: true, value: ctx.fusdDecimals };
  if (input.type !== "address") return { ok: false, reason: `constructor input ${input.name} (${input.type}) is unknown to the kit` };
  if (n === "pqcverify") return { ok: true, value: A01 };
  if (n === "pqckeystatus") return { ok: true, value: A02 };
  if (["owner", "admin", "deployer", "treasury"].includes(n)) return { ok: true, value: ctx.deployer.address };
  if (["fusd", "token", "fusdtoken"].includes(n)) return { ok: true, value: ctx.tokens.fUSD.target };
  if (n === "accounts" && ctx.accountsAddr) return { ok: true, value: ctx.accountsAddr };
  const match = KEEL_CONTRACTS.find((c) => c.toLowerCase() === n || c.toLowerCase() === "keel" + n || c.toLowerCase() === n.replace(/^keel/, "") || c.toLowerCase().replace(/^keel/, "") === n);
  if (!match) return { ok: false, reason: `address input ${input.name} matches no Keel contract` };
  if (ctx.contracts[match]) return { ok: true, value: ctx.contracts[match].target };
  if (ctx.future[match]) return { ok: true, value: ctx.future[match] };
  if (ctx.pending.has(match)) return { ok: false, reason: `needs ${match}`, waitFor: match };
  return { ok: true, value: hre.ethers.ZeroAddress }; // a module that does not exist yet (later milestones may be address(0))
}

/** Resolve every constructor input of `name`. @returns {Promise<{args: any[], factory: object} | {blocked: string} | {failure: string}>} */
async function resolveArgs(name, ctx) {
  const factory = await hre.ethers.getContractFactory(name, ctx.deployer);
  const args = [];
  for (const input of factory.interface.deploy.inputs) {
    const r = resolveParam(input, ctx);
    if (!r.ok) return r.waitFor ? { blocked: r.waitFor } : { failure: r.reason };
    args.push(r.value);
  }
  return { args, factory };
}

async function deployOne(name, ctx, resolved) {
  const c = await resolved.factory.deploy(...resolved.args);
  await c.waitForDeployment();
  ctx.contracts[name] = c;
  ctx.pending.delete(name);
  return c;
}

/** Deploy every pending contract (except `exclude`) whose dependencies are met, in passes, until nothing more can be. */
async function deployPasses(ctx, exclude = []) {
  let progress = true;
  while (progress) {
    progress = false;
    for (const name of KEEL_CONTRACTS) {
      if (!ctx.pending.has(name) || exclude.includes(name)) continue;
      const r = await resolveArgs(name, ctx);
      if (r.failure) { ctx.skipped[name] = r.failure; ctx.pending.delete(name); progress = true; continue; }
      if (r.blocked) continue;
      await deployOne(name, ctx, r);
      progress = true;
    }
  }
}

async function deployPlaceholder(ctx) {
  const f = await hre.ethers.getContractFactory(PLACEHOLDER, ctx.deployer);
  const c = await f.deploy();
  await c.waitForDeployment();
  ctx.placeholders.KeelAccounts = c;
  ctx.accountsAddr = c.target;
  return c;
}

/**
 * Deploy the system. Installs the precompile mocks at 0xa01/0xA02, registers the KAT vector, deploys the fUSD token
 * (6 decimals) and the other launch tokens, then every Keel contract that exists, resolving constructor arguments by
 * parameter name (leading and trailing underscores stripped). A contract whose constructor the kit cannot satisfy is
 * recorded in `skipped` with the reason (never silently).
 *
 * KeelAccounts and ClaimDesk need each other's address (ClaimDesk takes accounts_, KeelAccounts takes the claim desk).
 * When KeelAccounts' artifact exists, ClaimDesk is deployed at the deployer's nonce n and KeelAccounts at n + 1, so
 * ClaimDesk is given the precomputed address of KeelAccounts. When it does not exist, `KeelAccountsPlaceholder` is
 * deployed instead and used as the accounts module everywhere (`accountsIsPlaceholder` is then true); it answers
 * `isOpen` from `setOpen` and nothing else.
 *
 * Wiring (once, deployer only), following the ledger's listing rules: KeelPolicy.wire(accounts, guardians, credit),
 * KeelLedger.wire(...) (KeelParams has no wiring: every parameter is fixed in it). The kit does not seal. Listing: ids 0..3
 * only (fUSD, fETH, fBTC, WQOR) before any deposit, each with SEED_UNITS already at the ledger. Reserve: RESERVE_SEED_FUSD
 * fUSD transferred to the ledger, then sweepToReserve(0).
 *
 * @param {object} [opts]
 * @param {boolean} [opts.gasMock] install MockPqcGas instead of the base mock.
 * @returns {Promise<{deployer, users: any[], mocks: object, kat: object, tokens: Record<string, object>, contracts: Record<string, object>,
 *   skipped: Record<string, string>, placeholders: Record<string, object>, accountsAddress: string, accountsIsPlaceholder: boolean, wired: boolean}>}
 */
async function deploySystem(opts = {}) {
  const signers = await hre.ethers.getSigners();
  const deployer = signers[0];
  const mocks = await installPrecompiles(opts.gasMock ? "MockPqcGas" : "MockPqcPrecompile");
  const kat = await registerKat(mocks);
  const fUSD = await deployToken("Decimals6Token", deployer);
  const ctx = {
    deployer, kat, tokens: { fUSD }, contracts: {}, skipped: {}, pending: new Set(), future: {}, placeholders: {},
    accountsAddr: null, fusdDecimals: Number(await fUSD.decimals()),
  };

  for (const n of KEEL_CONTRACTS) if (await hre.artifacts.artifactExists(n)) ctx.pending.add(n);
  const pairNeeded = ctx.pending.has("KeelAccounts") && ctx.pending.has("ClaimDesk");
  if (!ctx.pending.has("KeelAccounts")) await deployPlaceholder(ctx);

  // phase 1: everything that does not sit in the ClaimDesk <-> KeelAccounts cycle
  await deployPasses(ctx, pairNeeded ? ["ClaimDesk", "KeelAccounts"] : []);

  // phase 2: the cycle. ClaimDesk at nonce n, KeelAccounts at n + 1.
  if (pairNeeded) {
    const from = deployer.address;
    const n = await hre.ethers.provider.getTransactionCount(from, "pending");
    ctx.future = { ClaimDesk: hre.ethers.getCreateAddress({ from, nonce: n }), KeelAccounts: hre.ethers.getCreateAddress({ from, nonce: n + 1 }) };
    ctx.accountsAddr = ctx.future.KeelAccounts;
    const accArgs = await resolveArgs("KeelAccounts", ctx);
    if (accArgs.args) {
      await deployOne("ClaimDesk", ctx, await resolveArgs("ClaimDesk", ctx));
      const acc = await deployOne("KeelAccounts", ctx, accArgs);
      if (acc.target !== ctx.future.KeelAccounts || ctx.contracts.ClaimDesk.target !== ctx.future.ClaimDesk) {
        throw new Error("kit: ClaimDesk / KeelAccounts deployed at unexpected addresses (nonce drift)");
      }
    } else {
      // KeelAccounts cannot be built by the kit: report it, and use the placeholder so the rest is still wired for real
      ctx.skipped.KeelAccounts = accArgs.failure ?? `needs ${accArgs.blocked}`;
      ctx.pending.delete("KeelAccounts");
      ctx.future = {};
      await deployPlaceholder(ctx);
    }
    ctx.future = {};
  }

  // phase 3: whatever was waiting for the cycle
  await deployPasses(ctx);
  for (const name of ctx.pending) ctx.skipped[name] = "constructor dependencies form a cycle or were never deployed";

  const c = ctx.contracts;
  const addr = (n) => (c[n] ? c[n].target : hre.ethers.ZeroAddress);
  const accountsAddress = c.KeelAccounts ? c.KeelAccounts.target : ctx.accountsAddr;
  const accountsIsPlaceholder = !c.KeelAccounts;
  const tokens = ctx.tokens;
  let wired = false;
  if (c.KeelLedger) {
    const L = c.KeelLedger;
    if (c.KeelPolicy) await (await c.KeelPolicy.wire(accountsAddress, addr("Guardians"), addr("KeelCredit"))).wait();
    await (await L.wire(accountsAddress, addr("KeelPolicy"), addr("KeelPools"), addr("KeelCredit"), addr("ClaimDesk"), addr("DepositBoxFactory"), addr("KeelParams"))).wait();

    // list the launch assets (ids 0..3), each seeded with SEED_UNITS at the ledger first
    tokens.fETH = await deployToken("Decimals8Token", deployer);
    tokens.fBTC = await deployToken("Decimals8Token", deployer);
    for (const [symbol, token] of [["fUSD", fUSD], ["fETH", tokens.fETH], ["fBTC", tokens.fBTC]]) {
      await (await token.mint(deployer.address, SEED_UNITS)).wait();
      await (await token.transfer(L.target, SEED_UNITS)).wait();
      await (await L.listMarket(token.target, symbol)).wait();
    }
    if (c.WQOR) {
      await (await c.WQOR.deposit({ value: SEED_UNITS })).wait();
      await (await c.WQOR.transfer(L.target, SEED_UNITS)).wait();
      await (await L.listMarket(c.WQOR.target, "WQOR")).wait();
      tokens.WQOR = c.WQOR;
    }

    // reserve seed: tokens straight to the ledger, then the surplus (balanceOf - cash) becomes reserve
    const reserve = RESERVE_SEED_FUSD * 10n ** BigInt(ctx.fusdDecimals);
    await (await fUSD.mint(deployer.address, reserve)).wait();
    await (await fUSD.transfer(L.target, reserve)).wait();
    await (await L.sweepToReserve(0)).wait();
    wired = true;
  }

  return { deployer, users: signers.slice(1), mocks, kat, tokens, contracts: c, skipped: ctx.skipped, placeholders: ctx.placeholders, accountsAddress, accountsIsPlaceholder, wired };
}

let cached = null;

/**
 * Fixture loader in the style of hardhat-network-helpers' loadFixture (not installed): the first call runs
 * {@link deploySystem} and snapshots; later calls revert to that snapshot, so every test starts from the same chain.
 * If the snapshot is gone (another suite reverted past it) the system is deployed again.
 * @param {object} [opts] passed to deploySystem; a different `gasMock` value forces a redeploy.
 */
async function loadSystem(opts = {}) {
  const key = JSON.stringify(opts);
  if (cached && cached.key === key && (await rpc("evm_revert", [cached.id]))) {
    cached.id = await rpc("evm_snapshot");
    return cached.system;
  }
  const system = await deploySystem(opts);
  cached = { key, system, id: await rpc("evm_snapshot") };
  return system;
}

module.exports = { KEEL_CONTRACTS, SEED_UNITS, RESERVE_SEED_FUSD, deploySystem, loadSystem };
