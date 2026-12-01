"use strict";
// The world of the stateful invariant campaign: the WHOLE Keel system on the base MockPqcPrecompile with real
// ML-DSA-87 signatures, exactly as wired and SEALED for M4 by scripts/deploy/lib/full.js (fixture_m3.js order for the M3
// modules; KeelLedger.seal() after the listings, so no address has special powers):
//   markets 0 fUSD (6 dec), 1 fETH (18), 2 fBTC (8), 3 WQOR (the real WQOR contract, 18; the box wrap target);
//   pools 0 fETH/fUSD (30 / 90,000), 1 fBTC/fUSD (1 / 90,000), 2 WQOR/fUSD (1,800 / 90,000);
//   KeelParams is constants only (AdminQuorum, PriceBrake and every setter were deleted; the Tripwire earlier). Nobody is admin.
// Actors (every one a real signer; credentials are modelled explicitly so the generator only ever presents what an
// actor really holds):
//   victims  V0 plain (fUSD + fETH + WQOR, no LP, no debt), V1 lp (as V0 + 2 fETH of LP), V2 tight (fUSD collateral,
//            fUSD loan at H_CF 2.10, borrow limit raised by the owner), V3 limit (borrow limit raised to 2,000, no loan).
//            Each has an active saved payee (an outside address), a safe account committed at open (its recovery
//            sheet preimages are known only to the owner) and a deposit box.
//   thief    a Keel account T plus outside addresses TX0, TX1.
//   third    whales W0..W5 (Keel accounts, deep in every asset), liquidator L (liquidator mode), saver S (300,000 fUSD),
//            borrowers B0, B1 (fETH-collateral loans, limits raised), grinder G (I6 tiny operations), newcomers N0..N2
//            (keyed, not open), outsiders O0, O1 (plain EOAs), keeper K (plain EOA).
//   (no admin and no reporter actor class: those roles no longer exist; the deployer is an actor with no power)
const hre = require("hardhat");
const { ethers } = hre;
const { keccak_256 } = require("@noble/hashes/sha3.js");
const kit = require("../helpers");
const sdk = require("../../../sdk");
const F = require("../accounts/fixture");
const M3 = require("../accounts/fixture_m3");

const U = 10n ** 6n;
const E18 = 10n ** 18n;
const E8 = 10n ** 8n;
const WAD = 10n ** 18n;
const RAY = 10n ** 27n;
const RAY2 = RAY * RAY;
const H = 3600, D = 86400;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const DEC = [6, 18, 8, 18];
const UNIT = DEC.map((d) => 10n ** BigInt(d));
const SYMS = ["fUSD", "fETH", "fBTC", "WQOR"];
// fair price per pool: fUSD base units per X base unit x 1e18
const P0 = [
  (3_000n * U * WAD) / E18, // fETH 3,000
  (90_000n * U * WAD) / E8, // fBTC 90,000
  (50n * U * WAD) / E18, // WQOR 50
];
const SEED = [[30n * E18, 90_000n * U], [1n * E8, 90_000n * U], [1_800n * E18, 90_000n * U]];
const POOL_X = [1, 2, 3];
const BIG = 10n ** 30n;

/** Every error of every artifact, for decoding reverts by name. */
function allErrorsIface() {
  const names = ["KeelAccounts", "KeelAccountsExt", "KeelPolicy", "KeelLedger", "KeelPools", "KeelCredit", "ClaimDesk", "KeelParams",
    "WQOR", "DepositBox", "DepositBoxFactory", "KeelRender", "KeelTestToken", "MockPqcPrecompile"];
  const seen = new Set();
  const frags = [];
  for (const n of names) {
    let art;
    try { art = hre.artifacts.readArtifactSync(n); } catch (_) { continue; }
    for (const f of art.abi) if (f.type === "error") { const k = f.name + "(" + f.inputs.map((i) => i.type).join(",") + ")"; if (!seen.has(k)) { seen.add(k); frags.push(f); } }
  }
  frags.push({ type: "error", name: "Error", inputs: [{ name: "m", type: "string" }] });
  frags.push({ type: "error", name: "Panic", inputs: [{ name: "c", type: "uint256" }] });
  return new ethers.Interface(frags);
}

let labelN = 0;
const NSYB = 24;
/** A deterministic plain EOA (no PQ key), funded with native coin. */
function plainWallet(label) {
  const w = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(`inv/plain/${label}`)), ethers.provider);
  return w;
}
async function keyed(label, balance = 10n ** 30n) {
  const a = await kit.freshAccount(undefined, { label: `inv/${label}/${++labelN}`, balance });
  return a;
}

