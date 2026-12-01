// Live smoke test of the Keel M1 deployment on Diana (testnet, EVM 9800), using the dev account as a Keel user.
//
//   KEEL_ENV_FILE=<abs path of the env file> node scripts/deploy/smoke-diana.mjs [--dry-run]
//
// Steps (each tx hash, gasUsed and refusal text is recorded in deployments/diana-m1.smoke.json and appended to
// docs/LIVE_DEPLOYMENT.md):
//   0  runtime code of KeelAccounts contains the full 20-byte addresses of 0x..0a01 and 0x..0a02 (the "Verified" check)
//   1  [unscoped window] test-fUSD faucet mint to the dev account's deposit box
//   2  [window scoped to exactly manifest.windowTargets = [KeelAccounts]] open (strong-key signed), startSession
//   3  [unscoped window] ledger.flush(dev, fUSD): the box's tokens are credited
//   4  [scoped window] wallet-key send of 5 fUSD to a fresh address (claimable)            -> must succeed
//   5                  wallet-key withdraw to an unsaved address                           -> must be refused
//   6                  strong-key withdraw of 10 fUSD to a fresh address                   -> must succeed
//   7                  endSession                                                          -> must succeed
//   8                  wallet-key send again, session ended                                -> must be refused by the contract
//   9  close the window
// A refused step is first eth_call'ed (to read the contract's error), then broadcast with a small fixed gas limit so
// the refusal is also on chain (status 0). Diana TESTNET only.
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import * as live from "../live/lib/live.mjs";

const require = createRequire(import.meta.url);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME = process.env.KEEL_DEPLOYMENT || "diana-m1";
const MANIFEST = join(REPO, "deployments", `${NAME}.json`);
const OUT = join(REPO, "deployments", `${NAME}.smoke.json`);
const DOC = join(REPO, "docs", "LIVE_DEPLOYMENT.md");
const dryRun = process.argv.includes("--dry-run");
const U = 10n ** 6n;
const A01 = "0000000000000000000000000000000000000a01";
const A02 = "0000000000000000000000000000000000000a02";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const art = (name) => { const p = findArtifact(join(REPO, "artifacts", "contracts"), name); if (!p) throw new Error(`artifact ${name} missing (npx hardhat compile)`); return JSON.parse(readFileSync(p, "utf8")); };
function findArtifact(dir, name) {
  const { readdirSync, statSync } = require("node:fs");
  for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) { const r = findArtifact(p, name); if (r) return r; } else if (f === `${name}.json`) return p; }
  return null;
}

const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
if (m.chainId !== 9800) throw new Error(`refusing: manifest chain ${m.chainId}`);
await live.guardChain();
const dev = live.devAccount();
const provider = new ethers.JsonRpcProvider(live.qc.EVM_RPC, 9800, { staticNetwork: ethers.Network.from(9800), batchMaxCount: 1 });
const wallet = new ethers.Wallet(dev.privateKey, provider);
const ACC = new ethers.Contract(m.contracts.KeelAccounts, art("KeelAccounts").abi, wallet);
const LED = new ethers.Contract(m.contracts.KeelLedger, art("KeelLedger").abi, wallet);
const FAC = new ethers.Contract(m.contracts.DepositBoxFactory, art("DepositBoxFactory").abi, wallet);
const { compileDeployContracts } = require("./lib/compile.js");
const TOK = new ethers.Contract(m.tokens.fUSD.address, compileDeployContracts().KeelTestFUSD.abi, wallet);
const abis = ["KeelAccounts", "KeelPolicy", "KeelLedger", "ClaimDesk", "KeelRender"].map((n) => art(n).abi);
const { decodeRevert, revertData } = require("./lib/core.js");

const results = { at: new Date().toISOString(), manifest: "deployments/diana-m1.json", KeelAccounts: m.contracts.KeelAccounts, account: dev.evm, steps: [] };
const rec = (x) => { results.steps.push(x); console.log(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v))); };
const balStart = await provider.getBalance(dev.evm);

