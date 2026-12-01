"use strict";
// Deterministic Keel M1 deployment (D52, D63, D69), shared by the local and the Diana entry points
// and by test/app/deploy. It knows nothing about windows or keys: the caller passes a provider, a signer and hooks.
//
// Order (contract authors, test/app/accounts/fixture.js):
//   fUSD (test token unless an existing token is given) -> KeelParams(fusdDecimals) -> KeelLedger -> KeelRender(ledger)
//   -> KeelPolicy(ledger, params) -> WQOR -> DepositBoxFactory(ledger, wqor)
//   -> ClaimDesk(ledger, predicted) at nonce n, KeelAccounts(...) at nonce n + 1 (predicted = CREATE(deployer, n + 1))
//   -> KeelLens (only if its artifact exists; no wiring)
//   -> ledger.wire, policy.wire (each once; KeelParams has no wiring) -> mint -> seed transfer (fee-on-transfer check) -> list fUSD
//   -> ... -> KeelLedger.seal() as the last transaction (afterwards the deployer has no power left)
//   -> reserve transfer (fee-on-transfer check) -> sweepToReserve(0) -> read-back checks -> manifest.
//
// Resumable: every step is journalled in <journal> as soon as its tx is broadcast ("sent") and again when mined
// ("done"). A rerun reads the journal, checks every recorded contract still has code, checks pending txs, and
// continues with the first step not done. Wiring, listing and seeding are also checked against chain state. The
// schema-valid manifest is written only when everything is done; a rerun on a complete journal is refused.
const { readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { execSync } = require("node:child_process");
const { ethers } = require("ethers");

const MILESTONE = "M1";
const SEED_UNITS = 1000n; // KeelConstants.SEED_UNITS
const RESERVE_SEED_FUSD = 2000n; // D63
const DEAD = "0x000000000000000000000000000000000000dEaD";
const CHAINS = Object.freeze({ local: 31337n, diana: 9800n });
const MAINNET = 9801n;
const GAS_NUM = 115n, GAS_DEN = 100n; // gasLimit = ceil(estimate x 1.15) (Diana bills max(gasUsed, gasLimit / 2))
const TOKEN_ARTIFACT = "KeelTestFUSD";
const DRY_SENDER = "0x00000000000000000000000000000000000d27a1"; // dry-run creations by eth_call only

class DeployError extends Error {
  constructor(code, message, extra = {}) { super(`${code}: ${message}`); this.name = "DeployError"; this.code = code; Object.assign(this, extra); }
}

const gasLimitFor = (est) => (BigInt(est) * GAS_NUM + GAS_DEN - 1n) / GAS_DEN;
const lower = (a) => a.toLowerCase();
const json = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";

function gitCommit() {
  try {
    const head = execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execSync("git status --porcelain --untracked-files=no", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().length > 0;
    return { commit: head, dirty };
  } catch (_) { return { commit: "unknown", dirty: null }; }
}

/** Revert data from an ethers error, if any. */
function revertData(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.info?.error?.data?.data]) if (typeof d === "string" && d.startsWith("0x")) return d;
  const m = /(0x[0-9a-fA-F]{8,})/.exec(String(e?.info?.error?.message ?? e?.shortMessage ?? ""));
  return m ? m[1] : null;
}

/** Decode revert data against every ABI we know. */
function decodeRevert(data, abis) {
  if (!data || data === "0x") return null;
  for (const abi of abis) {
    try { const p = new ethers.Interface(abi).parseError(data); if (p) return `${p.name}(${p.args.map(String).join(", ")})`; } catch (_) { /* next */ }
  }
  try { if (data.startsWith("0x08c379a0")) return `Error(${ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + data.slice(10))[0]})`; } catch (_) { /* raw */ }
  return null;
}

/** Runtime code that returns `word` (32 bytes) to any call: PUSH32 word PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN. */
const constantReturnCode = (word) => "0x7f" + ethers.zeroPadValue(word, 32).slice(2) + "600052" + "60206000f3";

/**
 * @typedef {object} DeployOptions
 * @property {"local"|"diana"} network
 * @property {object} provider ethers v6 provider
 * @property {object} signer ethers v6 signer (connected)
 * @property {(name: string) => ({abi: any[], bytecode: string, deployedBytecode?: string} | null)} artifact Hardhat artifact by name, or null
 * @property {{abi: any[], bytecode: string}} tokenArtifact the test fUSD artifact (KeelTestFUSD, or a test override)
 * @property {string} [fusdAddress] use this existing token as fUSD instead of deploying the test token
 * @property {string} manifestPath deployments/<name>.json
 * @property {string} journalPath deployments/<name>.journal.json
 * @property {string} manifestNetwork the manifest's `network` field (local, diana-m1)
 * @property {object} kat known-answer vector (kat.js)
 * @property {boolean} [dryRun] estimate only, send nothing
 * @property {boolean} [fresh] ignore an existing journal (only allowed when the caller says the chain is ephemeral)
 * @property {(info: {label: string, txs: number, valueWei: bigint}) => Promise<void>} [beforeTx] window check (Diana)
 * @property {() => Promise<{maxFeePerGas: bigint, maxPriorityFeePerGas: bigint}|null>} [fees] fee fields (null: signer default)
 * @property {string} [failAt] TEST HOOK: throw just before this step id
 * @property {(s: string) => void} [log]
 * @property {string} [explorer] explorer base URL
 * @property {Record<string, bigint>} [fallbackGas] dry run: gas to assume for steps that cannot be estimated yet
 * @property {bigint|number} [reserveSeedFusd] whole fUSD sent to the reserve (default RESERVE_SEED_FUSD = 2,000; 0 = none)
 */

