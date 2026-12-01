// W5: closing the window takes effect immediately (Diana testnet, dev account).
//  1. open a small unscoped window; one tx is admitted (baseline)
//  2. sign, but do not send, two txs: H1 with the nonce that will be current right after the close, H2 with the next
//  3. close the window; at once send a freshly signed tx  -> must be refused
//  4. submit H1 (signed while logged in) via eth_sendRawTransaction and via the LCD (MsgEthereumTx) -> must be refused
//  5. re-open a window (this consumes H1's nonce), then submit H2 -> shows whether a tx signed in an earlier session
//     lands in a later one
//   node scripts/live/w5-close-stops-next-tx.mjs
import { devAccount, guardChain, windowOf, windowSummary, openWindow, closeWindow, sendEvm, signEvm, submitRaw, broadcastEvmViaLcd, nonceOf, fees, evmHeight, record, show, sleep } from "./lib/live.mjs";

await guardChain();
const dev = devAccount();
const out = { gate: "W5" };
out.open1 = await openWindow(dev, { blocks: 300, maxTxs: 5, maxValue: 2_000_000 });
out.baseline = await sendEvm(dev, { to: dev.evm, value: 0n, gasLimit: 21_000n }, { label: "baseline self-transfer" });
const n = await nonceOf(dev.evm);
const f = await fees();
const H1 = await signEvm(dev, { to: dev.evm, value: 1n, gasLimit: 21_000n, nonce: n + 1n, ...f });
const H2 = await signEvm(dev, { to: dev.evm, value: 2n, gasLimit: 21_000n, nonce: n + 2n, ...f });
out.held = { nonceNow: String(n), H1: { nonce: String(n + 1n), hash: H1.hash }, H2: { nonce: String(n + 2n), hash: H2.hash } };
out.close = await closeWindow(dev);
out.windowAfterClose = windowSummary(await windowOf(dev.qor));
out.evmHeightAtFreshAttempt = String(await evmHeight());
out.freshAfterClose = await sendEvm(dev, { to: dev.evm, value: 0n, gasLimit: 21_000n }, { label: "fresh tx right after close" });
out.H1viaRpc = await submitRaw(H1.raw);
await sleep(1500);
out.H1viaLcd = await broadcastEvmViaLcd(H1.raw, dev.evm, 21_000n, f.maxFeePerGas);
await sleep(3000);
out.nonceAfterRefusals = String(await nonceOf(dev.evm));
out.open2 = await openWindow(dev, { blocks: 300, maxTxs: 5, maxValue: 2_000_000 });
out.nonceAfterReopen = String(await nonceOf(dev.evm));
out.H1afterReopen = await submitRaw(H1.raw);
out.H2afterReopen = await submitRaw(H2.raw);
delete out.H2afterReopen.rawLogs; delete out.baseline._logs; delete out.freshAfterClose._logs;
out.windowEnd = windowSummary(await windowOf(dev.qor));
show(out);
console.log("results ->", record("w5", out));
