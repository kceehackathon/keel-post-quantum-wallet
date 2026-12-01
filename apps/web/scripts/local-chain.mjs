// Local test chain for apps/web (Hardhat node, chain 31337) with the REAL Keel contracts: M2 (pools) by default, M1
// with --m1 (deployLocalM2 below for the M2 additions).
//
//   npm run local:chain     start `hardhat node` on 127.0.0.1:8545 and deploy the M2 system (stays in the foreground)
//   npm run local:deploy    deploy the M2 system to a node that is already running (KEEL_LOCAL_RPC, default :8545)
//   ... --m1                the M1 system only (no pools), as before
//
// What is deployed (the same order and wiring as test/app/accounts/fixture.js, which the deploy script follows):
//    1 KeelParams(6)  2 KeelLedger  3 KeelRender(ledger)  4 KeelPolicy(ledger, params)  5 WQOR
//    6 DepositBoxFactory(ledger, wqor)  7 ClaimDesk(ledger, predicted KeelAccounts)
//    8 KeelAccounts(ledger, policy, render, 0, 0, claimDesk, 0, params, KAT pk/sig/msg)
//    9 ledger.wire  10 policy.wire  11 seed 1,000 base units of fUSD, listMarket(fUSD)  (KeelParams has no wiring)
// Test-only pieces, and only these:
//   fUSD           KeelTestToken (6 decimals, public mint): a TEST token, so "Get test fUSD" can mint it
//   0x..0a01/0a02  MockPqcPrecompile (base): answers "valid" only for (key, signature, text) triples that were verified
//                  off chain with real ML-DSA-87 first; never accept-all. Stands in for QoreChain's precompiles.
//   logins         the SDK's MODEL session provider (in the app): a labelled simulation of QoreChain's windows
// The manifest is written in exactly the format of deployments/schema.json (what the deploy script writes for Diana), so the same
// app build points at Diana by swapping the manifest (VITE_KEEL_NETWORK / VITE_KEEL_MANIFEST, README "Diana").
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, getAddress, getCreateAddress, hexlify, keccak256, concat, toUtf8Bytes } from "ethers";

const here = dirname(fileURLToPath(import.meta.url));
export const WEB = resolve(here, "..");
export const ROOT = resolve(WEB, "../..");
const ART = resolve(ROOT, "artifacts/contracts");
export const A01 = "0x0000000000000000000000000000000000000a01";
export const A02 = "0x0000000000000000000000000000000000000a02";
const require = createRequire(import.meta.url);

const artifact = (rel, name) => {
  const p = resolve(ART, rel, `${name}.json`);
  if (!existsSync(p)) throw new Error(`missing artifact ${p}: run "npm run compile" in the repo root first`);
  return JSON.parse(readFileSync(p, "utf8"));
};

export function ensureCompiled() {
  if (existsSync(resolve(ART, "app/KeelAccounts.sol/KeelAccounts.json")) && existsSync(resolve(ART, "test/keel/common/KeelTestTokens.sol/KeelTestToken.json"))) return;
  const r = spawnSync(process.execPath, [resolve(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "compile"], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) throw new Error("hardhat compile failed");
}

/** Start `hardhat node` (resolves once it answers eth_chainId). Returns the child process. */
export async function startNode({ port = 8545, quiet = false } = {}) {
  ensureCompiled();
  const child = spawn(process.execPath, [resolve(ROOT, "node_modules/hardhat/internal/cli/cli.js"), "node", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: ROOT, stdio: quiet ? "ignore" : ["ignore", "inherit", "inherit"],
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240; i++) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return { child, url };
    } catch { /* not up yet */ }
    if (child.exitCode !== null) throw new Error("hardhat node exited");
    await new Promise((s) => setTimeout(s, 500));
  }
  child.kill();
  throw new Error("hardhat node did not start");
}

const MOCK_ABI = ["function allowTriple(bytes32 tripleHash)", "function registerKey(address account, uint8 algorithmId, bytes pubkey, bool possessionProven)"];

