// W7: real gas of a pqcVerify-checked action inside a transaction (Diana testnet), with W14 (TSTORE/TLOAD in a tx).
// LivePqcHarness (scripts/live/contracts/LiveGates.sol, uses contracts/base/QorePQC.sol):
//   checkCalldata(pk, sig, m)        key in calldata
//   checkByRef(account, sig, m)      key read by reference from pqcKeyStatus (0x...0a02)
// ML-DSA-87 signatures by the dev account's registered key over ~400- and ~1,000-byte ASCII messages, deterministic
// and hedged. Then a tampered signature (must revert). Needs a live unscoped window with >= 12 txs; pass --open to
// open one (30 txs, 10 QOR, 1,200 blocks).
//   node scripts/live/w7-pqcverify-gas-in-tx.mjs [--open]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Interface, AbiCoder } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { devAccount, guardChain, windowOf, windowSummary, openWindow, sendEvm, estimate, rpc, record, show, RESULTS } from "./lib/live.mjs";
import { compileLive } from "./lib/compile.mjs";
import { asciiMessage } from "./lib/messages.mjs";

await guardChain();
const dev = devAccount();
const H = JSON.parse(readFileSync(join(RESULTS, "deployments.json"), "utf8")).LivePqcHarness.address;
const iface = new Interface(compileLive().LivePqcHarness.abi);
const out = { gate: "W7+W14", harness: H, rows: [], tampered: [], tstore: [] };
const tightArg = process.argv.includes("--tight");
let w = await windowOf(dev.qor);
if (process.argv.includes("--open") && (!w.live || BigInt(w.remaining_txs) < 12n || w.allowed_targets.length)) out.opened = await openWindow(dev, { blocks: 1200, maxTxs: 30, maxValue: 10_000_000 });
w = await windowOf(dev.qor);
out.windowBefore = windowSummary(w);
if (!w.live || BigInt(w.remaining_txs) < (tightArg ? 4n : 12n) || w.allowed_targets.length) throw new Error("need a live unscoped window with >= 12 txs (use --open)");

const checked = (logs) => { for (const l of logs ?? []) { try { const p = iface.parseLog(l); if (p?.name === "Checked") return { mode: Number(p.args[0]), msgLen: Number(p.args[1]), innerGas: Number(p.args[2]) }; } catch {} } return null; };
const msgs = { 400: asciiMessage(400, "W7-400"), 1000: asciiMessage(1000, "W7-1000") };
// --tight: gasLimit = eth_estimateGas exactly, to see consumption under the "billed >= 50% of gasLimit" floor
const tight = process.argv.includes("--tight");
out.tight = tight;
for (const len of [400, 1000]) for (const mode of tight ? ["hedged"] : ["deterministic", "hedged"]) for (const keyMode of ["calldata", "byRef"]) {
  const m = msgs[len];
  const sig = ml_dsa87.sign(m, dev.pqc.secretKey, mode === "deterministic" ? { extraEntropy: false } : {});
  const data = keyMode === "calldata" ? iface.encodeFunctionData("checkCalldata", [dev.pqc.publicKey, sig, m]) : iface.encodeFunctionData("checkByRef", [dev.evm, sig, m]);
  const tl = tight ? await estimate(dev.evm, { to: H, data }) : null;
  const r = await sendEvm(dev, { to: H, data, ...(tl?.ok ? { gasLimit: tl.gas } : {}) }, { label: `W7 ${len}B ${mode} ${keyMode}` });
  if (tl) r.estimate = String(tl.gas);
  const row = { len, mode, keyMode, calldataBytes: r.calldataBytes, estimate: r.estimate, gasLimit: r.gasLimit, gasUsed: r.gasUsed, status: r.status, tx: r.hash, block: r.block, feeQOR: r.feeQOR, windowCostUqor: r.windowCostUqor, event: checked(r._logs), admitted: r.admitted, error: r.error };
  out.rows.push(row);
  console.log(`${len}B ${mode} ${keyMode}: status ${row.status} gasUsed ${row.gasUsed} (est ${row.estimate}, inner ${row.event?.innerGas}) tx ${row.tx}`);
}
// tampered signature: must revert
for (const keyMode of tight ? [] : ["calldata", "byRef"]) {
  const m = msgs[1000];
  const sig = ml_dsa87.sign(m, dev.pqc.secretKey, { extraEntropy: false }); sig[200] ^= 0x01;
  const data = keyMode === "calldata" ? iface.encodeFunctionData("checkCalldata", [dev.pqc.publicKey, sig, m]) : iface.encodeFunctionData("checkByRef", [dev.evm, sig, m]);
  const e = await estimate(dev.evm, { to: H, data });
  const call = await rpc("eth_call", [{ from: dev.evm, to: H, data }, "latest"]);
  const r = await sendEvm(dev, { to: H, data, gasLimit: 500_000n }, { label: `W7 tampered ${keyMode}` });
  out.tampered.push({ keyMode, estimateGas: e.ok ? String(e.gas) : e.error, ethCall: call.error ?? call.result, status: r.status, gasUsed: r.gasUsed, gasLimit: r.gasLimit, tx: r.hash, block: r.block, feeQOR: r.feeQOR, admitted: r.admitted, error: r.error });
  console.log(`tampered ${keyMode}: status ${r.status} gasUsed ${r.gasUsed}/${r.gasLimit} tx ${r.hash}`);
}
// W14: TSTORE/TLOAD in a real tx; second tx must start from 0
const tIface = iface;
const tparse = (logs) => { for (const l of logs ?? []) { try { const p = tIface.parseLog(l); if (p?.name === "Transient") return p.args.map(String); } catch {} } return null; };
for (const [fn, v] of tight ? [] : [["tstoreRoundTrip", 42n], ["tstoreLeave", 77n], ["tstoreRoundTrip", 43n]]) {
  const r = await sendEvm(dev, { to: H, data: tIface.encodeFunctionData(fn, [v]) }, { label: `W14 ${fn}(${v})` });
  const st = { tAtStart: (await rpc("eth_call", [{ to: H, data: tIface.encodeFunctionData("tAtStart", []) }, "latest"])).result, tSeen: (await rpc("eth_call", [{ to: H, data: tIface.encodeFunctionData("tSeen", []) }, "latest"])).result };
  out.tstore.push({ fn, v: String(v), status: r.status, gasUsed: r.gasUsed, tx: r.hash, block: r.block, event_atStart_seen_afterClear: tparse(r._logs), storage: { tAtStart: BigInt(st.tAtStart).toString(), tSeen: BigInt(st.tSeen).toString() } });
  console.log(`W14 ${fn}(${v}): status ${r.status} event ${JSON.stringify(tparse(r._logs))} tx ${r.hash}`);
}
out.windowAfter = windowSummary(await windowOf(dev.qor));
show(out);
console.log("results ->", record("w7", out));