/** Run (or resume, or dry-run) the M1 deployment. @param {DeployOptions} o */
async function deployM1(o) {
  const log = o.log ?? ((s) => console.log(s));
  const provider = o.provider;
  const from = await o.signer.getAddress();
  const expected = CHAINS[o.network];
  if (!expected) throw new DeployError("BadNetwork", `unknown network ${o.network}`);
  const chainId = (await provider.getNetwork()).chainId;
  if (chainId === MAINNET) throw new DeployError("WrongChain", `chain ${chainId} is QoreChain MAINNET; this script deploys to the testnet (9800) or local (31337) only`);
  if (chainId !== expected) throw new DeployError("WrongChain", `provider is on chain ${chainId}, network ${o.network} needs ${expected}`);

  // ---------------------------------------------------------------- journal
  let J;
  if (existsSync(o.journalPath) && !o.fresh) {
    J = JSON.parse(readFileSync(o.journalPath, "utf8"));
    if (BigInt(J.chainId) !== chainId) throw new DeployError("WrongChain", `journal ${o.journalPath} is for chain ${J.chainId}, provider is on ${chainId}`);
    if (lower(J.deployer) !== lower(from)) throw new DeployError("WrongDeployer", `journal deployer ${J.deployer} differs from signer ${from}`);
    if (J.complete && !o.dryRun) throw new DeployError("AlreadyDeployed", `${o.journalPath} records a complete ${J.milestone} deployment; wiring cannot be redone. Delete the journal and manifest to deploy a fresh system (D52)`);
  } else {
    J = { network: o.manifestNetwork, chainId: Number(chainId), milestone: MILESTONE, deployer: from, startedAt: new Date().toISOString(), ...gitCommit(), steps: {}, notes: [] };
  }
  if (o.prepare) await o.prepare(); // local: install the precompile mock and register the KAT (only once the run may proceed)
  const save = () => { if (o.dryRun) return; mkdirSync(dirname(o.journalPath), { recursive: true }); writeFileSync(o.journalPath, json(J)); };
  const S = J.steps;

  // ---------------------------------------------------------------- artifacts
  const need = (name) => { const a = o.artifact(name); if (!a || !a.bytecode || a.bytecode === "0x") throw new DeployError("NoArtifact", `artifact ${name} missing (run npx hardhat compile)`); return a; };
  const A = {};
  for (const n of ["KeelParams", "KeelLedger", "KeelRender", "KeelPolicy", "WQOR", "DepositBoxFactory", "ClaimDesk", "KeelAccounts"]) A[n] = need(n);
  const lensArt = o.artifact("KeelLens");
  A.Token = o.tokenArtifact;
  const allAbis = Object.values(A).filter(Boolean).map((a) => a.abi).concat(lensArt ? [lensArt.abi] : []);
  const contractAt = (name, addr) => new ethers.Contract(addr, (name === "Token" ? A.Token : A[name] ?? lensArt).abi, o.signer);

  // ---------------------------------------------------------------- dry-run state
  const dry = { nonce: o.dryRun ? await provider.getTransactionCount(from, "pending") : 0, lines: [], predicted: {} };
  if (o.dryRun && Object.keys(S).length) throw new DeployError("DryRunOnPartial", `${o.journalPath} exists: a dry run estimates a fresh deployment only`);

  // ---------------------------------------------------------------- tx sender
  async function feeFields() { return o.fees ? await o.fees() : null; }

  async function estimate(req) {
    try { return { ok: true, gas: await provider.estimateGas({ ...req, from }) }; } catch (e) {
      const data = revertData(e);
      const rpcMsg = e?.info?.error?.message ?? e?.error?.message ?? null;
      return { ok: false, data, rpcMsg, reason: decodeRevert(data, allAbis) ?? rpcMsg ?? e?.shortMessage ?? String(e?.message ?? e).slice(0, 300) };
    }
  }

  /**
   * Send one tx for step `id` and journal it. In a dry run: estimate (or use fallbackGas) and record the line.
   * @returns {Promise<object>} the journal record (receipt fields; `address` for creations)
   */
  async function send(id, label, req, { createName = null, nonce = null } = {}) {
    if (o.dryRun) {
      // a call to a contract that does not exist yet "estimates" as a plain transfer: not an estimate
      const e = req.to && (await provider.getCode(req.to)) === "0x" ? { ok: false, reason: "target not deployed yet" } : await estimate(req);
      const fb = o.fallbackGas?.[id];
      const gas = e.ok ? e.gas : fb ?? null;
      const line = { id, label, source: e.ok ? "estimateGas" : fb ? "fallback (local measurement)" : "NOT ESTIMATED", gas, gasLimit: gas ? gasLimitFor(gas) : null, why: e.ok ? undefined : e.reason };
      dry.lines.push(line);
      log(`  [dry] ${id.padEnd(28)} ${String(line.gas ?? "-").padStart(10)} gas (${line.source})${e.ok ? "" : " - " + e.reason}`);
      const rec = { status: "dry", gas, nonce: dry.nonce };
      if (createName) { rec.address = ethers.getCreateAddress({ from, nonce: dry.nonce }); dry.predicted[createName] = rec.address; }
      dry.nonce++;
      return rec;
    }
    if (o.failAt === id) throw new DeployError("InjectedFailure", `test hook: failing before ${id}`);
    let e = await estimate(req);
    let gasNote;
    // Diana's RPC runs eth_call / eth_estimateGas with at most 5,000,000 gas (MEASURED), below what KeelAccounts'
    // creation needs; the estimate then fails at the code deposit ("creation code storage out of gas"), i.e. AFTER
    // the constructor body (KAT included) succeeded. Only for such a step, and only for that error, the caller may
    // give an explicit gas limit (o.gasLimitIfEstimateCapped).
    const capped = o.gasLimitIfEstimateCapped?.[id];
    if (!e.ok && capped && /code storage out of gas|out of gas/i.test(String(e.rpcMsg ?? e.reason))) {
      gasNote = `eth_estimateGas refused (${e.rpcMsg ?? e.reason}): the RPC caps estimation at 5,000,000 gas; explicit gasLimit ${capped}`;
      log(`  ${id.padEnd(28)} ${gasNote}`);
      e = { ok: true, gas: null, explicit: BigInt(capped) };
    }
    if (!e.ok) {
      S[id] = { ...(S[id] ?? {}), status: "failed", label, at: new Date().toISOString(), error: e.reason, revertData: e.data };
      save();
      throw new DeployError("EstimateReverted", `${label}: ${e.reason}`, { step: id, revertData: e.data });
    }
    const gasLimit = e.explicit ?? gasLimitFor(e.gas);
    const fees = await feeFields();
    const maxFee = fees?.maxFeePerGas ?? 0n;
    if (o.beforeTx) await o.beforeTx({ label, txs: 1, valueWei: gasLimit * maxFee + BigInt(req.value ?? 0) });
    const n = nonce ?? (await provider.getTransactionCount(from, "pending")); // re-read every time (window txs move it)
    const tx = await o.signer.sendTransaction({ ...req, gasLimit, nonce: n, ...(fees ?? {}) });
    S[id] = { status: "sent", label, tx: tx.hash, nonce: n, estimate: e.gas, gasLimit, ...(gasNote ? { gasNote } : {}), at: new Date().toISOString() };
    save();
    log(`  ${id.padEnd(28)} sent ${tx.hash} (nonce ${n}, gasLimit ${gasLimit})`);
    return finish(id, tx.hash, createName);
  }

  async function finish(id, hash, createName) {
    let rc = null;
    for (let t0 = Date.now(); !rc && Date.now() - t0 < 300_000;) {
      rc = await provider.getTransactionReceipt(hash);
      if (!rc) await new Promise((s) => setTimeout(s, o.pollMs ?? (o.network === "local" ? 20 : 1500)));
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
      const code = await provider.getCode(rec.address);
      rec.runtimeBytes = (code.length - 2) / 2;
      if (rec.runtimeBytes === 0) throw new DeployError("NoCode", `${id}: no code at ${rec.address}`);
    }
    save();
    log(`  ${id.padEnd(28)} done  block ${rc.blockNumber}, gasUsed ${rc.gasUsed}${createName ? ", at " + rec.address : ""}`);
    return rec;
  }

  /** Resume bookkeeping for one step: true when it is already done (and still valid on chain). */
  async function isDone(id, createName) {
    const r = S[id];
    if (!r) return false;
    if (r.status === "sent") {
      log(`  ${id.padEnd(28)} resuming: waiting for ${r.tx}`);
      const rc = await provider.getTransactionReceipt(r.tx);
      if (!rc) {
        const pending = await provider.getTransaction(r.tx);
        if (!pending) { r.status = "dropped"; save(); return false; }
      }
      try { await finish(id, r.tx, createName); return true; } catch (e) { if (e.code === "Reverted") return false; throw e; }
    }
    if (r.status !== "done") return false;
    if (createName) {
      const code = await provider.getCode(r.address);
      if (code === "0x") throw new DeployError("StaleJournal", `${o.journalPath}: ${createName} at ${r.address} has no code on this chain; delete the journal to start over`);
    }
    return true;
  }

  async function deployStep(name, args, artName = name) {
    const id = `deploy.${name}`;
    if (!o.dryRun && (await isDone(id, name))) { log(`  ${id.padEnd(28)} already done at ${S[id].address}`); return S[id].address; }
    const art = artName === "Token" ? A.Token : A[artName] ?? lensArt;
    const f = new ethers.ContractFactory(art.abi, art.bytecode, o.signer);
    const req = await f.getDeployTransaction(...args);
    const rec = await send(id, `deploy ${name}`, { data: req.data }, { createName: name });
    return rec.address;
  }

  async function callStep(id, label, target, abi, fn, args, alreadyDone) {
    if (!o.dryRun) {
      if (await isDone(id, null)) { log(`  ${id.padEnd(28)} already done`); return S[id]; }
      if (alreadyDone && (await alreadyDone())) { S[id] = { status: "done", label, note: "found done on chain (no tx recorded)" }; save(); log(`  ${id.padEnd(28)} found done on chain`); return S[id]; }
    }
    const data = new ethers.Interface(abi).encodeFunctionData(fn, args);
    return send(id, label, { to: target, data });
  }

  log(`Keel ${MILESTONE} deployment: network ${o.network} (chain ${chainId}), deployer ${from}${o.dryRun ? " [DRY RUN: nothing is sent]" : ""}`);
  const balanceBefore = await provider.getBalance(from);
  if (!o.dryRun && J.balanceAtStart === undefined) { J.balanceAtStart = balanceBefore; save(); }

  // ---------------------------------------------------------------- 1. fUSD
  let fusd;
  if (o.fusdAddress) {
    fusd = ethers.getAddress(o.fusdAddress);
    if ((await provider.getCode(fusd)) === "0x") throw new DeployError("BadToken", `no code at fUSD ${fusd}`);
    S["deploy.fUSD"] = S["deploy.fUSD"] ?? { status: "done", address: fusd, note: "existing token, not deployed by this script" };
  } else {
    fusd = await deployStep("fUSD", [], "Token");
  }
  const fusdDecimals = o.dryRun && !S["deploy.fUSD"]?.address ? 6 : Number(await new ethers.Contract(fusd, ["function decimals() view returns (uint8)"], provider).decimals());
  const UNIT = 10n ** BigInt(fusdDecimals);

  // ---------------------------------------------------------------- 2-7. modules without cycles
  const params = await deployStep("KeelParams", [fusdDecimals]);
  const ledger = await deployStep("KeelLedger", []);
  const render = await deployStep("KeelRender", [ledger]);
  let policy;
  if (o.dryRun && !S["deploy.KeelPolicy"]) {
    // KeelPolicy's constructor reads params.fusdUnit(): params does not exist yet. Prove the constructor succeeds by
    // eth_call with a stub at the predicted params address (state override), and take the gas from the fallback table.
    await dryCreateCheck("KeelPolicy", A.KeelPolicy, [ledger, params], { [params]: { code: constantReturnCode(ethers.toBeHex(UNIT)) } });
  }
  policy = await deployStep("KeelPolicy", [ledger, params]);
  const wqor = await deployStep("WQOR", []);
  const factory = await deployStep("DepositBoxFactory", [ledger, wqor]);

  // ---------------------------------------------------------------- 8-9. ClaimDesk <-> KeelAccounts
  const accounts = await pairStep();

  // ---------------------------------------------------------------- 10. KeelLens (optional, no wiring)
  let lens = null;
  if (lensArt && lensArt.bytecode && lensArt.bytecode !== "0x") {
    const r = resolveByName(lensArt, { KeelAccounts: accounts, KeelLedger: ledger, KeelPolicy: policy, KeelParams: params, KeelRender: render, ClaimDesk: S["deploy.ClaimDesk"]?.address ?? dry.predicted.ClaimDesk, DepositBoxFactory: factory, WQOR: wqor, fUSD: fusd });
    if (r.ok) lens = await deployStep("KeelLens", r.args, "KeelLens");
    else { J.notes.push(`KeelLens not deployed: ${r.reason}`); log(`  KeelLens skipped: ${r.reason}`); }
  } else {
    log("  KeelLens: no artifact in this build, not deployed");
  }

  // ---------------------------------------------------------------- 11-13. wiring, once
  const Z = ethers.ZeroAddress;
  const L = o.dryRun ? null : contractAt("KeelLedger", ledger);
  const P = o.dryRun ? null : contractAt("KeelPolicy", policy);
  const PR = o.dryRun ? null : contractAt("KeelParams", params);
  const desk = S["deploy.ClaimDesk"]?.address ?? dry.predicted.ClaimDesk;
  await callStep("wire.ledger", "KeelLedger.wire", ledger, A.KeelLedger.abi, "wire", [accounts, policy, Z, Z, desk, factory, params], async () => L.wired());
  await callStep("wire.policy", "KeelPolicy.wire", policy, A.KeelPolicy.abi, "wire", [accounts, Z, Z], async () => (await P.accounts()) !== Z);

  // ---------------------------------------------------------------- 14-18. seed, list, reserve (D63, D69)
  const erc = new ethers.Contract(fusd, ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function mint(address,uint256)"], o.signer);
  // The 2,000 fUSD reserve seed (D63) is a constant of this script only (no contract checks it); listMarket needs only
  // SEED_UNITS base units in the ledger. o.reserveSeedFusd (KEEL_RESERVE_SEED) lowers it, e.g. for official tokens.
  const reserveSeed = o.reserveSeedFusd === undefined || o.reserveSeedFusd === null ? RESERVE_SEED_FUSD : BigInt(o.reserveSeedFusd);
  if (reserveSeed < 0n) throw new DeployError("BadOption", "reserve seed must be >= 0");
  const reserveAmount = reserveSeed * UNIT;
  const needTokens = SEED_UNITS + reserveAmount;
  const marketCount = async () => Number(await L.marketCount());
  const reserveOf = async () => (await L.market(0)).reserve;

  if (!o.fusdAddress) {
    await callStep("fusd.mint", `fUSD.mint(deployer, ${needTokens})`, fusd, A.Token.abi, "mint", [from, needTokens], async () => {
      if (S["fusd.seed"]?.status === "done" || (await marketCount()) > 0) return true;
      return (await erc.balanceOf(from)) >= needTokens;
    });
  } else if (!o.dryRun && (await erc.balanceOf(from)) < needTokens) {
    throw new DeployError("NotFunded", `deployer holds less than ${needTokens} base units of fUSD ${fusd}`);
  }
  await transferChecked("fusd.seed", SEED_UNITS, async () => (await marketCount()) > 0 || (await erc.balanceOf(ledger)) >= SEED_UNITS);
  await callStep("list.fUSD", "KeelLedger.listMarket(fUSD, \"fUSD\")", ledger, A.KeelLedger.abi, "listMarket", [fusd, "fUSD"], async () => (await marketCount()) > 0);
  if (reserveAmount > 0n) {
    await transferChecked("fusd.reserve", reserveAmount, async () => {
      if ((await reserveOf()) >= reserveAmount) return true;
      const cash = (await L.market(0)).cash;
      return (await erc.balanceOf(ledger)) - cash >= reserveAmount;
    });
    await callStep("reserve.sweep", "KeelLedger.sweepToReserve(0)", ledger, A.KeelLedger.abi, "sweepToReserve", [0], async () => (await reserveOf()) >= reserveAmount);
  } else if (!o.dryRun) {
    J.notes.push("reserve seed 0: no reserve transfer and no sweep (KEEL_RESERVE_SEED=0)");
  }

  // the seal: the last transaction (listing and wiring end for ever; FORMAL_SAFETY C10)
  await callStep("seal.ledger", "KeelLedger.seal() [last step]", ledger, A.KeelLedger.abi, "seal", [], async () => L.isSealed());

  if (o.dryRun) return finishDry();

  // ---------------------------------------------------------------- 19. read back
  const checks = await readBack({ L, P, PR, accounts, policy, params, ledger, render, desk, factory, fusd, fusdDecimals, reserveAmount });
  J.checks = checks;
  const bad = Object.entries(checks).filter(([, v]) => v !== true);
  if (bad.length) { save(); throw new DeployError("CheckFailed", `read-back checks failed: ${bad.map(([k, v]) => `${k}=${v}`).join(", ")}`); }

  // ---------------------------------------------------------------- 20. manifest
  const contracts = { KeelAccounts: accounts, KeelLedger: ledger, KeelRender: render, KeelPolicy: policy, KeelParams: params, ClaimDesk: desk, DepositBoxFactory: factory, WQOR: wqor };
  if (lens) contracts.KeelLens = lens;
  const names = Object.keys(contracts).sort();
  let codes = "0x";
  for (const n of names) codes = ethers.concat([codes, await provider.getCode(contracts[n])]);
  const txHashes = {};
  for (const n of names) if (S[`deploy.${n}`]?.tx) txHashes[n] = S[`deploy.${n}`].tx;
  if (S["deploy.fUSD"]?.tx) txHashes.FUSDTestToken = S["deploy.fUSD"].tx;
  const manifest = {
    network: o.manifestNetwork,
    chainId: Number(chainId),
    milestone: MILESTONE,
    deployer: from,
    contracts: Object.fromEntries(names.map((n) => [n, contracts[n]])),
    tokens: { fUSD: { address: fusd, decimals: fusdDecimals, assetId: 0 } },
    // The user's login window lists exactly KeelAccounts and ClaimDesk: claiming (claim, commit, reveal) is a direct
    // call to ClaimDesk, and no ClaimDesk function lets the caller move its own Keel value (docs/LIVE_DEPLOYMENT.md,
    // "ClaimDesk in the login window"). Nothing else: not the ledger, the token, the precompiles.
    windowTargets: windowTargetsOf({ KeelAccounts: accounts, ClaimDesk: desk }),
    buildHash: ethers.keccak256(codes),
    deployedAt: new Date().toISOString(),
    txHashes,
    ...(o.explorer ? { explorer: o.explorer } : {}),
  };
  mkdirSync(dirname(o.manifestPath), { recursive: true });
  writeFileSync(o.manifestPath, json(manifest));
  const balanceAfter = await provider.getBalance(from);
  J.complete = true;
  J.completedAt = manifest.deployedAt;
  J.manifest = o.manifestPath.replace(/\\/g, "/").replace(/^.*\/deployments\//, "deployments/");
  J.buildHash = manifest.buildHash;
  J.balanceAtEnd = balanceAfter;
  J.totals = totals();
  save();
  log(`manifest written: ${o.manifestPath}`);
  log(`windowTargets: ${JSON.stringify(manifest.windowTargets)}   buildHash ${manifest.buildHash}`);
  return { manifest, journal: J };

  // ================================================================== helpers needing the closure
  async function transferChecked(id, amount, alreadyDone) {
    if (o.dryRun) return send(id, `fUSD.transfer(ledger, ${amount})`, { to: fusd, data: erc.interface.encodeFunctionData("transfer", [ledger, amount]) });
    if (await isDone(id, null)) { log(`  ${id.padEnd(28)} already done`); return; }
    if (S[id]?.status === "feeOnTransfer") throw new DeployError("FeeOnTransfer", S[id].error);
    if (alreadyDone && (await alreadyDone())) { S[id] = { status: "done", note: "found done on chain (no tx recorded)" }; save(); return; }
    const ledgerBefore = await erc.balanceOf(ledger);
    const meBefore = await erc.balanceOf(from);
    const rec = await send(id, `fUSD.transfer(ledger, ${amount}) with fee-on-transfer check`, { to: fusd, data: erc.interface.encodeFunctionData("transfer", [ledger, amount]) });
    const balAt = async (who) => { try { return await erc.balanceOf(who, { blockTag: rec.block }); } catch (_) { return erc.balanceOf(who); } };
    const got = (await balAt(ledger)) - ledgerBefore;
    const paid = meBefore - (await balAt(from));
    rec.feeOnTransferCheck = { sent: amount, ledgerReceived: got, senderDebited: paid };
    if (got !== amount || paid !== amount) {
      rec.status = "feeOnTransfer";
      rec.error = `token ${fusd} is fee-on-transfer or non-standard: sent ${amount}, ledger received ${got}, sender debited ${paid}. Not listed.`;
      save();
      throw new DeployError("FeeOnTransfer", rec.error, { step: id });
    }
    save();
  }

  async function pairStep() {
    const idD = "deploy.ClaimDesk", idA = "deploy.KeelAccounts";
    const accArgs = (deskAddr) => [ledger, policy, render, ethers.ZeroAddress, ethers.ZeroAddress, deskAddr, ethers.ZeroAddress, params, o.kat.katPk, o.kat.katSig, o.kat.katMsg];
    const deskF = new ethers.ContractFactory(A.ClaimDesk.abi, A.ClaimDesk.bytecode, o.signer);
    const accF = new ethers.ContractFactory(A.KeelAccounts.abi, A.KeelAccounts.bytecode, o.signer);

    if (o.dryRun) {
      const predictedAcc = ethers.getCreateAddress({ from, nonce: dry.nonce + 1 });
      await send(idD, "deploy ClaimDesk", { data: (await deskF.getDeployTransaction(ledger, predictedAcc)).data }, { createName: "ClaimDesk" });
      // KeelAccounts' constructor needs ClaimDesk.accounts() == itself and params.fusdUnit(); neither exists yet, and
      // it cannot be simulated with stubs: on Diana any eth_call state override makes the PQC precompiles answer
      // empty (MEASURED, scripts/deploy/probe-create-precompile.cjs), so the KAT would fail. The caller checks the
      // KAT on the real precompile instead, directly and inside a creation context (o.dryAccountsCheck).
      if (o.dryAccountsCheck) dry.lines.push(await o.dryAccountsCheck());
      await send(idA, "deploy KeelAccounts", { data: (await accF.getDeployTransaction(...accArgs(dry.predicted.ClaimDesk))).data }, { createName: "KeelAccounts" });
      return dry.predicted.KeelAccounts;
    }

    if (await isDone(idA, "KeelAccounts")) { log(`  ${idA.padEnd(28)} already done at ${S[idA].address}`); return S[idA].address; }

    // Is a recorded ClaimDesk still usable? Only if it names the address KeelAccounts will get at the next nonce.
    let deskAddr = null;
    if (await isDone(idD, "ClaimDesk")) {
      const named = await new ethers.Contract(S[idD].address, A.ClaimDesk.abi, provider).accounts();
      const next = ethers.getCreateAddress({ from, nonce: await provider.getTransactionCount(from, "pending") });
      if (lower(named) === lower(next) && (await provider.getCode(named)) === "0x") deskAddr = S[idD].address;
      else {
        J.notes.push(`ClaimDesk ${S[idD].address} abandoned: it names ${named} but KeelAccounts would now be created at ${next} (the nonce moved)`);
        log(`  ${idD.padEnd(28)} recorded desk is stale (nonce moved); redeploying the pair`);
        S[`${idD}.abandoned.${Object.keys(S).length}`] = { ...S[idD], status: "abandoned" };
        delete S[idD];
        save();
      }
    }
    if (!deskAddr) {
      // both must fit in the window, or a window tx between them would move the nonce. KeelAccounts cannot be
      // estimated before ClaimDesk exists: reserve 2M + 7M gas of window value (local: 1.64M + 5.1M).
      const f = await feeFields();
      if (o.beforeTx) await o.beforeTx({ label: "ClaimDesk + KeelAccounts (consecutive nonces)", txs: 2, valueWei: 9_000_000n * (f?.maxFeePerGas ?? 0n) });
      const n = await provider.getTransactionCount(from, "pending");
      const predicted = ethers.getCreateAddress({ from, nonce: n + 1 });
      const rec = await send(idD, "deploy ClaimDesk", { data: (await deskF.getDeployTransaction(ledger, predicted)).data }, { createName: "ClaimDesk", nonce: n });
      deskAddr = rec.address;
    }
    const n2 = await provider.getTransactionCount(from, "pending");
    const named = await new ethers.Contract(deskAddr, A.ClaimDesk.abi, provider).accounts();
    if (lower(ethers.getCreateAddress({ from, nonce: n2 })) !== lower(named)) {
      throw new DeployError("NonceMoved", `KeelAccounts would be created at nonce ${n2}, not where ClaimDesk ${deskAddr} expects it (${named}); rerun to redeploy the pair`);
    }
    const rec = await send(idA, "deploy KeelAccounts (runs the known-answer test of pqcVerify)", { data: (await accF.getDeployTransaction(...accArgs(deskAddr))).data }, { createName: "KeelAccounts", nonce: n2 });
    if (lower(rec.address) !== lower(named)) throw new DeployError("NonceMoved", `KeelAccounts landed at ${rec.address}, ClaimDesk expects ${named}`);
    return rec.address;
  }

  async function dryCreateCheck(name, art, args, overrides) {
    const f = new ethers.ContractFactory(art.abi, art.bytecode);
    const { data } = await f.getDeployTransaction(...args);
    try {
      // NOT from the deployer: an eth_call creation lands at CREATE(from, current nonce), which with an existing fUSD
      // (KEEL_FUSD, no token deploy first) is exactly the predicted KeelParams address holding the stub, and the
      // creation then collides (found by the official-fUSD dry run, 2026-11-29). A scratch sender has no such clash.
      const out = await provider.send("eth_call", [{ from: DRY_SENDER, data, gas: "0x" + (25_000_000).toString(16) }, "latest", overrides]);
      const ok = typeof out === "string" && out.length > 2;
      dry.lines.push({ id: `check.${name}`, label: `${name} constructor by eth_call with stubbed dependencies`, source: "eth_call + state override", result: ok ? `succeeds, ${(out.length - 2) / 2} runtime bytes` : "returned no code" });
      log(`  [dry] check.${name.padEnd(22)} constructor eth_call with stubs: ${ok ? `OK (${(out.length - 2) / 2} runtime bytes)` : "NO CODE"}`);
      if (!ok) throw new DeployError("DryRunCheck", `${name} constructor returned no code`);
    } catch (e) {
      if (e instanceof DeployError) throw e;
      const d = revertData(e);
      const reason = decodeRevert(d, allAbis) ?? e?.shortMessage ?? String(e).slice(0, 300);
      dry.lines.push({ id: `check.${name}`, label: `${name} constructor by eth_call`, source: "eth_call + state override", result: `REVERTS ${reason}`, revertData: d });
      log(`  [dry] check.${name} constructor REVERTS: ${reason} ${d ?? ""}`);
      throw new DeployError("DryRunCheck", `${name} constructor reverts in eth_call: ${reason}`, { revertData: d });
    }
  }

  function finishDry() {
    const tx = dry.lines.filter((l) => l.gasLimit !== undefined);
    const missing = tx.filter((l) => !l.gas);
    const gasSum = tx.reduce((s, l) => s + (l.gas ?? 0n), 0n);
    const limitSum = tx.reduce((s, l) => s + (l.gasLimit ?? 0n), 0n);
    return { dryRun: true, lines: dry.lines, txCount: tx.length, gasSum, gasLimitSum: limitSum, missing: missing.map((l) => l.id), predicted: dry.predicted };
  }

  function totals() {
    const recs = Object.values(S).filter((r) => r.gasUsed !== undefined);
    return { txs: recs.length, gasUsed: recs.reduce((s, r) => s + BigInt(r.gasUsed), 0n), feeWei: recs.reduce((s, r) => s + BigInt(r.feeWei ?? 0), 0n) };
  }
}

/** The user window's targets: [KeelAccounts, ClaimDesk], lowercase, in that order. */
function windowTargetsOf(c) {
  if (!c.KeelAccounts || !c.ClaimDesk) throw new DeployError("BadManifest", "windowTargets need KeelAccounts and ClaimDesk");
  return [lower(c.KeelAccounts), lower(c.ClaimDesk)];
}

/** Resolve constructor inputs by name against deployed contracts (for KeelLens, whose constructor is not frozen yet). */
function resolveByName(art, known) {
  const ctor = art.abi.find((x) => x.type === "constructor");
  const args = [];
  for (const input of ctor?.inputs ?? []) {
    const n = input.name.replace(/^_+|_+$/g, "").toLowerCase();
    if (input.type !== "address") return { ok: false, reason: `constructor input ${input.name} (${input.type}) unknown to the deploy script` };
    const hit = Object.entries(known).find(([k]) => { const kk = k.toLowerCase(); return kk === n || kk === "keel" + n || kk.replace(/^keel/, "") === n || (n === "fusd" && k === "fUSD") || (n === "desk" && k === "ClaimDesk") || (n === "claimdesk" && k === "ClaimDesk") || (n === "boxfactory" && k === "DepositBoxFactory") || (n === "factory" && k === "DepositBoxFactory"); });
    if (hit) { args.push(hit[1]); continue; }
    if (["pools", "credit", "guardians", "keelpools", "keelcredit", "adminquorum", "pricebrake", "tripwire"].includes(n)) { args.push(ethers.ZeroAddress); continue; } // not in M1
    return { ok: false, reason: `constructor input ${input.name} matches no M1 contract` };
  }
  return { ok: true, args };
}

/** Read-back checks after deployment: every wiring getter, listing, seeds and reserve. Each value must be `true`. */
async function readBack(x) {
  const { L, P, PR, accounts, policy, params, ledger, desk, factory, fusd, fusdDecimals, reserveAmount } = x;
  const eq = (a, b) => lower(String(a)) === lower(String(b));
  const Z = ethers.ZeroAddress;
  const info = await L.assetInfo(0);
  const m = await L.market(0);
  const dead = await L.supplyOf(0, DEAD);
  const deskC = new ethers.Contract(desk, ["function accounts() view returns (address)"], L.runner);
  const accC = new ethers.Contract(accounts, ["function LEDGER() view returns (address)", "function POLICY() view returns (address)", "function DESK() view returns (address)", "function PARAMS() view returns (address)", "function POOLS() view returns (address)", "function CREDIT() view returns (address)", "function GUARDIANS() view returns (address)"], L.runner);
  return {
    "ledger.wired": await L.wired(),
    "ledger.accounts": eq(await L.accounts(), accounts),
    "ledger.policy": eq(await L.policy(), policy),
    "ledger.claimDesk": eq(await L.claimDesk(), desk),
    "ledger.boxFactory": eq(await L.boxFactory(), factory),
    "ledger.params": eq(await L.params(), params),
    "ledger.pools_zero_M1": eq(await L.pools(), Z),
    "ledger.credit_zero_M1": eq(await L.credit(), Z),
    "policy.accounts": eq(await P.accounts(), accounts),
    "params.fusdUnit": (await PR.fusdUnit()) === 10n ** BigInt(fusdDecimals),
    "ledger.sealed": await L.isSealed(),
    "desk.accounts": eq(await deskC.accounts(), accounts),
    "accounts.LEDGER": eq(await accC.LEDGER(), ledger),
    "accounts.POLICY": eq(await accC.POLICY(), policy),
    "accounts.DESK": eq(await accC.DESK(), desk),
    "accounts.PARAMS": eq(await accC.PARAMS(), params),
    "accounts.POOLS_zero_M1": eq(await accC.POOLS(), Z),
    "accounts.CREDIT_zero_M1": eq(await accC.CREDIT(), Z),
    "accounts.GUARDIANS_zero_M1": eq(await accC.GUARDIANS(), Z),
    "market.count_is_1": Number(await L.marketCount()) === 1,
    "market0.token_is_fUSD": eq(info.token, fusd),
    "market0.symbol": info.symbol === "fUSD",
    "market0.decimals": Number(info.decimals) === fusdDecimals,
    "market0.dead_shares_1000": dead.shares === SEED_UNITS,
    "market0.reserve_2000": m.reserve === reserveAmount,
    "market0.cash_eq_seed_plus_reserve": m.cash === SEED_UNITS + reserveAmount,
  };
}

module.exports = { deployM1, DeployError, gasLimitFor, windowTargetsOf, decodeRevert, revertData, constantReturnCode, readBack, CHAINS, MAINNET, SEED_UNITS, RESERVE_SEED_FUSD, DEAD, MILESTONE, TOKEN_ARTIFACT };