async function openAccount(sys, a, { sheetLabel, safe, session = true } = {}) {
  let tip = ethers.ZeroHash;
  let chain = null;
  if (sheetLabel) { chain = F.sheetChain(a.address, sheetLabel); tip = chain.tip; }
  if (safe && safe !== ethers.ZeroAddress) await kit.acceptSafe(sys.accounts, safe, a.address); // the owner's own safe accepts it
  const data = await kit.signAction(a.wallet, sys.accounts, "open", [tip, safe ?? ethers.ZeroAddress]);
  await (await a.wallet.sendTransaction({ to: sys.accounts.target, data })).wait();
  a.opened = true;
  a.sheet = chain;
  a.sheetIdx = 0;
  a.c = sys.accounts.connect(a.wallet);
  if (session) await F.login(sys, a, 17_000);
  return a;
}

async function fund(sys, who, asset, amount) {
  const box = await sys.factory.boxOf(who);
  if (asset === 3) {
    const [dep] = await ethers.getSigners();
    await (await sys.wqor.connect(dep).deposit({ value: amount })).wait();
    await (await sys.wqor.connect(dep).transfer(box, amount)).wait();
  } else {
    await (await sys.tokens[asset].mint(box, amount)).wait();
  }
  await (await sys.ledger.connect(sys.keeper).flush(who, asset)).wait();
}

async function keeperPoke(sys) {
  for (let p = 0; p < 3; p++) await (await sys.pools.connect(sys.keeper).poke(p)).wait();
  for (const x of POOL_X) await (await sys.credit.connect(sys.keeper).pokeCeiling(x)).wait();
}
async function warm(sys, seconds, step = H) {
  for (let t = 0; t < seconds; t += step) { await kit.increaseTime(Math.min(step, seconds - t)); await keeperPoke(sys); }
}

async function raiseBorrowLimit(sys, a, limit) {
  const cur = await sys.policy.limitsOf(a.address);
  const l = { eNewPerDayUsd: cur.eNewPerDayUsd, ePayeePerDayUsd: cur.ePayeePerDayUsd, eSwapPerDayUsd: cur.eSwapPerDayUsd, eBorrowMaxUsd: limit, dailyTotalUsd: cur.dailyTotalUsd };
  const r = await (await F.eq(sys, a, "setLimits", [l])).wait();
  return F.held(sys, r);
}

/**
 * Build the world once. Returns `sys` with every contract, `actors` (by name) and helpers. ~2-3 minutes.
 */
