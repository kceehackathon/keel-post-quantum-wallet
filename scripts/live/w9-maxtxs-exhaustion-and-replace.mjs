// W9: max_txs exhaustion and window replacement (Diana testnet, dev account).
//  X: unscoped, max_txs 2 -> tx1, tx2 admitted; tx3 refused (code/message via RPC and via LCD); window state
//  Y: opened while X is still in its block range (exhausted)  -> state, one tx admitted
//  Z: scoped to [A], opened while Y is live with txs left     -> state; a self-transfer (not in Z's targets) refused
//     and a tx to A admitted, which shows Z REPLACED Y rather than adding to it
//  then close.
//   node scripts/live/w9-maxtxs-exhaustion-and-replace.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { devAccount, guardChain, windowOf, windowSummary, openWindow, closeWindow, sendEvm, signEvm, submitRaw, broadcastEvmViaLcd, nonceOf, fees, record, show, RESULTS, sleep } from "./lib/live.mjs";

await guardChain();
const dev = devAccount();
const A = JSON.parse(readFileSync(join(RESULTS, "deployments.json"), "utf8")).LiveCaller.address;
const self = { to: dev.evm, value: 0n, gasLimit: 21_000n };
const strip = (r) => { const { _logs, ...x } = r; return x; };
const out = { gate: "W9", A };
out.openX = (await openWindow(dev, { blocks: 300, maxTxs: 2, maxValue: 1_000_000 })).result;
out.X = windowSummary(await windowOf(dev.qor));
out.tx1 = strip(await sendEvm(dev, self, { label: "X tx1" }));
out.tx2 = strip(await sendEvm(dev, self, { label: "X tx2" }));
out.XafterTwo = windowSummary(await windowOf(dev.qor));
const f = await fees();
const t3 = await signEvm(dev, { ...self, nonce: await nonceOf(dev.evm), ...f });
out.tx3viaRpc = await submitRaw(t3.raw);
await sleep(1500);
out.tx3viaLcd = await broadcastEvmViaLcd(t3.raw, dev.evm, 21_000n, f.maxFeePerGas);
await sleep(2000);
out.XafterRefusal = windowSummary(await windowOf(dev.qor));
out.openY = (await openWindow(dev, { blocks: 300, maxTxs: 3, maxValue: 1_000_000 })).result;
out.Y = windowSummary(await windowOf(dev.qor));
out.Ytx = strip(await sendEvm(dev, self, { label: "Y tx" }));
out.YafterTx = windowSummary(await windowOf(dev.qor));
out.openZ = (await openWindow(dev, { blocks: 300, maxTxs: 2, maxValue: 1_000_000, allowedTargets: [A] })).result;
out.Z = windowSummary(await windowOf(dev.qor));
{
  const fz = await fees();
  const s = await signEvm(dev, { ...self, nonce: await nonceOf(dev.evm), ...fz });
  out.ZselfTransfer = { viaRpc: await submitRaw(s.raw) };
  await sleep(1500);
  out.ZselfTransfer.viaLcd = await broadcastEvmViaLcd(s.raw, dev.evm, 21_000n, fz.maxFeePerGas); // code/codespace of a scope refusal
  await sleep(2000);
}
out.ZtoA = strip(await sendEvm(dev, { to: A, value: 1n, gasLimit: 30_000n }, { label: "Z tx to A" }));
out.ZafterTx = windowSummary(await windowOf(dev.qor));
out.close = (await closeWindow(dev)).result;
out.final = windowSummary(await windowOf(dev.qor));
show(out);
console.log("results ->", record("w9", out));