/** The known-answer vector KeelAccounts' constructor checks (D40), registered with the verifier stand-in. */
async function knownAnswer(signer) {
  const pqkey = require(resolve(ROOT, "sdk/keel/pqkey.js"));
  const seed = keccak256(toUtf8Bytes("keel-web-local/kat/seed"));
  const seedBytes = Uint8Array.from(Buffer.from(seed.slice(2), "hex"));
  const msg = toUtf8Bytes("KEEL KNOWN ANSWER TEST v1");
  const { sig, publicKey } = pqkey.signWithSeed(seedBytes, msg);
  if (!pqkey.verify(sig, msg, publicKey)) throw new Error("KAT does not verify");
  const h = keccak256(AbiCoder.defaultAbiCoder().encode(["bytes", "bytes", "bytes"], [hexlify(publicKey), hexlify(sig), hexlify(msg)]));
  await (await new Contract(A01, MOCK_ABI, signer).allowTriple(h)).wait();
  return { katPk: hexlify(publicKey), katSig: hexlify(sig), katMsg: hexlify(msg) };
}

/**
 * Deploy the M1 system and return {manifest, notes, addresses}. Writes config/local.json (deployments/schema.json
 * format) and config/local.standins.json unless `write` is false.
 */
export async function deployLocal({ rpc = process.env.KEEL_LOCAL_RPC ?? "http://127.0.0.1:8545", write = true, milestone = "M1", makerRounds = 2 } = {}) {
  ensureCompiled();
  if (milestone === "M2") return deployLocalM2({ rpc, write, makerRounds });
  const provider = new JsonRpcProvider(rpc, undefined, { staticNetwork: true, polling: true, pollingInterval: 100, cacheTimeout: -1 });
  const net = await provider.getNetwork();
  if (net.chainId !== 31337n) throw new Error(`refusing: chain ${net.chainId} is not the local Hardhat chain 31337`);
  const deployer = await provider.getSigner(0);
  // (signer 1 is unused: it held a role that was deleted, FORMAL_SAFETY C3)
  const me = getAddress(await deployer.getAddress());
  const mock = artifact("test/MockPqcPrecompile.sol", "MockPqcPrecompile");
  for (const a of [A01, A02]) await provider.send("hardhat_setCode", [a, mock.deployedBytecode]);
  const kat = await knownAnswer(deployer);

  const txHashes = {};
  const deploy = async (name, rel, cname, args = []) => {
    const art = artifact(rel, cname);
    const c = await new ContractFactory(art.abi, art.bytecode, deployer).deploy(...args);
    await c.waitForDeployment();
    if (name) txHashes[name] = c.deploymentTransaction().hash;
    return c;
  };
  const fusd = await deploy(null, "test/keel/common/KeelTestTokens.sol", "KeelTestToken", ["Keel test fUSD", "fUSD", 6]);
  const params = await deploy("KeelParams", "app/KeelParams.sol", "KeelParams", [6]);
  const ledger = await deploy("KeelLedger", "app/KeelLedger.sol", "KeelLedger");
  const renderC = await deploy("KeelRender", "app/KeelRender.sol", "KeelRender", [ledger.target]);
  const policy = await deploy("KeelPolicy", "app/KeelPolicy.sol", "KeelPolicy", [ledger.target, params.target]);
  const wqor = await deploy("WQOR", "app/tokens/WQOR.sol", "WQOR");
  const factory = await deploy("DepositBoxFactory", "app/DepositBoxFactory.sol", "DepositBoxFactory", [ledger.target, wqor.target]);
  const nonce = await provider.getTransactionCount(me, "pending");
  const predicted = getCreateAddress({ from: me, nonce: nonce + 1 });
  const desk = await deploy("ClaimDesk", "app/ClaimDesk.sol", "ClaimDesk", [ledger.target, predicted]);
  const Z = "0x0000000000000000000000000000000000000000";
  const accounts = await deploy("KeelAccounts", "app/KeelAccounts.sol", "KeelAccounts", [ledger.target, policy.target, renderC.target, Z, Z, desk.target, Z, params.target, kat.katPk, kat.katSig, kat.katMsg]);
  if (getAddress(accounts.target) !== getAddress(predicted)) throw new Error("KeelAccounts address prediction failed");

  await (await ledger.wire(accounts.target, policy.target, Z, Z, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, Z, Z)).wait();
  await (await fusd.mint(ledger.target, 1000n)).wait();
  await (await ledger.listMarket(fusd.target, "fUSD")).wait();

  const contracts = {
    ClaimDesk: getAddress(desk.target), DepositBoxFactory: getAddress(factory.target), KeelAccounts: getAddress(accounts.target), KeelLedger: getAddress(ledger.target),
    KeelParams: getAddress(params.target), KeelPolicy: getAddress(policy.target), KeelRender: getAddress(renderC.target), WQOR: getAddress(wqor.target),
  };
  const names = Object.keys(contracts).sort();
  const codes = await Promise.all(names.map((n) => provider.getCode(contracts[n])));
  const manifest = {
    network: "local",
    chainId: 31337,
    milestone: "M1",
    deployer: me,
    contracts,
    tokens: { fUSD: { address: getAddress(fusd.target), decimals: 6, assetId: 0 } },
    // The user's login lists KeelAccounts (ARCHITECTURE Amendment 2) and ClaimDesk: claiming a pay link or a claimable
    // is a call to ClaimDesk itself (commit/reveal/claim), so a browser can only claim if its login lists ClaimDesk.
    // ClaimDesk exposes no function that moves the caller's own Keel value (see apps/web/README "Login list").
    windowTargets: [contracts.KeelAccounts, contracts.ClaimDesk].map((a) => a.toLowerCase()),
    buildHash: keccak256(concat(codes)),
    deployedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    txHashes: Object.fromEntries(Object.entries(txHashes).sort()),
  };
  const notes = {
    note: "Local test chain (Hardhat 31337): the REAL Keel M1 contracts; only the precompiles, the test token and the login model are stand-ins.",
    KeelAccounts: "real KeelAccounts (P13)", KeelPolicy: "real KeelPolicy", KeelLedger: "real KeelLedger", KeelRender: "real KeelRender", KeelParams: "real KeelParams",
    ClaimDesk: "real ClaimDesk", DepositBoxFactory: "real DepositBoxFactory", WQOR: "real WQOR",
    KeelLens: "not deployed in this build: the app reads the component contracts directly (same numbers)",
    fUSD: "KeelTestToken: a test token with a public mint ('Get test fUSD')",
    precompiles: "MockPqcPrecompile: valid only for triples verified off chain with real ML-DSA-87 (stands in for QoreChain's precompiles)",
    session: "MODEL session provider (sdk/keel/session/model.js): a local simulation of QoreChain windows",
  };
  if (write) {
    mkdirSync(resolve(WEB, "config"), { recursive: true });
    writeFileSync(resolve(WEB, "config/local.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(resolve(WEB, "config/local.standins.json"), JSON.stringify(notes, null, 2) + "\n");
  }
  provider.destroy();
  return { manifest, notes, addresses: { ...contracts, fUSD: getAddress(fusd.target) } };
}

/**
 * The real M2 system (test/app/accounts/fixture_m2.js order, which the deploy script follows): the M1 order plus fETH / fBTC
 * test tokens, KeelPools(ledger, params) before ClaimDesk, KeelAccounts with pools set (it creates KeelAccountsExt,
 * its first CREATE), ledger.wire(..., pools, ...), pools.wire(accounts, 0) (no KeelCredit in M2);
 * the launch markets fUSD 0, fETH 1, fBTC 2, WQOR 3 are listed before any deposit (KeelLedger lists launch ids only
 * then), then the launch pools fETH/fUSD 0, fBTC/fUSD 1, WQOR/fUSD 2. The local market maker (a real Keel account,
 * strong-key adds) provides the first liquidity at the design depths, the 30-minute warm-up is skipped by time travel,
 * and a few rounds of its strong-key trades give the pools price history and fees.
 */
async function deployLocalM2({ rpc, write, makerRounds }) {
  const provider = new JsonRpcProvider(rpc, undefined, { staticNetwork: true, polling: true, pollingInterval: 100, cacheTimeout: -1 });
  const net = await provider.getNetwork();
  if (net.chainId !== 31337n) throw new Error(`refusing: chain ${net.chainId} is not the local Hardhat chain 31337`);
  const deployer = await provider.getSigner(0);
  // (signer 1 is unused: it held a role that was deleted, FORMAL_SAFETY C3)
  const me = getAddress(await deployer.getAddress());
  const mock = artifact("test/MockPqcPrecompile.sol", "MockPqcPrecompile");
  for (const a of [A01, A02]) await provider.send("hardhat_setCode", [a, mock.deployedBytecode]);
  const kat = await knownAnswer(deployer);

  const txHashes = {};
  const deploy = async (name, rel, cname, args = [], over = {}) => {
    const art = artifact(rel, cname);
    const c = await new ContractFactory(art.abi, art.bytecode, deployer).deploy(...args, over);
    await c.waitForDeployment();
    if (name) txHashes[name] = c.deploymentTransaction().hash;
    return c;
  };
  const TT = ["test/keel/common/KeelTestTokens.sol", "KeelTestToken"];
  const fusd = await deploy(null, ...TT, ["Keel test fUSD", "fUSD", 6]);
  const feth = await deploy(null, ...TT, ["Keel test fETH", "fETH", 18]);
  const fbtc = await deploy(null, ...TT, ["Keel test fBTC", "fBTC", 8]);
  const params = await deploy("KeelParams", "app/KeelParams.sol", "KeelParams", [6]);
  const ledger = await deploy("KeelLedger", "app/KeelLedger.sol", "KeelLedger");
  const renderC = await deploy("KeelRender", "app/KeelRender.sol", "KeelRender", [ledger.target]);
  const policy = await deploy("KeelPolicy", "app/KeelPolicy.sol", "KeelPolicy", [ledger.target, params.target]);
  const wqor = await deploy("WQOR", "app/tokens/WQOR.sol", "WQOR");
  const factory = await deploy("DepositBoxFactory", "app/DepositBoxFactory.sol", "DepositBoxFactory", [ledger.target, wqor.target]);
  const poolsC = await deploy("KeelPools", "app/KeelPools.sol", "KeelPools", [ledger.target, params.target]);
  const nonce = await provider.getTransactionCount(me, "pending");
  const predicted = getCreateAddress({ from: me, nonce: nonce + 1 });
  const desk = await deploy("ClaimDesk", "app/ClaimDesk.sol", "ClaimDesk", [ledger.target, predicted]);
  const Z = "0x0000000000000000000000000000000000000000";
  const accounts = await deploy("KeelAccounts", "app/KeelAccounts.sol", "KeelAccounts", [ledger.target, policy.target, renderC.target, poolsC.target, Z, desk.target, Z, params.target, kat.katPk, kat.katSig, kat.katMsg], { gasLimit: 30_000_000n });
  if (getAddress(accounts.target) !== getAddress(predicted)) throw new Error("KeelAccounts address prediction failed");
  const ext = getAddress(await new Contract(accounts.target, ["function EXT() view returns (address)"], provider).EXT());

  await (await ledger.wire(accounts.target, policy.target, poolsC.target, Z, desk.target, factory.target, params.target)).wait();
  await (await policy.wire(accounts.target, Z, Z)).wait();
  await (await poolsC.wire(accounts.target, Z)).wait();
  // launch markets: seed SEED_UNITS of each into the ledger, then list (before any deposit)
  for (const t of [fusd, feth, fbtc]) await (await t.mint(ledger.target, 1000n)).wait();
  await (await new Contract(wqor.target, ["function deposit() payable", "function transfer(address,uint256) returns (bool)"], deployer).deposit({ value: 1000n })).wait();
  await (await new Contract(wqor.target, ["function transfer(address,uint256) returns (bool)"], deployer).transfer(ledger.target, 1000n)).wait();
  for (const [t, sym] of [[fusd, "fUSD"], [feth, "fETH"], [fbtc, "fBTC"], [wqor, "WQOR"]]) await (await ledger.listMarket(t.target, sym)).wait();
  for (const a of [1, 2, 3]) await (await poolsC.listPool(a)).wait();

  const contracts = {
    ClaimDesk: getAddress(desk.target), DepositBoxFactory: getAddress(factory.target), KeelAccounts: getAddress(accounts.target), KeelAccountsExt: ext,
    KeelLedger: getAddress(ledger.target), KeelParams: getAddress(params.target), KeelPolicy: getAddress(policy.target), KeelPools: getAddress(poolsC.target),
    KeelRender: getAddress(renderC.target), WQOR: getAddress(wqor.target),
  };
  const names = Object.keys(contracts).sort();
  const codes = await Promise.all(names.map((n) => provider.getCode(contracts[n])));
  const manifest = {
    network: "local",
    chainId: 31337,
    milestone: "M2",
    deployer: me,
    contracts,
    // pools are found on chain: KeelPools.poolOf(assetId) (deployments/schema.json has no pool entries)
    tokens: {
      fUSD: { address: getAddress(fusd.target), decimals: 6, assetId: 0 },
      fETH: { address: getAddress(feth.target), decimals: 18, assetId: 1 },
      fBTC: { address: getAddress(fbtc.target), decimals: 8, assetId: 2 },
      WQOR: { address: getAddress(wqor.target), decimals: 18, assetId: 3 },
    },
    windowTargets: [contracts.KeelAccounts, contracts.ClaimDesk].map((a) => a.toLowerCase()),
    buildHash: keccak256(concat(codes)),
    deployedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    txHashes: Object.fromEntries(Object.entries(txHashes).sort()),
  };
  // first liquidity (strong-key adds by the local market maker), warm-up, a little trading
  const { createMaker } = await import("./market-maker.mjs");
  const maker = await createMaker({ rpc, manifest }).setup();
  const seeded = await maker.seedPools();
  await maker.warmUp();
  if (makerRounds > 0) await maker.makeMarket({ rounds: makerRounds, step: 900 });
  const notes = {
    note: "Local test chain (Hardhat 31337): the REAL Keel M2 contracts (pools); only the precompiles, the test tokens, the login model and the market maker are stand-ins.",
    KeelAccounts: "real KeelAccounts (P13, with KeelAccountsExt behind its fallback)", KeelPools: "real KeelPools (P20)", KeelPolicy: "real KeelPolicy", KeelLedger: "real KeelLedger",
    KeelRender: "real KeelRender (R1 + R2)", KeelParams: "real KeelParams", ClaimDesk: "real ClaimDesk", DepositBoxFactory: "real DepositBoxFactory", WQOR: "real WQOR",
    KeelLens: "not deployed in this build: the app reads the component contracts directly (same numbers)",
    tokens: "fUSD, fETH, fBTC: KeelTestToken (public mint); WQOR: the real wrapper of the local chain's native coin",
    pools: seeded.map((s) => `${s.sym}/fUSD pool ${s.pool}`).join(", ") + ": first liquidity by the local market maker (a real Keel account, strong-key adds)",
    marketMaker: `${maker.address}: strong-key swaps for price history and fees (scripts/market-maker.mjs)`,
    precompiles: "MockPqcPrecompile: valid only for triples verified off chain with real ML-DSA-87 (stands in for QoreChain's precompiles)",
    session: "MODEL session provider (sdk/keel/session/model.js): a local simulation of QoreChain windows",
  };
  if (write) {
    mkdirSync(resolve(WEB, "config"), { recursive: true });
    writeFileSync(resolve(WEB, "config/local.json"), JSON.stringify(manifest, null, 2) + "\n");
    writeFileSync(resolve(WEB, "config/local.standins.json"), JSON.stringify(notes, null, 2) + "\n");
  }
  provider.destroy();
  return { manifest, notes, addresses: { ...contracts, fUSD: manifest.tokens.fUSD.address, fETH: manifest.tokens.fETH.address, fBTC: manifest.tokens.fBTC.address }, maker: maker.address };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const withNode = process.argv.includes("--node");
  const milestone = process.argv.includes("--m1") ? "M1" : "M2";
  const port = Number(process.env.KEEL_LOCAL_PORT ?? 8545);
  let child = null;
  if (withNode) ({ child } = await startNode({ port }));
  const { manifest } = await deployLocal({ rpc: `http://127.0.0.1:${port}`, milestone });
  console.log(`\nKeel ${milestone} deployed on the local test chain (31337). KeelAccounts ${manifest.contracts.KeelAccounts}`);
  if (milestone === "M2") console.log("Pools fETH/fUSD, fBTC/fUSD, WQOR/fUSD seeded and warm. More trading: node scripts/market-maker.mjs --rounds 12");
  console.log("config/local.json written (deployments/schema.json format). Now: npm run dev  ->  http://localhost:5173");
  if (child) {
    console.log("Hardhat node running on 127.0.0.1:" + port + " (Ctrl+C to stop)");
    const stop = () => { child.kill(); process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
}