// ------------------------------------------------------------------ 0. precompile addresses in runtime code
const code = (await provider.getCode(m.contracts.KeelAccounts)).toLowerCase();
const has01 = code.includes(A01), has02 = code.includes(A02);
results.precompileCheck = { contract: "KeelAccounts", runtimeBytes: (code.length - 2) / 2, contains_0x0a01_20byte: has01, contains_0x0a02_20byte: has02, codeKeccak: ethers.keccak256(code) };
rec({ step: 0, what: "KeelAccounts runtime code contains the full 20-byte 0x...0a01 and 0x...0a02", result: has01 && has02 ? "PASS" : "FAIL", ...results.precompileCheck });
if (dryRun) { console.log("--dry-run: stopping after the read-only check"); process.exit(0); }

// ------------------------------------------------------------------ helpers
async function fees() { const fd = await provider.getFeeData(); return { maxFeePerGas: fd.maxFeePerGas, maxPriorityFeePerGas: fd.maxPriorityFeePerGas ?? 0n }; }
async function waitNonceAbove(n) { for (let i = 0; i < 40; i++) { if ((await provider.getTransactionCount(dev.evm, "pending")) > n) return; await sleep(1500); } }
async function window(label, targets, { txs = 8, value = 3_000_000 } = {}) {
  const before = await provider.getTransactionCount(dev.evm, "pending");
  const r = await live.openWindow(dev, { blocks: 1200, maxTxs: txs, maxValue: value, allowedTargets: targets });
  await waitNonceAbove(before);
  const w = await live.windowOf(dev.qor);
  rec({ step: label, what: `open window ${targets.length ? "scoped to " + JSON.stringify(targets) : "UNSCOPED"}`, result: r.result?.code === 0 ? "committed" : "FAILED", cosmosTx: r.broadcast?.txhash, height: r.result?.height, gasUsed: r.result?.gas_used, feeUqor: r.feeUqor, window: live.windowSummary(w) });
}
async function wait(hash) { for (let i = 0; i < 120; i++) { const rc = await provider.getTransactionReceipt(hash); if (rc) return rc; await sleep(1500); } throw new Error(`no receipt for ${hash}`); }

/** Strong-key signed calldata: render by eth_call, sign deterministically with the dev's registered ML-DSA-87 key. */
async function signed(fn, args, nonce) {
  const frag = ACC.interface.getFunction(fn);
  const idx = frag.inputs.findIndex((i) => i.baseType === "tuple");
  const deadlineBlock = BigInt(await provider.getBlockNumber()) + 300n;
  const a = [...args]; a[idx] = { nonce, deadlineBlock, sig: "0x" };
  const text = ethers.getBytes(await ACC.render(dev.evm, ACC.interface.encodeFunctionData(frag, a)));
  const sig = ml_dsa87.sign(text, dev.pqc.secretKey, { extraEntropy: false });
  if (!ml_dsa87.verify(sig, text, dev.pqc.publicKey)) throw new Error("signature does not verify off chain");
  a[idx] = { nonce, deadlineBlock, sig: ethers.hexlify(sig) };
  return { data: ACC.interface.encodeFunctionData(frag, a), text: new TextDecoder().decode(text) };
}

/** Send a tx that must succeed. PQC-checked calls use gasLimit = estimate (LIVE_GATES W7), others estimate x 1.15. */
async function ok(step, what, to, data, { pqc = false } = {}) {
  const est = await provider.estimateGas({ from: dev.evm, to, data });
  const gasLimit = pqc ? est : (est * 115n + 99n) / 100n;
  const nonce = await provider.getTransactionCount(dev.evm, "pending");
  const tx = await wallet.sendTransaction({ to, data, gasLimit, nonce, ...(await fees()) });
  const rc = await wait(tx.hash);
  const r = { step, what, expected: "success", result: rc.status === 1 ? "PASS (status 1)" : "FAIL (reverted)", tx: tx.hash, block: rc.blockNumber, gasUsed: rc.gasUsed, gasLimit, estimate: est, feeQOR: ethers.formatUnits(rc.gasUsed * rc.gasPrice, 18) };
  rec(r);
  if (rc.status !== 1) throw new Error(`${what} reverted: ${tx.hash}`);
  return rc;
}

