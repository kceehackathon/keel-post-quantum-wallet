"use strict";
// Resumable deployment of the WHOLE Keel system (milestone M4): scripts/deploy/lib/core.js is the M1 version.
//
// ORDER (mirrors test/app/accounts/fixture_m3.js for the M3 modules; the fixtures are the source of truth for constructor
// arguments and wiring):
//   tokens:    fUSD (test token unless KEEL_FUSD), fETH (18 decimals) and fBTC (8) test tokens unless KEEL_FETH / KEEL_FBTC
//   modules:   KeelParams(fusdDecimals) -> KeelLedger -> KeelRender(ledger) -> KeelPolicy(ledger, params) -> WQOR
//              -> DepositBoxFactory(ledger, wqor) -> KeelPools(ledger, params) -> KeelCredit(ledger, pools, params, policy)
//              -> ClaimDesk(ledger, predicted) at nonce n, KeelAccounts(ledger, policy, render, pools, credit, desk, 0,
//                 params, KAT) at nonce n + 1 (its constructor creates KeelAccountsExt) -> KeelLens(accounts)
//   wiring:    ledger.wire(accounts, policy, pools, credit, desk, factory, params), policy.wire(accounts, 0, credit),
//              pools.wire(accounts, credit), credit.wire(accounts)
//   markets:   fUSD / fETH / fBTC: mint (test tokens), transfer SEED_UNITS to the ledger (fee-on-transfer check), listMarket;
//              pools.listPool(fETH), pools.listPool(fBTC); fUSD reserve seed (D63) and sweepToReserve(0)
//   [--seed-liquidity]  stage with a deployer-owned Keel account: fund, open, strong-key (Approver-signed) addLiquidity
//              into each pool, CREDIT.pokeCeiling right after each first mint; then the 30-minute warm-up. It needs no
//              special power: the deployer acts as an ordinary account, so it also works after the seal.
//   seal:      KeelLedger.seal(), ALWAYS the last transaction of a run (idempotent on resume), then an on-chain check that
//              it holds: isSealed() is true and every former deployer entry point (listMarket, listPool, each wire, seal)
//              reverts for the deployer. After the seal no address has special powers; parameters cannot be changed
//              (KeelParams is constants); a mistake in them cannot be corrected either (FORMAL_SAFETY C6, C10).
//
// There is no admin and no reporter: AdminQuorum, PriceBrake and the KeelParams setters were deleted, so the run needs no
// governance inputs.
//
// Journalling, resume, gas rules: see ./gas.js. Every tx is journalled when sent and again when mined; a rerun continues
// at the first step not done and never redeploys a finished one.
const { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } = require("node:fs");
const { dirname } = require("node:path");
const { ethers } = require("ethers");
const { DeployError, decodeRevert, revertData, constantReturnCode, CHAINS, MAINNET, SEED_UNITS, RESERVE_SEED_FUSD, DEAD } = require("./core");
const { gasLimitFor, creationBound, ESTIMATE_CAP, TX_CAP, CODE_LIMIT, PQC_NUM } = require("./gas");
const { makeActor, mergedAccountsAbi } = require("./actor");

