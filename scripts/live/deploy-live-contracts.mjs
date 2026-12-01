// Deploy the live-gate test contracts (LiveCallee "B", LiveCaller "A", LivePqcHarness) from the dev account inside a
// live UNSCOPED window. Addresses go to scripts/live/results/deployments.json; already-deployed ones are skipped.
// Also checks that each runtime code holds the full 20-byte precompile addresses (organiser "Verified" check).
//   node scripts/live/deploy-live-contracts.mjs
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devAccount, guardChain, windowOf, windowSummary, sendEvm, rpc, record, show, RESULTS } from "./lib/live.mjs";
import { compileLive } from "./lib/compile.mjs";

await guardChain();
const dev = devAccount();
const w = await windowOf(dev.qor);
if (!w.found || !w.live || w.allowed_targets.length || w.native_only) throw new Error("need a live unscoped window: " + JSON.stringify(windowSummary(w)));
const built = compileLive();
const file = join(RESULTS, "deployments.json");
const dep = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const out = { window: windowSummary(w), deploys: {} };
for (const name of ["LiveCallee", "LiveCaller", "LivePqcHarness"]) {
  if (dep[name] && (await rpc("eth_getCode", [dep[name].address, "latest"])).result.length > 2) { out.deploys[name] = { skipped: dep[name].address }; continue; }
  const r = await sendEvm(dev, { to: null, data: built[name].bytecode }, { label: `deploy ${name}` });
  out.deploys[name] = r;
  if (r.status === 1) dep[name] = { address: r.contractAddress, tx: r.hash, block: r.block, gasUsed: r.gasUsed };
  writeFileSync(file, JSON.stringify(dep, null, 2));
}
for (const [name, d] of Object.entries(dep)) {
  const code = ((await rpc("eth_getCode", [d.address, "latest"])).result ?? "").toLowerCase();
  d.runtimeBytes = (code.length - 2) / 2;
  d.has20ByteVerify = code.includes("0000000000000000000000000000000000000a01");
  d.has20ByteKeyStatus = code.includes("0000000000000000000000000000000000000a02");
}
writeFileSync(file, JSON.stringify(dep, null, 2));
out.deployments = dep;
out.windowAfter = windowSummary(await windowOf(dev.qor));
show(out);
record("deploy-live-contracts", out);