/** Send a tx that must be refused: eth_call for the contract's error, then on chain with a fixed small gas limit. */
async function refused(step, what, to, data, expectError, gasLimit = 120_000n) {
  let reason = null, rd = null;
  try { await provider.call({ from: dev.evm, to, data }); } catch (e) { rd = revertData(e); reason = decodeRevert(rd, abis) ?? rd; }
  const nonce = await provider.getTransactionCount(dev.evm, "pending");
  let tx, rc, admitErr = null;
  try { tx = await wallet.sendTransaction({ to, data, gasLimit, nonce, ...(await fees()) }); rc = await wait(tx.hash); } catch (e) { admitErr = e?.shortMessage ?? String(e?.message ?? e).slice(0, 300); }
  const pass = reason && reason.startsWith(expectError) && (rc ? rc.status === 0 : true);
  rec({ step, what, expected: `refused with ${expectError}`, result: pass ? "PASS (refused)" : "FAIL", ethCallRevert: reason, revertData: rd, tx: tx?.hash ?? null, block: rc?.blockNumber, status: rc?.status, gasUsed: rc?.gasUsed, gasLimit, feeQOR: rc ? ethers.formatUnits(rc.gasUsed * rc.gasPrice, 18) : null, admissionError: admitErr });
  return pass;
}