async function buildWorld() {
  const t0 = Date.now();
  const signers = await ethers.getSigners();
  const [deployer, keeperS, , relayer] = signers;
  for (const s of signers) await ethers.provider.send("hardhat_setBalance", [s.address, "0x" + (10n ** 32n).toString(16)]);
  const mocks = await kit.installPrecompiles();
  const kat = await kit.registerKat(mocks);
  const fUSD = await kit.deployToken("Decimals6Token", deployer);
  const fETH = await F.deploy("KeelTestToken", ["fETH", "fETH", 18], deployer);
  const fBTC = await kit.deployToken("Decimals8Token", deployer);

  const params = await F.deploy("KeelParams", [6], deployer);
  const ledger = await F.deploy("KeelLedger", [], deployer);
  const render = await F.deploy("KeelRender", [ledger.target], deployer);
  const policy = await F.deploy("KeelPolicy", [ledger.target, params.target], deployer);
  const wqor = await F.deploy("WQOR", [], deployer);
  const factory = await F.deploy("DepositBoxFactory", [ledger.target, wqor.target], deployer);
  const pools = await F.deploy("KeelPools", [ledger.target, params.target], deployer);
  const credit = await F.deploy("KeelCredit", [ledger.target, pools.target, params.target, policy.target], deployer);
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predicted = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const desk = await F.deploy("ClaimDesk", [ledger.target, predicted], deployer);
  const args = [ledger.target, policy.target, render.target, pools.target, credit.target, desk.target, ethers.ZeroAddress,
    params.target, kat.katPk, kat.katSig, kat.katMsg];
  const accountsRaw = await (await ethers.getContractFactory("KeelAccounts", deployer)).deploy(...args, { gasLimit: 30_000_000 });
  await accountsRaw.waitForDeployment();
  if (accountsRaw.target !== predicted) throw new Error("world: CREATE prediction failed");
  const ext = await ethers.getContractAt("KeelAccountsExt", await accountsRaw.EXT());
  const accounts = new ethers.Contract(accountsRaw.target, M3.mergedAbi(), deployer);

  // (the six governance keys this world used to create: skip their labels so every actor keeps its address and key)
  labelN += 6;

  await (await ledger.wire(accounts.target, policy.target, pools.target, credit.target, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, ethers.ZeroAddress, credit.target)).wait();
  await (await pools.wire(accounts.target, credit.target)).wait();
  await (await credit.wire(accounts.target)).wait();
  // markets 0..3 (deployer, before the first deposit)
  await (await fUSD.mint(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(fUSD.target, "fUSD")).wait();
  await (await fETH.mint(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(fETH.target, "fETH")).wait();
  await (await fBTC.mint(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(fBTC.target, "fBTC")).wait();
  await (await wqor.deposit({ value: 1000n })).wait();
  await (await wqor.transfer(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(wqor.target, "WQOR")).wait();
  for (const x of POOL_X) await (await pools.listPool(x)).wait();
  await (await fUSD.mint(ledger.target, 2_000n * U)).wait();
  await (await ledger.sweepToReserve(0)).wait();
  await (await ledger.seal()).wait(); // the deployment's last step: from here on the deployer has no power

  const tokens = [fUSD, fETH, fBTC, wqor];
  const probe = await F.deploy("InvProbe", [], deployer);
  const sys = {
    deployer, keeper: keeperS, relayer, mocks, kat, ledger, render, policy, params, wqor, factory, pools, credit, desk, accounts,
    accountsRaw, ext, tokens, fUSD, fETH, fBTC, probe, ctorArgs: args,
  };
  sys.kitSystem = { contracts: { KeelAccounts: accounts } };
  sys.errIface = allErrorsIface();
  sys.paramsView0 = await require("./seq").paramsView(sys);

  // ------------------------------------------------------------------ actors
  const A = {};
  const mk = async (name, o = {}) => { const a = await keyed(name); a.name = name; A[name] = a; if (o.open !== false) await openAccount(sys, a, o); return a; };
  // seed liquidity providers (one per pool)
  for (let p = 0; p < 3; p++) {
    const lp = await mk(`seedLP${p}`, { session: false });
    await fund(sys, lp.address, POOL_X[p], SEED[p][0]);
    await fund(sys, lp.address, 0, SEED[p][1]);
    await (await F.eq(sys, lp, "addLiquidity", [p, SEED[p][0], SEED[p][1], 0n])).wait();
    await (await credit.connect(keeperS).pokeCeiling(POOL_X[p])).wait();
  }
  await mk("S", { session: false });
  await fund(sys, A.S.address, 0, 300_000n * U);
  await fund(sys, A.S.address, 1, 50n * E18);
  await fund(sys, A.S.address, 2, 2n * E8);
  await fund(sys, A.S.address, 3, 5_000n * E18);
  // victims: safe accounts are keyed outside addresses (registered keys, not open)
  for (let i = 0; i < 4; i++) {
    const safe = await keyed(`safe${i}`);
    safe.name = `safe${i}`; A[safe.name] = safe;
    const payee = plainWallet(`P${i}`);
    await ethers.provider.send("hardhat_setBalance", [payee.address, "0x" + (10n ** 24n).toString(16)]);
    A[`P${i}`] = { name: `P${i}`, wallet: payee, address: payee.address };
    await mk(`V${i}`, { sheetLabel: `inv/sheet/V${i}`, safe: safe.address });
  }
  // thief, third parties
  await mk("T");
  for (const n of ["TX0", "TX1", "O0", "O1"]) {
    const w = plainWallet(n);
    await ethers.provider.send("hardhat_setBalance", [w.address, "0x" + (10n ** 24n).toString(16)]);
    A[n] = { name: n, wallet: w, address: w.address };
  }
  for (let i = 0; i < 6; i++) await mk(`W${i}`);
  for (let i = 0; i < NSYB; i++) await mk(`Y${i}`, { session: false });
  await mk("L");
  await mk("B0"); await mk("B1"); await mk("G");
  for (let i = 0; i < 3; i++) { const n = await keyed(`N${i}`); n.name = `N${i}`; A[n.name] = n; }
  A.K = { name: "K", wallet: keeperS, address: keeperS.address };

  // funding
  for (const v of ["V0", "V1", "V2", "V3"]) {
    await fund(sys, A[v].address, 0, 20_000n * U);
    await fund(sys, A[v].address, 1, 10n * E18);
    await fund(sys, A[v].address, 3, 200n * E18);
  }
  for (let i = 0; i < 6; i++) {
    const w = A[`W${i}`].address;
    await fund(sys, w, 0, 2_000_000n * U); await fund(sys, w, 1, 300n * E18); await fund(sys, w, 2, 10n * E8); await fund(sys, w, 3, 20_000n * E18);
  }
  for (let i = 0; i < NSYB; i++) { const y = A[`Y${i}`].address; await fund(sys, y, 0, 300_000n * U); await fund(sys, y, 1, 80n * E18); await fund(sys, y, 2, 3n * E8); await fund(sys, y, 3, 5_000n * E18); }
  await fund(sys, A.L.address, 0, 300_000n * U); await fund(sys, A.L.address, 1, 50n * E18);
  await fund(sys, A.T.address, 0, 10n * U);
  for (const b of ["B0", "B1"]) { await fund(sys, A[b].address, 1, 1n * E18); await fund(sys, A[b].address, 0, 100n * U); }
  await fund(sys, A.G.address, 0, 1_000n * U); await fund(sys, A.G.address, 1, 1n * E18); await fund(sys, A.G.address, 3, 10n * E18);

  // limits raised by owners (held 48 h): V2 (loan), V3 (2,000, unused), B0, B1 (third-party loans)
  const raises = [];
  raises.push(await raiseBorrowLimit(sys, A.V2, 1_000_000n * U));
  raises.push(await raiseBorrowLimit(sys, A.V3, 2_000n * U));
  raises.push(await raiseBorrowLimit(sys, A.B0, 1_000_000n * U));
  raises.push(await raiseBorrowLimit(sys, A.B1, 1_000_000n * U));
  // payees (24 h)
  for (let i = 0; i < 4; i++) await (await F.eq(sys, A[`V${i}`], "savePayee", [A[`P${i}`].address, ethers.ZeroHash])).wait();
  // V1: 2 fETH of LP
  const s0 = await pools.pool(0);
  await (await F.eq(sys, A.V1, "addLiquidity", [0, 2n * E18, (2n * E18 * s0.curveU) / s0.curveX + 10n, 0n])).wait();
  // warm 49 h with hourly keeper pokes
  await warm(sys, 49 * H);
  for (const r of raises) await (await accounts.connect(keeperS).execute(r.heldId, r.content)).wait();
  for (const v of ["V0", "V1", "V2", "V3", "B0", "B1"]) await F.login(sys, A[v], 17_000);
  // V2: tight fUSD loan (fUSD collateral only) at H_CF ~2.10
  await (await F.eq(sys, A.V2, "setCollateral", [[0, false], true])).wait();
  const c2 = (await credit.borrowCapacity(A.V2.address)).eqUsd;
  await (await F.eq(sys, A.V2, "borrow", [0, (c2 * 10_000n) / 13_000n])).wait();
  // third-party loans: B0 fUSD against fETH at H_CF ~1.25, B1 fUSD against fETH at ~1.05 (liquidation candidates)
  for (const [b, h] of [["B0", 12_500n], ["B1", 10_500n]]) {
    await (await F.eq(sys, A[b], "setCollateral", [[1, false], true])).wait();
    const c = (await credit.borrowCapacity(A[b].address)).eqUsd;
    await (await F.eq(sys, A[b], "borrow", [0, (c * 10_000n) / h])).wait();
  }
  await warm(sys, 3 * H);
  for (const v of ["V0", "V1", "V2", "V3", "T", "W0", "W1", "W2", "W3", "W4", "W5", "L", "B0", "B1", "G"]) await F.login(sys, A[v], 17_000);

  sys.A = A;
  sys.poolHolders = [];
  for (let p = 0; p < 3; p++) sys.poolHolders.push(await pools.poolHolder(p));
  sys.holders = holderList(sys);
  sys.buildSeconds = (Date.now() - t0) / 1000;
  return sys;
}

/** Every address that can hold Keel value in this world (the share-sum invariants enumerate exactly these). */
function holderList(sys) {
  const A = sys.A;
  const out = [];
  const add = (a) => { if (a && !out.some((x) => x.toLowerCase() === a.toLowerCase())) out.push(ethers.getAddress(a)); };
  for (const k of Object.keys(A)) add(A[k].address);
  add(DEAD);
  for (const h of sys.poolHolders) add(h);
  add(sys.policy.target);
  add(sys.desk.target);
  return out;
}

module.exports = {
  U, E18, E8, WAD, RAY, RAY2, H, D, DEAD, DEC, UNIT, SYMS, P0, SEED, POOL_X, BIG, buildWorld, openAccount, fund, keeperPoke, warm, keyed,
  holderList, allErrorsIface, plainWallet, NSYB,
};
