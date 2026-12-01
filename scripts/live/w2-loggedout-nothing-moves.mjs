// W2 (+W6): logged out means nothing moves. The "victim" account has a registered ML-DSA-87 key and NO window.
// Every attempt below is signed with the victim's CORRECT classical (ECDSA) key only, as a thief holding it would.
//   EVM lane (eth_sendRawTransaction): plain transfer, contract call (TestToken.mint), contract creation.
//   Same EVM txs wrapped as a Cosmos MsgEthereumTx and broadcast through the LCD (the other submission route).
//   Cosmos lane: MsgSend classical-only; MsgSend hybrid with a random ML-DSA key; positive control with the right key.
//   Control: an unregistered funded account ("unreg") sends the same EVM transfer.
// Records error codes/messages, nonce and balance before/after (anything charged?).
//   node scripts/live/w2-loggedout-nothing-moves.mjs
import { Interface } from "ethers";
import {
  devAccount, liveAccount, guardChain, windowOf, windowSummary, pqcAccount, uqor, weiOf, nonceOf, fees, signEvm, submitRaw,
  broadcastEvmViaLcd, cosmosTx, msgSend, randomMldsa, record, show, rest, sleep,
} from "./lib/live.mjs";
import { compileLive } from "./lib/compile.mjs";

const TOKEN = "0x1B2D95655CD45671712377dC7EA601f4f6630146"; // TestToken from the U3 deploy
await guardChain();
const dev = devAccount();
const victim = liveAccount("victim");
const unreg = liveAccount("unreg");
if (!(await pqcAccount(victim.qor))) throw new Error("victim not registered: run setup-accounts.mjs");
const w0 = await windowOf(victim.qor);
if (w0.found && w0.live) throw new Error("victim has a live window; this gate needs none");

const state = async (a) => ({ uqor: String(await uqor(a.qor)), wei: String(await weiOf(a.evm)), nonce: String(await nonceOf(a.evm)), window: windowSummary(await windowOf(a.qor)) });
const out = { gate: "W2", victim: { evm: victim.evm, qor: victim.qor }, before: await state(victim), attempts: [] };

const f = await fees();
const mint = new Interface(["function mint(address,uint256)"]).encodeFunctionData("mint", [victim.evm, 1n]);
const callee = compileLive().LiveCallee.bytecode;
const cases = [
  { name: "EVM plain transfer 0.01 QOR to dev", tx: { to: dev.evm, value: 10n ** 16n, gasLimit: 21_000n } },
  { name: "EVM contract call TestToken.mint(victim,1)", tx: { to: TOKEN, data: mint, gasLimit: 80_000n } },
  { name: "EVM contract creation (LiveCallee)", tx: { to: null, data: callee, gasLimit: 200_000n } },
];
for (const c of cases) {
  const nonce = await nonceOf(victim.evm);
  const s = await signEvm(victim, { ...c.tx, nonce, ...f });
  const rpcRes = await submitRaw(s.raw, { wait: true });
  await sleep(2000);
  const lcdRes = rpcRes.admitted ? { skipped: "already admitted via RPC" } : await broadcastEvmViaLcd(s.raw, victim.evm, c.tx.gasLimit, f.maxFeePerGas);
  await sleep(3000);
  out.attempts.push({ lane: "evm", name: c.name, signedHash: s.hash, nonce: String(nonce), viaEthSendRawTransaction: rpcRes, viaLcdMsgEthereumTx: lcdRes, nonceAfter: String(await nonceOf(victim.evm)) });
}

// Cosmos lane: the thief's other way to move native QOR.
out.attempts.push({ lane: "cosmos", name: "MsgSend 0.01 QOR classical-only (no PQC extension)", r: await cosmosTx(victim, [msgSend({ from: victim.qor, to: dev.qor, amount: 10_000 })], { pqcSecretKey: null, gas: 300_000 }) });
out.attempts.push({ lane: "cosmos", name: "MsgSend 0.01 QOR hybrid with a random (unregistered) ML-DSA key", r: await cosmosTx(victim, [msgSend({ from: victim.qor, to: dev.qor, amount: 10_000 })], { pqcSecretKey: randomMldsa().secretKey, gas: 300_000 }) });
out.attempts.push({ lane: "cosmos", name: "MsgSend 0.01 QOR hybrid with a DIFFERENT registered account's key (dev)", r: await cosmosTx(victim, [msgSend({ from: victim.qor, to: dev.qor, amount: 10_000 })], { pqcSecretKey: dev.pqc.secretKey, gas: 300_000 }) });
if (process.argv.includes("--control")) out.attempts.push({ lane: "cosmos", name: "CONTROL MsgSend 1 uqor hybrid with the victim's own registered key", r: await cosmosTx(victim, [msgSend({ from: victim.qor, to: dev.qor, amount: 1 })], { pqcSecretKey: victim.pqc.secretKey }) });

// Control: unregistered account, EVM transfer.
{
  const nonce = await nonceOf(unreg.evm); const before = await state(unreg);
  const s = await signEvm(unreg, { to: dev.evm, value: 10n ** 15n, gasLimit: 21_000n, nonce, ...f });
  out.unregControl = { before, rpc: await submitRaw(s.raw) };
  // and the Cosmos lane, classical-only (an account with no PQC key has nothing to be hybrid with)
  if (process.argv.includes("--control")) out.unregControl.cosmosClassicalSend = await cosmosTx(unreg, [msgSend({ from: unreg.qor, to: dev.qor, amount: 1000 })], { pqcSecretKey: null, gas: 300_000 });
  out.unregControl.after = await state(unreg);
}

await sleep(3000);
out.after = await state(victim);
out.victimPqcAfter = (({ key_type, possession_proven, created_at_height }) => ({ key_type, possession_proven, created_at_height }))(await pqcAccount(victim.qor));
show(out);
console.log("results ->", record("w2", out));