const MILESTONE = "M4";
const TWAP_WINDOW = 1800; // KeelConstants.TWAP_WINDOW: a pool younger than this refuses swaps (PriceProtection)
const DRY_SENDER = "0x00000000000000000000000000000000000d27a1";
const Z = ethers.ZeroAddress;
const ASSETS = [
  { sym: "fUSD", id: 0, name: "fUSD" },
  { sym: "fETH", id: 1, name: "fETH", decimals: 18, tokenName: "Keel TEST fETH (testnet, no value)", tokenSymbol: "tfETH", env: "KEEL_FETH" },
  { sym: "fBTC", id: 2, name: "fBTC", decimals: 8, tokenName: "Keel TEST fBTC (testnet, no value)", tokenSymbol: "tfBTC", env: "KEEL_FBTC" },
];
/** Default first-liquidity depth in whole units (design depth, test/app/accounts/fixture_m3.js: 30 fETH / 90,000 fUSD). */
const DEFAULT_SEED = { fETH: { x: "30", u: "90000" }, fBTC: { x: "1", u: "90000" } };
/** Keeper hint printed after seeding. */
const lower = (a) => a.toLowerCase();
const json = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
const writeAtomic = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + ".tmp", text); renameSync(p + ".tmp", p); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function gitCommit() {
  try {
    const { execSync } = require("node:child_process");
    const head = execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execSync("git status --porcelain --untracked-files=no", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().length > 0;
    return { commit: head, dirty };
  } catch (_) { return { commit: "unknown", dirty: null }; }
}

/**
 * @typedef {object} FullOptions
 * @property {"local"|"diana"} network
 * @property {object} provider ethers v6 provider
 * @property {object} signer ethers v6 signer (the deployer)
 * @property {(name: string) => ({abi: any[], bytecode: string, deployedBytecode?: string} | null)} artifact Hardhat artifact by name
 * @property {{fUSD: object, asset: object}} tokenArtifacts KeelTestFUSD and KeelTestAsset (scripts/deploy/lib/compile.js)
 * @property {string} [fusdAddress] @property {string} [fethAddress] @property {string} [fbtcAddress] existing tokens instead of test tokens
 * @property {string} manifestPath @property {string} journalPath @property {string} manifestNetwork
 * @property {object} kat known-answer vector (kat.js)
 * @property {boolean} [dryRun] @property {boolean} [seedLiquidity]
 * @property {{key: {publicKey: Uint8Array, secretKey: Uint8Array}, registerSig?: Function}} [actor] the deployer's strong key (seed stage)
 * @property {Record<string, {x: string, u: string}>} [seedPools] whole units per pool, default DEFAULT_SEED
 * @property {bigint|number} [reserveSeedFusd]
 * @property {number} [estimateCap] the RPC's eth_estimateGas cap (Diana 5,000,000): steps whose computed bound is near it are not estimated
 * @property {Record<string, bigint>} [fallbackGas] dry run: measured gas per step id
 * @property {Function} [prepare] [fees] [beforeTx] [log] [failAt] [explorer] [pollMs] [fresh] [dryAccountsCheck]
 */

/** Run (or resume, or dry-run) the full deployment. @param {FullOptions} o */
async function deployFull(o) {
  const log = o.log ?? ((s) => console.log(s));
  const provider = o.provider;
  const from = await o.signer.getAddress();
  const expected = CHAINS[o.network];
  if (!expected) throw new DeployError("BadNetwork", `unknown network ${o.network}`);
  const chainId = (await provider.getNetwork()).chainId;
  if (chainId === MAINNET) throw new DeployError("WrongChain", `chain ${chainId} is QoreChain MAINNET; this script deploys to the testnet (9800) or local (31337) only`);
  if (chainId !== expected) throw new DeployError("WrongChain", `provider is on chain ${chainId}, network ${o.network} needs ${expected}`);
  const cap = o.estimateCap === undefined ? (o.network === "diana" ? Number(ESTIMATE_CAP) : 0) : o.estimateCap;

  // ---------------------------------------------------------------- journal
  let J;
  if (existsSync(o.journalPath) && !o.fresh) {
    J = JSON.parse(readFileSync(o.journalPath, "utf8"));
    if (BigInt(J.chainId) !== chainId) throw new DeployError("WrongChain", `journal ${o.journalPath} is for chain ${J.chainId}, provider is on ${chainId}`);
    if (lower(J.deployer) !== lower(from)) throw new DeployError("WrongDeployer", `journal deployer ${J.deployer} differs from signer ${from}`);
    if (J.milestone !== MILESTONE) throw new DeployError("WrongJournal", `${o.journalPath} is a ${J.milestone} journal; this script writes ${MILESTONE} (use another --name)`);
  } else {
    J = { network: o.manifestNetwork, chainId: Number(chainId), milestone: MILESTONE, deployer: from, startedAt: new Date().toISOString(), ...gitCommit(), steps: {}, notes: [], stages: { core: false, seedLiquidity: false, sealed: false } };
  }
  J.stages = J.stages ?? { core: false, seedLiquidity: false, sealed: false };
  if (o.prepare) await o.prepare();
  const save = () => { if (o.dryRun) return; mkdirSync(dirname(o.journalPath), { recursive: true }); writeFileSync(o.journalPath, json(J)); };
  const S = J.steps;
  if (o.dryRun && Object.keys(S).length) throw new DeployError("DryRunOnPartial", `${o.journalPath} exists: a dry run estimates a fresh deployment only`);

  // ---------------------------------------------------------------- inputs (checked before the first tx)
  if (!o.dryRun) {
    if (o.seedLiquidity && !o.actor) throw new DeployError("MissingInput", "--seed-liquidity needs the deployer's ML-DSA-87 key (the key registered for the deployer address)");
  }

  // ---------------------------------------------------------------- artifacts
  const need = (name) => { const a = o.artifact(name); if (!a || !a.bytecode || a.bytecode === "0x") throw new DeployError("NoArtifact", `artifact ${name} missing (run npx hardhat compile)`); return a; };
  const A = {};
  for (const n of ["KeelParams", "KeelLedger", "KeelRender", "KeelPolicy", "WQOR", "DepositBoxFactory", "KeelPools", "KeelCredit", "ClaimDesk", "KeelAccounts", "KeelAccountsExt"]) A[n] = need(n);
  const lensArt = o.artifact("KeelLens");
  A.TokenFUSD = o.tokenArtifacts.fUSD;
  A.TokenAsset = o.tokenArtifacts.asset;
  for (const [n, a] of Object.entries(A)) {
    const rt = ((a.deployedBytecode ?? "0x").length - 2) / 2;
    if (rt > CODE_LIMIT) throw new DeployError("CodeTooLarge", `${n} runtime code is ${rt} bytes, over the ${CODE_LIMIT} limit`);
  }
  const allAbis = Object.values(A).map((a) => a.abi).concat(lensArt ? [lensArt.abi] : []);
  const accountsAbi = mergedAccountsAbi((n) => (n === "KeelAccounts" ? A.KeelAccounts : o.artifact(n)));
  const artOf = (n) => (n === "fUSD" ? A.TokenFUSD : n === "fETH" || n === "fBTC" ? A.TokenAsset : A[n] ?? lensArt);

  // ---------------------------------------------------------------- dry-run state
  const dry = { nonce: o.dryRun ? await provider.getTransactionCount(from, "pending") : 0, lines: [], predicted: {} };
  const feeFields = async () => (o.fees ? await o.fees() : null);

  async function estimate(req) {
    try { return { ok: true, gas: await provider.estimateGas({ ...req, from }) }; } catch (e) {
      const data = revertData(e);
      const rpcMsg = e?.info?.error?.message ?? e?.error?.message ?? null;
      return { ok: false, data, rpcMsg, reason: decodeRevert(data, allAbis) ?? rpcMsg ?? e?.shortMessage ?? String(e?.message ?? e).slice(0, 300) };
    }
  }

  /**
   * Send one tx for step `id` and journal it. In a dry run: estimate (or fallback / computed bound) and record the line.
   * opts: createName, nonce, bound (computed gas upper bound of a creation), pqc (estimate comes from a QorePQC path),
   *       stage (label for the dry-run list), noReq (dry run only: nothing to estimate yet)
   */
  async function send(id, label, req, opts = {}) {
    const { createName = null, nonce = null, bound = null, pqc = false, stage = "core" } = opts;
    const nearCap = bound !== null && cap > 0 && bound > (BigInt(cap) * 9n) / 10n;
    if (o.dryRun) {
      let e = { ok: false, reason: "not estimated" };
      if (req && !nearCap) {
        // a call to a contract that does not exist yet "estimates" as a plain transfer: not an estimate
        e = req.to && (await provider.getCode(req.to)) === "0x" ? { ok: false, reason: "target not deployed yet" } : await estimate(req);
      }
      const fb = o.fallbackGas?.[id];
      let gas = null, source = "NOT ESTIMATED";
      if (e.ok) { gas = e.gas; source = "estimateGas"; }
      else if (fb) { gas = fb; source = "fallback (local measurement)"; }
      else if (bound !== null) { gas = bound; source = nearCap ? `computed bound (above the ${cap} estimate cap)` : "computed bound (code size)"; }
      const limit = gas ? (nearCap ? gasLimitFor(bound) : gasLimitFor(gas, pqc ? PQC_NUM : undefined)) : null;
      const line = { id, stage, label, source, gas, gasLimit: limit, why: e.ok ? undefined : e.reason };
      dry.lines.push(line);
      log(`  [dry] ${id.padEnd(30)} ${String(line.gas ?? "-").padStart(10)} gas (${line.source})`);
      const rec = { status: "dry", gas, nonce: dry.nonce };
      if (createName) { rec.address = ethers.getCreateAddress({ from, nonce: dry.nonce }); dry.predicted[createName] = rec.address; }
      if (req) dry.nonce++;
      return rec;
    }
    if (o.failAt === id) throw new DeployError("InjectedFailure", `test hook: failing before ${id}`);
    let e, gasNote;
    if (nearCap) {
      // the RPC cannot estimate this step: a limit computed from the code it creates, not a magic constant
      const explicit = gasLimitFor(bound);
      if (explicit > TX_CAP) throw new DeployError("GasTooHigh", `${id}: computed gas limit ${explicit} exceeds the per-tx cap ${TX_CAP}`);
      gasNote = `not estimated (computed bound ${bound} is near the ${cap} estimate cap); explicit gasLimit ${explicit} = bound x 1.10`;
      log(`  ${id.padEnd(30)} ${gasNote}`);
      e = { ok: true, gas: null, explicit };
    } else {
      e = await estimate(req);
      if (!e.ok && bound !== null && /out of gas/i.test(String(e.rpcMsg ?? e.reason))) {
        const explicit = gasLimitFor(bound);
        gasNote = `eth_estimateGas refused (${e.rpcMsg ?? e.reason}); explicit gasLimit ${explicit} = computed bound x 1.10`;
        log(`  ${id.padEnd(30)} ${gasNote}`);
        e = { ok: true, gas: null, explicit };
      }
    }
    if (!e.ok) {
      S[id] = { ...(S[id] ?? {}), status: "failed", label, at: new Date().toISOString(), error: e.reason, revertData: e.data };
      save();
      throw new DeployError("EstimateReverted", `${label}: ${e.reason}`, { step: id, revertData: e.data });
    }
    const gasLimit = e.explicit ?? gasLimitFor(e.gas, pqc ? PQC_NUM : undefined);
    const fees = await feeFields();
    if (o.beforeTx) await o.beforeTx({ label, txs: 1, valueWei: gasLimit * (fees?.maxFeePerGas ?? 0n) + BigInt(req.value ?? 0) });
    const n = nonce ?? (await provider.getTransactionCount(from, "pending")); // re-read every time (window txs move it)
    const tx = await o.signer.sendTransaction({ ...req, gasLimit, nonce: n, ...(fees ?? {}) });
    S[id] = { status: "sent", label, stage, tx: tx.hash, nonce: n, estimate: e.gas, gasLimit, ...(bound !== null ? { bound } : {}), ...(gasNote ? { gasNote } : {}), at: new Date().toISOString() };
    save();
    log(`  ${id.padEnd(30)} sent ${tx.hash} (nonce ${n}, gasLimit ${gasLimit})`);
    return finish(id, tx.hash, createName);
  }

  async function finish(id, hash, createName) {
    let rc = null;
    for (let t0 = Date.now(); !rc && Date.now() - t0 < 300_000;) {
      rc = await provider.getTransactionReceipt(hash);
      if (!rc) await sleep(o.pollMs ?? (o.network === "local" ? 20 : 1500));
    }
    if (!rc) throw new DeployError("NoReceipt", `${id}: ${hash} not mined after 300 s; rerun to resume`, { step: id });
    const rec = S[id];
    Object.assign(rec, { block: rc.blockNumber, gasUsed: rc.gasUsed, effectiveGasPrice: rc.gasPrice ?? 0n, feeWei: rc.gasUsed * (rc.gasPrice ?? 0n) });
    if (o.explorer) rec.explorer = `${o.explorer}/tx/${hash}`;
    if (rc.status !== 1) {
      let reason = null;
      try {
        const t = await provider.getTransaction(hash);
        await provider.call({ from: t.from, to: t.to, data: t.data, value: t.value, gasLimit: t.gasLimit, blockTag: rc.blockNumber - 1 });
      } catch (e) { reason = decodeRevert(revertData(e), allAbis) ?? revertData(e); }
      rec.status = "failed"; rec.error = `reverted on chain${reason ? ": " + reason : ""}`;
      save();
      throw new DeployError("Reverted", `${id}: tx ${hash} reverted${reason ? " " + reason : ""}`, { step: id, tx: hash });
    }
    rec.status = "done";
    if (createName) {
      rec.address = ethers.getAddress(rc.contractAddress);
      rec.runtimeBytes = ((await provider.getCode(rec.address)).length - 2) / 2;
      if (rec.runtimeBytes === 0) throw new DeployError("NoCode", `${id}: no code at ${rec.address}`);
    }
    save();
    log(`  ${id.padEnd(30)} done  block ${rc.blockNumber}, gasUsed ${rc.gasUsed}${createName ? ", at " + rec.address : ""}`);
    return rec;
  }

  /** Resume bookkeeping for one step: true when it is already done (and still valid on chain). */
  async function isDone(id, createName) {
    const r = S[id];
    if (!r) return false;
    if (r.status === "sent") {
      log(`  ${id.padEnd(30)} resuming: waiting for ${r.tx}`);
      const rc = await provider.getTransactionReceipt(r.tx);
      if (!rc) {
        const pending = await provider.getTransaction(r.tx);
        if (!pending) { r.status = "dropped"; save(); return false; }
      }
      try { await finish(id, r.tx, createName); return true; } catch (e) { if (e.code === "Reverted") return false; throw e; }
    }
    if (r.status !== "done") return false;
    if (createName && (await provider.getCode(r.address)) === "0x") throw new DeployError("StaleJournal", `${o.journalPath}: ${createName} at ${r.address} has no code on this chain; delete the journal to start over`);
    return true;
  }

  const boundOf = (art, data, extra) => creationBound(art, data, extra);

  async function deployStep(name, args, artName = name, extra = {}) {
    const id = `deploy.${name}`;
    if (!o.dryRun && (await isDone(id, name))) { log(`  ${id.padEnd(30)} already done at ${S[id].address}`); return S[id].address; }
    const art = artOf(artName);
    const f = new ethers.ContractFactory(art.abi, art.bytecode, o.signer);
    const req = await f.getDeployTransaction(...args);
    const rec = await send(id, `deploy ${name}`, { data: req.data }, { createName: name, bound: boundOf(art, req.data, extra), ...(extra.stage ? { stage: extra.stage } : {}) });
    return rec.address;
  }

  async function callStep(id, label, target, abi, fn, args, alreadyDone, opts = {}) {
    if (!o.dryRun) {
      if (await isDone(id, null)) { log(`  ${id.padEnd(30)} already done`); return S[id]; }
      if (alreadyDone && (await alreadyDone())) { S[id] = { status: "done", label, stage: opts.stage ?? "core", note: "found done on chain (no tx recorded)" }; save(); log(`  ${id.padEnd(30)} found done on chain`); return S[id]; }
    }
    return send(id, label, { to: target, data: new ethers.Interface(abi).encodeFunctionData(fn, args) }, opts);
  }

  const totals = () => {
    const recs = Object.entries(S).filter(([, r]) => r.gasUsed !== undefined);
    return { txs: recs.length, gasUsed: recs.reduce((s, [, r]) => s + BigInt(r.gasUsed), 0n), feeWei: recs.reduce((s, [, r]) => s + BigInt(r.feeWei ?? 0), 0n), maxSingleTxGas: recs.reduce((m, [, r]) => (BigInt(r.gasUsed) > m ? BigInt(r.gasUsed) : m), 0n) };
  };

  log(`Keel ${MILESTONE} deployment: network ${o.network} (chain ${chainId}), deployer ${from}${o.dryRun ? " [DRY RUN: nothing is sent]" : ""}`);
  const balanceBefore = await provider.getBalance(from);
  if (!o.dryRun && J.balanceAtStart === undefined) { J.balanceAtStart = balanceBefore; save(); }

  // ================================================================ CORE
  const existing = { fUSD: o.fusdAddress, fETH: o.fethAddress, fBTC: o.fbtcAddress };
  const tokenAddr = {};
  const tokenDec = {};
  const tokenIsOurs = {};
  for (const a of ASSETS) {
    if (existing[a.sym]) {
      tokenAddr[a.sym] = ethers.getAddress(existing[a.sym]);
      if ((await provider.getCode(tokenAddr[a.sym])) === "0x") throw new DeployError("BadToken", `no code at ${a.sym} ${tokenAddr[a.sym]}`);
      S[`deploy.${a.sym}`] = S[`deploy.${a.sym}`] ?? { status: "done", address: tokenAddr[a.sym], note: "existing token, not deployed by this script" };
      tokenIsOurs[a.sym] = false;
    } else {
      const args = a.sym === "fUSD" ? [] : [a.tokenName, a.tokenSymbol, a.decimals];
      tokenAddr[a.sym] = await deployStep(a.sym, args, a.sym);
      tokenIsOurs[a.sym] = true;
    }
    tokenDec[a.sym] = o.dryRun && !S[`deploy.${a.sym}`]?.address && !existing[a.sym] ? (a.decimals ?? 6) : Number(await new ethers.Contract(tokenAddr[a.sym], ["function decimals() view returns (uint8)"], provider).decimals());
    if (a.decimals !== undefined && tokenDec[a.sym] !== a.decimals) J.notes.push(`${a.sym} has ${tokenDec[a.sym]} decimals (the design expects ${a.decimals})`);
  }
  const fusdDecimals = tokenDec.fUSD;
  const UNIT = 10n ** BigInt(fusdDecimals);

  const params = await deployStep("KeelParams", [fusdDecimals]);
  const ledger = await deployStep("KeelLedger", []);
  const render = await deployStep("KeelRender", [ledger]);
  if (o.dryRun && !S["deploy.KeelPolicy"]) await dryCreateCheck("KeelPolicy", A.KeelPolicy, [ledger, params], { [params]: { code: constantReturnCode(ethers.toBeHex(UNIT)) } });
  const policy = await deployStep("KeelPolicy", [ledger, params]);
  const wqor = await deployStep("WQOR", []);
  const factory = await deployStep("DepositBoxFactory", [ledger, wqor]);
  const pools = await deployStep("KeelPools", [ledger, params]);
  if (o.dryRun && !S["deploy.KeelCredit"]) await dryCreateCheck("KeelCredit", A.KeelCredit, [ledger, pools, params, policy], { [params]: { code: constantReturnCode(ethers.toBeHex(UNIT)) } });
  const credit = await deployStep("KeelCredit", [ledger, pools, params, policy]);
  const accounts = await pairStep();
  const desk = S["deploy.ClaimDesk"]?.address ?? dry.predicted.ClaimDesk;

  let lens = null;
  if (lensArt && lensArt.bytecode && lensArt.bytecode !== "0x") {
    const ctor = lensArt.abi.find((x) => x.type === "constructor");
    if ((ctor?.inputs ?? []).length === 1 && ctor.inputs[0].type === "address" && /accounts/i.test(ctor.inputs[0].name)) lens = await deployStep("KeelLens", [accounts], "KeelLens");
    else { J.notes.push("KeelLens not deployed: its constructor is not (address accounts)"); log("  KeelLens skipped: constructor is not (address accounts)"); }
  }

  const E = (name, addr) => new ethers.Contract(addr, A[name].abi, o.signer);
  const rd = o.dryRun ? {} : { L: E("KeelLedger", ledger), P: E("KeelPolicy", policy), PR: E("KeelParams", params), PO: E("KeelPools", pools), C: E("KeelCredit", credit) };
  const { L, P, PR, PO, C } = rd;

  // wiring, once each
  await callStep("wire.ledger", "KeelLedger.wire", ledger, A.KeelLedger.abi, "wire", [accounts, policy, pools, credit, desk, factory, params], async () => L.wired());
  await callStep("wire.policy", "KeelPolicy.wire", policy, A.KeelPolicy.abi, "wire", [accounts, Z, credit], async () => (await P.accounts()) !== Z);
  await callStep("wire.pools", "KeelPools.wire", pools, A.KeelPools.abi, "wire", [accounts, credit], async () => (await PO.accounts()) !== Z);
  await callStep("wire.credit", "KeelCredit.wire", credit, A.KeelCredit.abi, "wire", [accounts], async () => (await C.accounts()) !== Z);

  // markets: fUSD, fETH, fBTC (asset ids 0, 1, 2) and the reserve seed
  const reserveSeed = o.reserveSeedFusd === undefined || o.reserveSeedFusd === null ? RESERVE_SEED_FUSD : BigInt(o.reserveSeedFusd);
  if (reserveSeed < 0n) throw new DeployError("BadOption", "reserve seed must be >= 0");
  const reserveAmount = reserveSeed * UNIT;
  const erc = (sym) => new ethers.Contract(tokenAddr[sym], ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function mint(address,uint256)"], o.signer);
  const marketCount = async () => Number(await L.marketCount());
  const reserveOf = async () => (await L.market(0)).reserve;
  for (const a of ASSETS) {
    const need = SEED_UNITS + (a.sym === "fUSD" ? reserveAmount : 0n);
    const artTok = a.sym === "fUSD" ? A.TokenFUSD : A.TokenAsset;
    const tok = o.dryRun ? null : erc(a.sym);
    const listed = async () => (await marketCount()) > a.id;
    if (tokenIsOurs[a.sym]) {
      await callStep(`mint.${a.sym}`, `${a.sym}.mint(deployer, ${need})`, tokenAddr[a.sym], artTok.abi, "mint", [from, need], async () => (S[`seed.${a.sym}`]?.status === "done") || (await listed()) || (await tok.balanceOf(from)) >= need);
    } else if (!o.dryRun && !(await listed()) && (await tok.balanceOf(from)) < need) {
      throw new DeployError("NotFunded", `deployer holds less than ${need} base units of ${a.sym} ${tokenAddr[a.sym]}`);
    }
    await transferChecked(`seed.${a.sym}`, a.sym, tokenAddr[a.sym], SEED_UNITS, async () => (await listed()) || (await tok.balanceOf(ledger)) >= SEED_UNITS);
    await callStep(`list.${a.sym}`, `KeelLedger.listMarket(${a.sym}, "${a.sym}")`, ledger, A.KeelLedger.abi, "listMarket", [tokenAddr[a.sym], a.sym], listed);
  }
  for (const a of ASSETS.slice(1)) {
    await callStep(`list.pool.${a.sym}`, `KeelPools.listPool(${a.sym})`, pools, A.KeelPools.abi, "listPool", [a.id], async () => Number(await PO.poolCount()) > a.id - 1);
  }
  if (reserveAmount > 0n) {
    await transferChecked("fusd.reserve", "fUSD", tokenAddr.fUSD, reserveAmount, async () => {
      if ((await reserveOf()) >= reserveAmount) return true;
      return (await erc("fUSD").balanceOf(ledger)) - (await L.market(0)).cash >= reserveAmount;
    });
    await callStep("reserve.sweep", "KeelLedger.sweepToReserve(0)", ledger, A.KeelLedger.abi, "sweepToReserve", [0], async () => (await reserveOf()) >= reserveAmount);
  } else if (!o.dryRun) {
    J.notes.push("reserve seed 0: no reserve transfer and no sweep (KEEL_RESERVE_SEED=0)");
  }

  // ---------------------------------------------------------------- stage plan lines for a dry run (the seal is the last line)
  const seedPlan = seedPools();
  if (o.dryRun) {
    await seedStage();
    await sealStage();
    return finishDry();
  }

  // ---------------------------------------------------------------- read back, manifest (core complete)
  const ctx = { L, P, PR, PO, C, accounts, policy, params, ledger, render, desk, factory, pools, credit, tokenAddr, tokenDec, fusdDecimals, reserveAmount, UNIT };
  if (!J.stages.core) {
    const checks = await readBack(ctx, o, provider, accountsAbi, A);
    J.checks = checks;
    const bad = Object.entries(checks).filter(([, v]) => v !== true);
    if (bad.length) { save(); throw new DeployError("CheckFailed", `read-back checks failed: ${bad.map(([k, v]) => `${k}=${v}`).join(", ")}`); }
    J.stages.core = true;
    J.coreCompletedAt = new Date().toISOString();
    save();
  }
  const contracts = { KeelAccounts: accounts, KeelLedger: ledger, KeelRender: render, KeelPolicy: policy, KeelParams: params, ClaimDesk: desk, DepositBoxFactory: factory, WQOR: wqor, KeelPools: pools, KeelCredit: credit };
  if (lens) contracts.KeelLens = lens;
  const writeManifest = async () => {
    const manifest = await buildManifest(contracts);
    writeAtomic(o.manifestPath, json(manifest));
    J.manifest = o.manifestPath.replace(/\\/g, "/").replace(/^.*\/deployments\//, "deployments/");
    J.buildHash = manifest.buildHash;
    save();
    return manifest;
  };
  let manifest = await writeManifest();
  log(`manifest written: ${o.manifestPath}`);

  // ================================================================ STAGES (the seal is always last)
  await seedStage();
  await sealStage();
  manifest = await writeManifest();

  J.complete = J.stages.core && J.stages.sealed; // seeding is an optional further stage
  J.totals = totals();
  J.balanceAtEnd = await provider.getBalance(from);
  save();
  await printTodo();
  return { manifest, journal: J };

  // ================================================================ helpers needing the closure
  function seedPools() {
    const out = {};
    for (const a of ASSETS.slice(1)) {
      const s = o.seedPools?.[a.sym] ?? DEFAULT_SEED[a.sym];
      if (!s || s.x === "0" || s.u === "0") continue;
      out[a.sym] = { id: a.id, pool: a.id - 1, x: ethers.parseUnits(String(s.x), tokenDec[a.sym]), u: ethers.parseUnits(String(s.u), fusdDecimals) };
    }
    return out;
  }

  async function transferChecked(id, sym, token, amount, alreadyDone) {
    const e = erc(sym);
    if (o.dryRun) return send(id, `${sym}.transfer(ledger, ${amount})`, { to: token, data: e.interface.encodeFunctionData("transfer", [ledger, amount]) });
    if (await isDone(id, null)) { log(`  ${id.padEnd(30)} already done`); return; }
    if (S[id]?.status === "feeOnTransfer") throw new DeployError("FeeOnTransfer", S[id].error);
    if (alreadyDone && (await alreadyDone())) { S[id] = { status: "done", note: "found done on chain (no tx recorded)" }; save(); return; }
    const ledgerBefore = await e.balanceOf(ledger);
    const meBefore = await e.balanceOf(from);
    const rec = await send(id, `${sym}.transfer(ledger, ${amount}) with fee-on-transfer check`, { to: token, data: e.interface.encodeFunctionData("transfer", [ledger, amount]) });
    const balAt = async (who) => { try { return await e.balanceOf(who, { blockTag: rec.block }); } catch (_) { return e.balanceOf(who); } };
    const got = (await balAt(ledger)) - ledgerBefore;
    const paid = meBefore - (await balAt(from));
    rec.feeOnTransferCheck = { sent: amount, ledgerReceived: got, senderDebited: paid };
    if (got !== amount || paid !== amount) {
      rec.status = "feeOnTransfer";
      rec.error = `token ${token} (${sym}) is fee-on-transfer or non-standard: sent ${amount}, ledger received ${got}, sender debited ${paid}. Not listed.`;
      save();
      throw new DeployError("FeeOnTransfer", rec.error, { step: id });
    }
    save();
  }

  async function pairStep() {
    const idD = "deploy.ClaimDesk", idA = "deploy.KeelAccounts";
    const accArgs = (deskAddr) => [ledger, policy, render, pools, credit, deskAddr, Z, params, o.kat.katPk, o.kat.katSig, o.kat.katMsg];
    const deskF = new ethers.ContractFactory(A.ClaimDesk.abi, A.ClaimDesk.bytecode, o.signer);
    const accF = new ethers.ContractFactory(A.KeelAccounts.abi, A.KeelAccounts.bytecode, o.signer);
    // KeelAccounts' constructor creates KeelAccountsExt (pools != 0), reads the KAT through pqcVerify and checks the desk.
    const accExtra = { inner: [A.KeelAccountsExt], execAllowance: 450_000n };

    if (o.dryRun) {
      const predictedAcc = ethers.getCreateAddress({ from, nonce: dry.nonce + 1 });
      const dd = (await deskF.getDeployTransaction(ledger, predictedAcc)).data;
      await send(idD, "deploy ClaimDesk", { data: dd }, { createName: "ClaimDesk", bound: boundOf(A.ClaimDesk, dd) });
      if (o.dryAccountsCheck) dry.lines.push(await o.dryAccountsCheck());
      const da = (await accF.getDeployTransaction(...accArgs(dry.predicted.ClaimDesk))).data;
      await send(idA, "deploy KeelAccounts", { data: da }, { createName: "KeelAccounts", bound: boundOf(A.KeelAccounts, da, accExtra) });
      return dry.predicted.KeelAccounts;
    }

    if (await isDone(idA, "KeelAccounts")) { log(`  ${idA.padEnd(30)} already done at ${S[idA].address}`); return S[idA].address; }
    let deskAddr = null;
    if (await isDone(idD, "ClaimDesk")) {
      const named = await new ethers.Contract(S[idD].address, A.ClaimDesk.abi, provider).accounts();
      const next = ethers.getCreateAddress({ from, nonce: await provider.getTransactionCount(from, "pending") });
      if (lower(named) === lower(next) && (await provider.getCode(named)) === "0x") deskAddr = S[idD].address;
      else {
        J.notes.push(`ClaimDesk ${S[idD].address} abandoned: it names ${named} but KeelAccounts would now be created at ${next} (the nonce moved)`);
        log(`  ${idD.padEnd(30)} recorded desk is stale (nonce moved); redeploying the pair`);
        S[`${idD}.abandoned.${Object.keys(S).length}`] = { ...S[idD], status: "abandoned" };
        delete S[idD];
        save();
      }
    }
    if (!deskAddr) {
      const f = await feeFields();
      if (o.beforeTx) await o.beforeTx({ label: "ClaimDesk + KeelAccounts (consecutive nonces)", txs: 2, valueWei: 11_000_000n * (f?.maxFeePerGas ?? 0n) });
      const n = await provider.getTransactionCount(from, "pending");
      const predicted = ethers.getCreateAddress({ from, nonce: n + 1 });
      const dd = (await deskF.getDeployTransaction(ledger, predicted)).data;
      deskAddr = (await send(idD, "deploy ClaimDesk", { data: dd }, { createName: "ClaimDesk", nonce: n, bound: boundOf(A.ClaimDesk, dd) })).address;
    }
    const n2 = await provider.getTransactionCount(from, "pending");
    const named = await new ethers.Contract(deskAddr, A.ClaimDesk.abi, provider).accounts();
    if (lower(ethers.getCreateAddress({ from, nonce: n2 })) !== lower(named)) throw new DeployError("NonceMoved", `KeelAccounts would be created at nonce ${n2}, not where ClaimDesk ${deskAddr} expects it (${named}); rerun to redeploy the pair`);
    const da = (await accF.getDeployTransaction(...accArgs(deskAddr))).data;
    const rec = await send(idA, "deploy KeelAccounts (runs the known-answer test of pqcVerify, creates KeelAccountsExt)", { data: da }, { createName: "KeelAccounts", nonce: n2, bound: boundOf(A.KeelAccounts, da, accExtra) });
    if (lower(rec.address) !== lower(named)) throw new DeployError("NonceMoved", `KeelAccounts landed at ${rec.address}, ClaimDesk expects ${named}`);
    return rec.address;
  }

  async function dryCreateCheck(name, art, args, overrides) {
    const f = new ethers.ContractFactory(art.abi, art.bytecode);
    const { data } = await f.getDeployTransaction(...args);
    try {
      const out = await provider.send("eth_call", [{ from: DRY_SENDER, data, gas: "0x" + (25_000_000).toString(16) }, "latest", overrides]);
      const ok = typeof out === "string" && out.length > 2;
      dry.lines.push({ id: `check.${name}`, label: `${name} constructor by eth_call with stubbed dependencies`, source: "eth_call + state override", result: ok ? `succeeds, ${(out.length - 2) / 2} runtime bytes` : "returned no code" });
      log(`  [dry] check.${name.padEnd(24)} constructor eth_call with stubs: ${ok ? `OK (${(out.length - 2) / 2} runtime bytes)` : "NO CODE"}`);
      if (!ok) throw new DeployError("DryRunCheck", `${name} constructor returned no code`);
    } catch (e) {
      if (e instanceof DeployError) throw e;
      const d = revertData(e);
      if (!d || d === "0x") {
        // The Diana RPC caps eth_call at 5,000,000 gas (LIVE_GATES): a creation that needs more runs out of gas and
        // comes back with no revert data. That is "not checkable here", not a constructor revert (found by the
        // first live M4 dry run, 2026-11-29: KeelCredit, ~5.3M gas).
        dry.lines.push({ id: `check.${name}`, label: `${name} constructor by eth_call`, source: "eth_call + state override", result: "NOT CHECKED: no revert data (creation is over the RPC's eth_call gas cap)" });
        log(`  [dry] check.${name.padEnd(24)} NOT CHECKED: eth_call returned no revert data (over the RPC's 5M eth_call cap)`);
        return;
      }
      const reason = decodeRevert(d, allAbis) ?? e?.shortMessage ?? String(e).slice(0, 300);
      dry.lines.push({ id: `check.${name}`, label: `${name} constructor by eth_call`, source: "eth_call + state override", result: `REVERTS ${reason}`, revertData: d });
      log(`  [dry] check.${name} constructor REVERTS: ${reason} ${d ?? ""}`);
      throw new DeployError("DryRunCheck", `${name} constructor reverts in eth_call: ${reason}`, { revertData: d });
    }
  }

  // ---------------------------------------------------------------- stage: seal (always the last transaction)
  async function sealStage() {
    const id = "seal.ledger";
    const label = "KeelLedger.seal() [last step: afterwards no address has special powers]";
    if (o.dryRun) { await send(id, label, { to: ledger, data: new ethers.Interface(A.KeelLedger.abi).encodeFunctionData("seal", []) }, { stage: "seal" }); return; }
    if (!J.stages.core) throw new DeployError("NotReady", "the seal needs the core deployment complete");
    log("  SEAL: KeelLedger.seal(). After this nobody, the deployer included, can list, wire or change anything.");
    await callStep(id, label, ledger, A.KeelLedger.abi, "seal", [], async () => L.isSealed(), { stage: "seal" });
    const checks = await verifySealed({ L, ledger, policy, pools, credit, from, provider, abis: allAbis, tokenAddr });
    J.sealChecks = checks;
    const bad = Object.entries(checks).filter(([, v]) => v !== true);
    if (bad.length) { save(); throw new DeployError("CheckFailed", `seal checks failed: ${bad.map(([k, v]) => `${k}=${v}`).join(", ")}`); }
    J.stages.sealed = true;
    J.sealedAt = J.sealedAt ?? new Date().toISOString();
    save();
  }

  // ---------------------------------------------------------------- stage: first liquidity (--seed-liquidity)
  async function seedStage() {
    const ids = Object.keys(seedPlan);
    if (o.dryRun) {
      const syms = [...new Set([...ids, "fUSD"])];
      for (const sym of syms) {
        const need = sym === "fUSD" ? ids.reduce((t, i) => t + seedPlan[i].u, 0n) : seedPlan[sym].x;
        const capPer = sym === "fUSD" ? 10_000n * UNIT : 100n * 10n ** BigInt(tokenDec[sym]); // test-token faucet caps
        const chunks = Number((need + capPer - 1n) / capPer);
        for (let k = 1; k <= chunks; k++) await send(`seed.mint.${sym}.${k}`, `${sym}.mint(deposit box) chunk ${k}/${chunks}`, null, { stage: "seed-liquidity" });
        await send(`seed.flush.${sym}`, `KeelLedger.flush(deployer, ${sym})`, null, { stage: "seed-liquidity" });
      }
      await send("seed.open", "KeelAccounts.open (strong key)", null, { stage: "seed-liquidity", pqc: true });
      for (const sym of ids) {
        await send(`seed.add.${sym}`, `KeelAccounts.addLiquidity(${sym} pool, strong key, first mint)`, null, { stage: "seed-liquidity", pqc: true });
        await send(`seed.poke.${sym}`, `KeelCredit.pokeCeiling(${sym})`, null, { stage: "seed-liquidity" });
      }
      return;
    }
    if (!o.seedLiquidity) return;
    if (!J.stages.core) throw new DeployError("NotReady", "--seed-liquidity needs the core deployment complete");
    if (!ids.length) { log("  seed-liquidity: no pool has a non-zero seed depth; nothing to do"); J.stages.seedLiquidity = true; save(); return; }
    const accC = new ethers.Contract(accounts, accountsAbi, o.signer);
    const actor = makeActor({ provider, accounts, abi: accountsAbi, account: from, key: o.actor.key, registerSig: o.actor.registerSig, deadlineAhead: o.network === "local" ? 100 : 400 });
    const key = await ethers.getAddress(from);
    const boxOf = await new ethers.Contract(factory, ["function boxOf(address) view returns (address)"], provider).boxOf(from);
    log(`  seed-liquidity: deployer Keel account ${key}, deposit box ${boxOf}`);

    // 1. open the deployer's Keel account first (strong key: the Approver's signature): flush credits open accounts only
    if (!(await isDone("seed.open", null))) {
      if (await accC.isOpen(from)) { S["seed.open"] = { status: "done", stage: "seed-liquidity", note: "account was already open (no tx recorded)" }; save(); }
      else {
        const data = await actor.signed("open", [ethers.ZeroHash, Z, undefined]);
        await send("seed.open", "KeelAccounts.open (strong key)", { to: accounts, data }, { stage: "seed-liquidity", pqc: true });
      }
    }

    // 2. fund: whole amounts, as the deployer's Keel balance (test tokens are minted to the box in faucet-sized chunks)
    const need = {};
    for (const sym of ids) { const s = seedPlan[sym]; need[sym] = (need[sym] ?? 0n) + s.x; need.fUSD = (need.fUSD ?? 0n) + s.u; }
    const balanceOf = async (sym) => (await L.supplyOf(ASSETS.find((a) => a.sym === sym).id, from)).amount;
    for (const sym of Object.keys(need)) {
      const a = ASSETS.find((x) => x.sym === sym);
      const t = new ethers.Contract(tokenAddr[sym], ["function balanceOf(address) view returns (uint256)", "function mint(address,uint256)", "function transfer(address,uint256) returns (bool)", "function maxPerCall() view returns (uint256)", "function FAUCET_MAX_PER_CALL() view returns (uint256)"], o.signer);
      const added = async () => (await balanceOf(sym)) >= (await pendingNeed(sym));
      if (tokenIsOurs[sym]) {
        let capPer;
        try { capPer = await t.maxPerCall(); } catch (_) { capPer = await t.FAUCET_MAX_PER_CALL(); }
        const chunks = Number((need[sym] + capPer - 1n) / capPer);
        for (let k = 1; k <= chunks; k++) {
          const amt = k < chunks ? capPer : need[sym] - capPer * BigInt(chunks - 1);
          await callStep(`seed.mint.${sym}.${k}`, `${sym}.mint(deposit box, ${amt}) (${k}/${chunks})`, tokenAddr[sym], artOf(sym).abi, "mint", [boxOf, amt], added, { stage: "seed-liquidity" });
        }
      } else {
        await callStep(`seed.send.${sym}`, `${sym}.transfer(deposit box, ${need[sym]})`, tokenAddr[sym], ["function transfer(address,uint256) returns (bool)"], "transfer", [boxOf, need[sym]], added, { stage: "seed-liquidity" });
      }
      await callStep(`seed.flush.${sym}`, `KeelLedger.flush(deployer, ${sym})`, ledger, A.KeelLedger.abi, "flush", [from, a.id], added, { stage: "seed-liquidity" });
      if (!(await added())) throw new DeployError("NotFunded", `the deployer's Keel balance of ${sym} is below the ${await pendingNeed(sym)} the seed still needs (is the deployer's wallet funded? existing tokens are not minted)`);
    }
    /** what the pools that have no liquidity yet still need of `sym` (a pool already minted has used its share) */
    async function pendingNeed(sym) {
      let n = 0n;
      for (const k of ids) if (!((await PO.lpOf(seedPlan[k].pool, from)) > 0n)) n += sym === "fUSD" ? seedPlan[k].u : k === sym ? seedPlan[k].x : 0n;
      return n;
    }

    // 3. strong-key addLiquidity per pool, then pokeCeiling right after its first mint
    for (const sym of ids) {
      const s = seedPlan[sym];
      const idAdd = `seed.add.${sym}`;
      if (!(await isDone(idAdd, null))) {
        if ((await PO.lpOf(s.pool, from)) > 0n) { S[idAdd] = { status: "done", stage: "seed-liquidity", note: "found done on chain (no tx recorded)" }; save(); }
        else {
          const data = await actor.signed("addLiquidity", [s.pool, s.x, s.u, 0n, undefined]);
          await send(idAdd, `KeelAccounts.addLiquidity(${sym} pool ${s.pool}, strong key, first mint ${s.x} ${sym} + ${s.u} fUSD)`, { to: accounts, data }, { stage: "seed-liquidity", pqc: true });
        }
      } else log(`  ${idAdd.padEnd(30)} already done`);
      await callStep(`seed.poke.${sym}`, `KeelCredit.pokeCeiling(${sym}) right after the first mint`, credit, A.KeelCredit.abi, "pokeCeiling", [s.id], null, { stage: "seed-liquidity" });
    }
    J.stages.seedLiquidity = true;
    J.seedLiquidityAt = new Date().toISOString();
    J.seededPools = Object.fromEntries(ids.map((sym) => [sym, { pool: seedPlan[sym].pool, x: seedPlan[sym].x, u: seedPlan[sym].u }]));
    save();
  }

  async function printTodo() {
    log("");
    log("STATE AND WHAT IS STILL TO DO");
    log(`  core deployment      : ${J.stages.core ? "complete" : "INCOMPLETE"}`);
    if (J.stages.sealed) log("  sealed               : YES (checked on chain). No address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either.");
    else log("  sealed               : NO. Run again: the seal is the last step of every run.");
    if (!J.stages.seedLiquidity) log("  first liquidity      : NOT DONE. Run again with --seed-liquidity (needs the deployer's registered ML-DSA key); swaps are unusable until a pool has liquidity.");
    else {
      let latest = 0n;
      for (const sym of Object.keys(J.seededPools ?? {})) { const b = (await PO.oracleExt(J.seededPools[sym].pool)).bornAt; if (b > latest) latest = b; }
      const warm = Number(latest) + TWAP_WINDOW;
      const nowTs = Number((await provider.getBlock("latest")).timestamp);
      log(`  first liquidity      : DONE (pools ${Object.keys(J.seededPools ?? {}).join(", ")}); pokeCeiling sent right after each first mint.`);
      log(`  oracle warm-up       : swaps are usable from ${new Date(warm * 1000).toISOString()} (pool born + ${TWAP_WINDOW / 60} min); ${nowTs >= warm ? "that time has passed on this chain" : `${warm - nowTs} s from the chain's current time`}.`);
      log("  keepers              : poke each pool hourly (KeelPools.poke) and KeelCredit.pokeCeiling for fETH and fBTC at least daily; borrowing needs the ceiling ratchet, which builds up over the first day (docs/ARCHITECTURE.md keeper).");
    }
    log(`  total gas used so far: ${J.totals.gasUsed} in ${J.totals.txs} txs; largest single tx ${J.totals.maxSingleTxGas} gas`);
  }

  function finishDry() {
    const tx = dry.lines.filter((l) => l.gasLimit !== undefined);
    const missing = tx.filter((l) => !l.gas);
    const gasSum = tx.reduce((s, l) => s + (l.gas ?? 0n), 0n);
    const limitSum = tx.reduce((s, l) => s + (l.gasLimit ?? 0n), 0n);
    const maxGas = tx.reduce((m, l) => ((l.gas ?? 0n) > m ? l.gas : m), 0n);
    const maxLimit = tx.reduce((m, l) => ((l.gasLimit ?? 0n) > m ? l.gasLimit : m), 0n);
    return { dryRun: true, lines: dry.lines, txCount: tx.length, gasSum, gasLimitSum: limitSum, maxSingleTxGas: maxGas, maxSingleTxGasLimit: maxLimit, missing: missing.map((l) => l.id), predicted: dry.predicted };
  }

  async function buildManifest(contractsMap) {
    const names = Object.keys(contractsMap).sort();
    let codes = "0x";
    for (const n of names) codes = ethers.concat([codes, await provider.getCode(contractsMap[n])]);
    const txHashes = {}, gas = {}, constructorArgs = {};
    for (const n of names) if (S[`deploy.${n}`]?.tx) txHashes[n] = S[`deploy.${n}`].tx;
    for (const a of ASSETS) if (S[`deploy.${a.sym}`]?.tx) txHashes[a.sym === "fUSD" ? "FUSDTestToken" : a.sym === "fETH" ? "TestFETH" : "TestFBTC"] = S[`deploy.${a.sym}`].tx;
    for (const [id, r] of Object.entries(S)) if (r.gasUsed !== undefined) gas[id] = { gasUsed: String(r.gasUsed), gasLimit: String(r.gasLimit), tx: r.tx, stage: r.stage ?? "core" };
    const tot = totals();
    constructorArgs.KeelParams = [fusdDecimals];
    constructorArgs.KeelLedger = [];
    constructorArgs.KeelRender = [ledger];
    constructorArgs.KeelPolicy = [ledger, params];
    constructorArgs.WQOR = [];
    constructorArgs.DepositBoxFactory = [ledger, wqor];
    constructorArgs.KeelPools = [ledger, params];
    constructorArgs.KeelCredit = [ledger, pools, params, policy];
    constructorArgs.ClaimDesk = [ledger, accounts];
    constructorArgs.KeelAccounts = { ledger, policy, render, pools, credit, claimDesk: desk, guardians: Z, params, knownAnswerTest: `katVector() of scripts/deploy/lib/kat.js (pk keccak256 ${ethers.keccak256(o.kat.katPk)})` };
    if (lens) constructorArgs.KeelLens = [accounts];
    const tokens = {};
    for (const a of ASSETS) tokens[a.sym] = { address: tokenAddr[a.sym], decimals: tokenDec[a.sym], assetId: a.id };
    return {
      network: o.manifestNetwork,
      chainId: Number(chainId),
      milestone: MILESTONE,
      deployer: from,
      contracts: Object.fromEntries(names.map((n) => [n, contractsMap[n]])),
      tokens,
      pools: ASSETS.slice(1).map((a) => ({ id: a.id - 1, asset: a.sym, assetId: a.id })),
      // The user's window lists KeelAccounts and ClaimDesk: every user action is a tx to one of the two, and only the tx
      // recipient is checked (LIVE_GATES W4), so the pools, credit and extension modules are NOT targets (ARCHITECTURE 2.2's
      // 15-address table predates W4).
      windowTargets: windowTargetsOf({ KeelAccounts: accounts, ClaimDesk: desk }),
      buildHash: ethers.keccak256(codes),
      deployedAt: J.coreCompletedAt ?? new Date().toISOString(),
      txHashes,
      constructorArgs,
      sealed: { sealed: await L.isSealed(), tx: S["seal.ledger"]?.tx ?? null, block: S["seal.ledger"]?.block ?? null },
      stages: { core: !!J.stages.core, seedLiquidity: !!J.stages.seedLiquidity, sealed: !!J.stages.sealed },
      gas: { total: String(tot.gasUsed), transactions: tot.txs, maxSingleTx: String(tot.maxSingleTxGas), feeWei: String(tot.feeWei), perStep: gas },
      ...(o.explorer ? { explorer: o.explorer } : {}),
    };
  }
}

/** The user window's targets: [KeelAccounts, ClaimDesk], lowercase, in that order. */
function windowTargetsOf(c) {
  if (!c.KeelAccounts || !c.ClaimDesk) throw new DeployError("BadManifest", "windowTargets need KeelAccounts and ClaimDesk");
  return [lower(c.KeelAccounts), lower(c.ClaimDesk)];
}

/** Read-back after the core deployment: every wiring getter, listings, pools, seeds, governance. Each value must be `true`. */
async function readBack(x, o, provider, accountsAbi, A) {
  const { L, P, PO, C, accounts, policy, params, ledger, render, desk, factory, pools, credit, tokenAddr, tokenDec, fusdDecimals, reserveAmount, UNIT } = x;
  const eq = (a, b) => lower(String(a)) === lower(String(b));
  const info = async (i) => L.assetInfo(i);
  const m = await L.market(0);
  const dead = await L.supplyOf(0, DEAD);
  const deskC = new ethers.Contract(desk, ["function accounts() view returns (address)"], provider);
  const accC = new ethers.Contract(accounts, ["function LEDGER() view returns (address)", "function POLICY() view returns (address)", "function RENDER() view returns (address)", "function DESK() view returns (address)", "function PARAMS() view returns (address)", "function POOLS() view returns (address)", "function CREDIT() view returns (address)", "function GUARDIANS() view returns (address)", "function EXT() view returns (address)"], provider);
  const PRi = x.PR;
  const out = {
    "ledger.wired": await L.wired(),
    "ledger.accounts": eq(await L.accounts(), accounts),
    "ledger.policy": eq(await L.policy(), policy),
    "ledger.pools": eq(await L.pools(), pools),
    "ledger.credit": eq(await L.credit(), credit),
    "ledger.claimDesk": eq(await L.claimDesk(), desk),
    "ledger.boxFactory": eq(await L.boxFactory(), factory),
    "ledger.params": eq(await L.params(), params),
    "policy.accounts": eq(await P.accounts(), accounts),
    "policy.credit": eq(await P.credit(), credit),
    "pools.accounts": eq(await PO.accounts(), accounts),
    "pools.credit": eq(await PO.credit(), credit),
    "credit.accounts": eq(await C.accounts(), accounts),
    "desk.accounts": eq(await deskC.accounts(), accounts),
    "accounts.LEDGER": eq(await accC.LEDGER(), ledger),
    "accounts.POLICY": eq(await accC.POLICY(), policy),
    "accounts.DESK": eq(await accC.DESK(), desk),
    "accounts.PARAMS": eq(await accC.PARAMS(), params),
    "accounts.POOLS": eq(await accC.POOLS(), pools),
    "accounts.CREDIT": eq(await accC.CREDIT(), credit),
    "accounts.GUARDIANS_zero": eq(await accC.GUARDIANS(), Z),
    "accounts.EXT_has_code": (await provider.getCode(await accC.EXT())) !== "0x",
    "market.count_is_3": Number(await L.marketCount()) === 3,
    "market0.reserve": m.reserve === reserveAmount,
    "market0.cash_eq_seed_plus_reserve": m.cash === SEED_UNITS + reserveAmount,
    "market0.dead_shares_1000": dead.shares === SEED_UNITS,
    "pools.count_is_2": Number(await PO.poolCount()) === 2,
  };
  for (const a of ASSETS) {
    const i = await info(a.id);
    out[`market${a.id}.token_is_${a.sym}`] = eq(i.token, tokenAddr[a.sym]);
    out[`market${a.id}.symbol`] = i.symbol === a.sym;
    out[`market${a.id}.decimals`] = Number(i.decimals) === tokenDec[a.sym];
  }
  out["pool0.asset_is_fETH"] = Number((await PO.pool(0)).x) === 1;
  out["pool1.asset_is_fBTC"] = Number((await PO.pool(1)).x) === 2;
  out["params.fusdUnit"] = (await PRi.fusdUnit()) === UNIT;
  out["fusd.decimals"] = fusdDecimals === tokenDec.fUSD;
  return out;
}


/**
 * Print a dry-run: every step with its stage, gas and source, then totals. Fee = sum of max(gas, gasLimit / 2) x price
 * (Diana bills the larger of the gas used and half the gas limit). Returns the numbers.
 * @param {object} res deployFull dry result
 * @param {{gasPriceWei: bigint, maxFeePerGasWei?: bigint, log?: Function}} o
 */
function reportDry(res, o) {
  const log = o.log ?? console.log;
  const price = o.gasPriceWei;
  const rows = res.lines.filter((l) => l.gasLimit !== undefined);
  log("");
  log("DRY RUN: every step of the full deployment (nothing was sent)");
  log("  " + "step".padEnd(26) + "stage".padEnd(15) + "gas".padStart(11) + "  gasLimit".padStart(11) + "  source");
  let billed = 0n, windowValue = 0n;
  let maxRow = null;
  for (const l of rows) {
    log("  " + l.id.padEnd(26) + String(l.stage ?? "core").padEnd(15) + String(l.gas ?? "-").padStart(11) + String(l.gasLimit ?? "-").padStart(11) + "  " + l.source);
    if (l.gas) {
      const gl = l.gasLimit;
      billed += l.gas > gl / 2n ? l.gas : gl / 2n;
      if (o.maxFeePerGasWei) windowValue += gl * o.maxFeePerGasWei;
      if (!maxRow || l.gas > maxRow.gas) maxRow = l;
    }
  }
  const fee = billed * price;
  const q = (w) => ethers.formatUnits(w, 18);
  log("");
  log(`  transactions          ${res.txCount} (core + seed-liquidity + seal; seed-liquidity needs its flag in a real run, the seal is always last)`);
  log(`  sum of gas            ${res.gasSum}   (sum of gas limits ${res.gasLimitSum})`);
  log(`  billed gas            ${billed}   (max(gas, gasLimit / 2) per tx)`);
  log(`  gas price             ${ethers.formatUnits(price, "gwei")} gwei`);
  log(`  QOR NEEDED            ${q(fee)} QOR at that price`);
  if (o.maxFeePerGasWei) log(`  window value cap      ${q(windowValue)} QOR (sum of gasLimit x maxFeePerGas ${ethers.formatUnits(o.maxFeePerGasWei, "gwei")} gwei; a cap on the window, not spent)`);
  log(`  LARGEST SINGLE TX     ${res.maxSingleTxGas} gas (${maxRow ? maxRow.id : "-"}), gas limit ${res.maxSingleTxGasLimit}`);
  if (res.missing.length) log(`  NOT ESTIMATED         ${res.missing.join(", ")}`);
  return { billedGas: billed, feeWei: fee, windowValueWei: windowValue, largest: maxRow };
}

/**
 * On-chain proof that the seal holds: isSealed() is true, and every entry point the deployer used to have reverts for
 * it (eth_call from the deployer address): listMarket and listPool with Sealed, seal with Sealed, each wire with
 * AlreadyWired. KeelParams has no entry point at all (views only). Each value must be `true`.
 */
async function verifySealed({ L, ledger, policy, pools, credit, from, provider, abis, tokenAddr }) {
  const reverts = async (to, abi, fn, args, want) => {
    const data = new ethers.Interface(abi).encodeFunctionData(fn, args);
    try { await provider.call({ from, to, data }); return `${fn} did not revert`; } catch (e) {
      const r = decodeRevert(revertData(e), abis);
      return r && r.startsWith(want + "(") ? true : `${fn} reverted ${r ?? "without data"}, expected ${want}`;
    }
  };
  const W = (n) => [`function wire(${Array(n).fill("address").join(",")})`];
  return {
    "ledger.isSealed": (await L.isSealed()) === true,
    "deployer.listMarket_reverts_Sealed": await reverts(ledger, ["function listMarket(address,string) returns (uint8)"], "listMarket", [tokenAddr.fUSD, "SEALED"], "Sealed"),
    "deployer.listPool_reverts_Sealed": await reverts(pools, ["function listPool(uint8) returns (uint8)"], "listPool", [3], "Sealed"),
    "deployer.seal_reverts_Sealed": await reverts(ledger, ["function seal()"], "seal", [], "Sealed"),
    "deployer.ledger_wire_reverts": await reverts(ledger, W(7), "wire", Array(7).fill(from), "AlreadyWired"),
    "deployer.policy_wire_reverts": await reverts(policy, W(3), "wire", Array(3).fill(from), "AlreadyWired"),
    "deployer.pools_wire_reverts": await reverts(pools, W(2), "wire", Array(2).fill(from), "AlreadyWired"),
    "deployer.credit_wire_reverts": await reverts(credit, W(1), "wire", [from], "AlreadyWired"),
  };
}

module.exports = { deployFull, reportDry, windowTargetsOf, readBack, verifySealed, ASSETS, DEFAULT_SEED, MILESTONE, TWAP_WINDOW };
