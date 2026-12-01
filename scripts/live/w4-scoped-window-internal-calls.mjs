// W4: what a window with allowed_targets = [A] admits (Diana testnet, dev account).
// A = LiveCaller, B = LiveCallee, TOKEN = TestToken (scripts/live/contracts/LiveGates.sol, deploy-live-contracts.mjs).
// Opens the scoped window (replacing any live one), then measures, in order:
//   via A: internal call to B; internal call to TOKEN; STATICCALL pqcKeyStatus; STATICCALL pqcVerify (key in calldata);
//          pqcKeyStatus + pqcVerify (key by reference); internal CREATE; internal native value to an unlisted EOA
//   direct: tx to B; tx to TOKEN; contract creation; native transfer to an unlisted EOA; tx to the 0x...0a01 precompile
//   value : native value to A inside the remaining max_value, then above it
// After every step: admitted?, status, gasUsed, and the window's remaining txs/value (does a refusal consume it?).
//   node scripts/live/w4-scoped-window-internal-calls.mjs [--keep]      (--keep: reuse a live window already scoped to [A])
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Interface } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { devAccount, liveAccount, guardChain, windowOf, windowSummary, openWindow, sendEvm, rpc, fees, record, show, RESULTS, sleep } from "./lib/live.mjs";
import { compileLive } from "./lib/compile.mjs";
import { asciiMessage } from "./lib/messages.mjs";

await guardChain();
const dev = devAccount();
const D = JSON.parse(readFileSync(join(RESULTS, "deployments.json"), "utf8"));
const A = D.LiveCaller.address, B = D.LiveCallee.address;
const TOKEN = "0x1B2D95655CD45671712377dC7EA601f4f6630146";
const EOA = liveAccount("unreg").evm; // an address we control, never listed
const built = compileLive();
const iA = new Interface(built.LiveCaller.abi), iB = new Interface(built.LiveCallee.abi);
const iT = new Interface(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
const MAX_VALUE = 3_000_000n; // 3 QOR

const out = { gate: "W4", A, B, TOKEN, unlistedEOA: EOA, steps: [] };
let w = await windowOf(dev.qor);
const scopedToA = w.live && w.allowed_targets.length === 1 && w.allowed_targets[0] === A.toLowerCase();
if (!(process.argv.includes("--keep") && scopedToA)) out.opened = await openWindow(dev, { blocks: 900, maxTxs: 25, maxValue: MAX_VALUE, allowedTargets: [A] });
out.windowAtStart = windowSummary(await windowOf(dev.qor));
console.log("window", JSON.stringify(out.windowAtStart));

const pings = async () => BigInt((await rpc("eth_call", [{ to: B, data: iB.encodeFunctionData("pings", []) }, "latest"])).result);
async function step(name, tx, extra = {}) {
  const r = await sendEvm(dev, tx, { label: name });
  await sleep(1000);
  const wa = windowSummary(await windowOf(dev.qor));
  const s = { name, to: r.to, value: r.value, calldataBytes: r.calldataBytes, admitted: r.admitted, error: r.error, status: r.status, gasUsed: r.gasUsed, estimate: r.estimate, gasLimit: r.gasLimit, windowCostUqor: r.windowCostUqor, tx: r.hash ?? r.signedHash, block: r.block, nonce: r.nonce, nonceAfter: r.nonceAfter, windowAfter: { remaining_txs: wa.remaining_txs, used_value: wa.used_value, remaining_value: wa.remaining_value }, ...extra };
  out.steps.push(s);
  console.log(`${name}: ${r.admitted ? `ADMITTED status ${r.status} gas ${r.gasUsed}` : `REFUSED ${r.error?.message?.slice(0, 160)}`} | window txs ${wa.remaining_txs} value ${wa.remaining_value}`);
  return s;
}

const m = asciiMessage(400, "W4");
const sig = ml_dsa87.sign(m, dev.pqc.secretKey, { extraEntropy: false });
const p0 = await pings();
await step("A -> B.ping() (internal CALL to unlisted contract)", { to: A, data: iA.encodeFunctionData("exec", [B, iB.encodeFunctionData("ping", []), 0]) });
out.steps.at(-1).bPingsBeforeAfter = [String(p0), String(await pings())];
await step("A -> TOKEN.mint(A,1) (internal CALL to unlisted token)", { to: A, data: iA.encodeFunctionData("exec", [TOKEN, iT.encodeFunctionData("mint", [A, 1n]), 0]) });
await step("A -> pqcKeyStatus 0x..0a02 (STATICCALL)", { to: A, data: iA.encodeFunctionData("keyStatus", [dev.evm]) });
await step("A -> pqcVerify 0x..0a01 (STATICCALL, key in calldata, 400 B msg)", { to: A, data: iA.encodeFunctionData("verify", [dev.pqc.publicKey, sig, m]) });
await step("A -> pqcKeyStatus + pqcVerify (key by reference, 400 B msg)", { to: A, data: iA.encodeFunctionData("verifyByRef", [dev.evm, sig, m]) });
await step("A -> CREATE LiveCallee (internal contract creation)", { to: A, data: iA.encodeFunctionData("deployChild", []) });
const eoa0 = BigInt((await rpc("eth_getBalance", [EOA, "latest"])).result);
await step("A -> 0.1 QOR to unlisted EOA (internal value transfer)", { to: A, value: 10n ** 17n, data: iA.encodeFunctionData("exec", [EOA, "0x", 10n ** 17n]) });
out.steps.at(-1).eoaWeiBeforeAfter = [String(eoa0), String(BigInt((await rpc("eth_getBalance", [EOA, "latest"])).result))];
await step("direct tx to B.ping() (unlisted contract)", { to: B, data: iB.encodeFunctionData("ping", []), gasLimit: 80_000n });
await step("direct tx to TOKEN.mint (unlisted token)", { to: TOKEN, data: iT.encodeFunctionData("mint", [dev.evm, 1n]), gasLimit: 90_000n });
await step("direct contract creation", { to: null, data: built.LiveCallee.bytecode, gasLimit: 200_000n });
await step("direct native transfer 0.01 QOR to unlisted EOA", { to: EOA, value: 10n ** 16n, gasLimit: 21_000n });
await step("direct tx to pqcVerify precompile 0x..0a01", { to: "0x0000000000000000000000000000000000000a01", data: "0x", gasLimit: 50_000n });
// value inside / over the remaining max_value
w = await windowOf(dev.qor);
const rem = BigInt(w.remaining_value);
const gl = 30_000n;
const inside = (rem * 10n ** 12n) / 2n; // half the remaining window value, in wei
await step(`native value to A inside max_value (${inside / 10n ** 12n} uqor of ${rem} remaining)`, { to: A, value: inside, gasLimit: gl });
w = await windowOf(dev.qor);
const rem2 = BigInt(w.remaining_value);
await step(`native value to A over max_value (${rem2 + 1n} uqor + fee vs ${rem2} remaining)`, { to: A, value: (rem2 + 1n) * 10n ** 12n, gasLimit: gl });
const fz = await fees();
await step(`native value to A just inside max_value (remaining - gasLimit*maxFee - 1 uqor)`, { to: A, value: rem2 * 10n ** 12n - gl * fz.maxFeePerGas - 10n ** 12n, gasLimit: gl, ...fz });
out.windowAtEnd = windowSummary(await windowOf(dev.qor));
out.aBalanceWei = String(BigInt((await rpc("eth_getBalance", [A, "latest"])).result));
show(out);
console.log("results ->", record("w4", out));