// ------------------------------------------------------------------ 1. faucet to the deposit box (unscoped window)
const target = m.contracts.KeelAccounts.toLowerCase();
// diana-m1 listed [KeelAccounts]; from diana-m1b on the user window lists [KeelAccounts, ClaimDesk] (LIVE_DEPLOYMENT.md)
const okTargets = [JSON.stringify([target]), JSON.stringify([target, m.contracts.ClaimDesk.toLowerCase()])];
if (!okTargets.includes(JSON.stringify(m.windowTargets))) throw new Error("manifest windowTargets is not [KeelAccounts] or [KeelAccounts, ClaimDesk]");
const box = await FAC.boxOf(dev.evm);
results.box = box;
let failures = 0;
try {
  await window("1w", [], { txs: 4, value: 1_000_000 });
  await ok(1, `test-fUSD faucet: mint 100 fUSD to the deposit box ${box}`, TOK.target, TOK.interface.encodeFunctionData("mint", [box, 100n * U]));

  // ---------------------------------------------------------------- 2. open + session, in the user's scoped window
  await window("2w", m.windowTargets, { txs: 3, value: 1_500_000 });
  const opened = await ACC.isOpen(dev.evm);
  if (!opened) { const s = await signed("open", [ethers.ZeroHash, ethers.ZeroAddress, null], 1n); results.openText = s.text; await ok(2, "open Keel account (strong-key ML-DSA-87 signature verified on chain)", ACC.target, s.data, { pqc: true }); }
  else rec({ step: 2, what: "open", result: "already open (rerun)" });
  const until = BigInt(await provider.getBlockNumber()) + 1500n;
  const ss = await signed("startSession", [until, null], 2n);
  results.sessionText = ss.text;
  await ok("2b", `startSession until block ${until} (strong key)`, ACC.target, ss.data, { pqc: true });

  // ---------------------------------------------------------------- 3. flush (unscoped window: the ledger is not a user target)
  await window("3w", [], { txs: 2, value: 1_000_000 });
  await ok(3, "ledger.flush(dev, fUSD): credit the deposit box", LED.target, LED.interface.encodeFunctionData("flush", [dev.evm, 0]));
  rec({ step: "3r", what: "Keel balance after flush", amount: ethers.formatUnits((await LED.supplyOf(0, dev.evm)).amount, 6) + " fUSD" });

  // ---------------------------------------------------------------- 4-8. user actions in the scoped window
  await window("4w", m.windowTargets, { txs: 6, value: 1_500_000 });
  const fresh1 = ethers.Wallet.createRandom().address, fresh2 = ethers.Wallet.createRandom().address, fresh3 = ethers.Wallet.createRandom().address;
  results.freshAddresses = { send: fresh1, withdrawRefused: fresh2, withdrawStrong: fresh3 };
  const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };
  await ok(4, `wallet-key send 5 fUSD to fresh ${fresh1} (claimable)`, ACC.target, ACC.interface.encodeFunctionData("send", [fresh1, 0, 5n * U, 1, ethers.ZeroHash, EMPTY]));
  if (!(await refused(5, `wallet-key withdraw 5 fUSD to unsaved ${fresh2}`, ACC.target, ACC.interface.encodeFunctionData("withdraw", [fresh2, 0, 5n * U, 1, EMPTY]), "OutsideNeedsPayee"))) failures++;
  const w = await signed("withdraw", [fresh3, 0, 10n * U, 1, null], 3n);
  results.withdrawText = w.text;
  await ok(6, `strong-key withdraw 10 fUSD to fresh ${fresh3}`, ACC.target, w.data, { pqc: true });
  rec({ step: "6r", what: "token balance of the withdrawal recipient", amount: ethers.formatUnits(await TOK.balanceOf(fresh3), 6) + " fUSD" });
  await ok(7, "endSession (log out)", ACC.target, ACC.interface.encodeFunctionData("endSession", []));
  if (!(await refused(8, `wallet-key send 5 fUSD again, session ended`, ACC.target, ACC.interface.encodeFunctionData("send", [fresh1, 0, 5n * U, 1, ethers.ZeroHash, EMPTY]), "NoSession"))) failures++;
} finally {
  // ---------------------------------------------------------------- 9. close the window
  try {
    const c = await live.closeWindow(dev);
    rec({ step: 9, what: "close window", result: c.result?.code === 0 ? "committed" : "FAILED", cosmosTx: c.broadcast?.txhash, height: c.result?.height, feeUqor: c.feeUqor, window: live.windowSummary(await live.windowOf(dev.qor)) });
  } catch (e) { rec({ step: 9, what: "close window", result: "FAILED " + String(e.message).slice(0, 200) }); failures++; }
  const balEnd = await provider.getBalance(dev.evm);
  results.spentQOR = ethers.formatUnits(balStart - balEnd, 18);
  results.balanceEndQOR = ethers.formatUnits(balEnd, 18);
  results.failures = failures + results.steps.filter((s) => String(s.result ?? "").startsWith("FAIL")).length;
  const prev = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : [];
  prev.push(results);
  writeFileSync(OUT, JSON.stringify(prev, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  appendDoc(results);
  console.log(`smoke test: ${results.failures ? results.failures + " FAILURE(S)" : "all steps as expected"}; spent ${results.spentQOR} QOR`);
}

function appendDoc(r) {
  const s = (x) => (x === undefined || x === null ? "" : String(x));
  const short = (h) => (h ? `\`${h}\`` : "");
  const lines = [];
  lines.push("", `### Smoke test run ${r.at} (MEASURED)`, "", `Script: \`node scripts/deploy/smoke-diana.mjs\`. Raw record: \`deployments/diana-m1.smoke.json\`. Account: the dev account \`${r.account}\`, deposit box \`${r.box}\`.`, "");
  lines.push("| Step | What | Expected | Result | Tx | Block | gasUsed | Refusal (eth_call) |", "|---|---|---|---|---|---|---|---|");
  for (const x of r.steps) {
    if (x.step === 0) continue;
    if (String(x.step).endsWith("w") || x.step === 9) { lines.push(`| ${s(x.step)} | ${s(x.what)} | committed | ${s(x.result)} | ${short(x.cosmosTx)} (Cosmos) | ${s(x.height)} | ${s(x.gasUsed)} | |`); continue; }
    if (x.amount) { lines.push(`| ${s(x.step)} | ${s(x.what)} | | ${s(x.amount)} | | | | |`); continue; }
    lines.push(`| ${s(x.step)} | ${s(x.what)} | ${s(x.expected)} | ${s(x.result)} | ${short(x.tx)} | ${s(x.block)} | ${s(x.gasUsed)} | ${s(x.ethCallRevert)} |`);
  }
  const p = r.precompileCheck;
  lines.push("", `Precompile-address check (MEASURED, \`eth_getCode\` of KeelAccounts, ${p.runtimeBytes} bytes): full 20-byte \`0x${A01}\` ${p.contains_0x0a01_20byte ? "present" : "ABSENT"}, \`0x${A02}\` ${p.contains_0x0a02_20byte ? "present" : "ABSENT"}.`);
  lines.push(`Spent by this run: ${r.spentQOR} QOR (balance delta, MEASURED); balance after: ${r.balanceEndQOR} QOR. Failures: ${r.failures}.`);
  if (r.openText) lines.push("", "OPEN ACCOUNT text the strong key signed (from `KeelAccounts.render`):", "", "```", r.openText, "```");
  if (r.withdrawText) lines.push("", "WITHDRAW text the strong key signed:", "", "```", r.withdrawText, "```");
  appendFileSync(DOC, lines.join("\n") + "\n");
}
