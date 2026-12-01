// Read-only probe of the Diana PQC precompiles. No transactions, no keys of anyone else, no sign-in.
// Requests sent: eth_chainId and eth_blockNumber (to report the block), and eth_call only for the three checks:
//   1. a freshly generated ML-DSA-87 signature through pqcVerify            (expect true)
//   2. the same signature with one bit flipped                              (expect false)
//   3. pqcKeyStatus for a freshly generated, never-registered address       (expect registered = false)
// The key pair is generated in memory for this run and discarded; nothing secret is printed or saved.
// Usage: node scripts/probe-diana.mjs [--out docs/DIANA_PROBE.md]     (env DIANA_RPC overrides the endpoint)
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { Interface, Wallet } from "ethers";

const require = createRequire(import.meta.url);
const sdk = require("../sdk");

const RPC = process.env.DIANA_RPC ?? "https://evm-testnet.qore.host";
const EXPECTED_CHAIN_ID = 9800n;
const A01 = "0x0000000000000000000000000000000000000a01";
const A02 = "0x0000000000000000000000000000000000000a02";
const iface = new Interface([
  "function pqcVerify(bytes,bytes,bytes) view returns (bool)",
  "function pqcKeyStatus(address) view returns (bool,uint8,bytes,bool)",
]);

let nextId = 0;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status}, non-JSON answer: ${text.slice(0, 200)}`); }
  if (j.error) throw Object.assign(new Error(j.error.message ?? "RPC error"), { rpcError: j.error });
  return j.result;
}
// eth_call with a generous gas limit: the node enforces the calldata floor (about 313k for a 7.5 KB call)
const ethCall = (to, data, block) => rpc("eth_call", [{ to, data, gas: "0x1c9c380" }, block]);

function describeBool(ret) {
  if (ret === "0x") return "EMPTY (0 bytes)";
  const n = (ret.length - 2) / 2;
  if (n !== 32) return `${n} bytes`;
  const v = BigInt(ret);
  return v === 1n ? "true" : v === 0n ? "false" : `non-bool word ${ret}`;
}

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outFile = outIdx > 0 ? process.argv[outIdx + 1] : null;

  const chainId = BigInt(await rpc("eth_chainId", []));
  if (chainId !== EXPECTED_CHAIN_ID) throw new Error(`endpoint reports chain id ${chainId}, expected ${EXPECTED_CHAIN_ID}; refusing to probe`);
  const block = BigInt(await rpc("eth_blockNumber", []));
  const tag = "0x" + block.toString(16); // every eth_call below is pinned to this block

  // fresh material: a new key and a message in the product's own format, for chain 9800
  const kp = sdk.keygen();
  const account = Wallet.createRandom().address;
  const msg = sdk.encodeMessage({
    chainId, verifyingContract: Wallet.createRandom().address, account, actionType: sdk.actionType("PROBE"),
    payloadHash: "0x" + "01".repeat(32),
    nonce: 0n, deadlineBlock: 2n ** 64n - 1n,
  });
  const sig = sdk.sign(msg, kp.secretKey); // hedged
  if (!sdk.verify(sig, msg, kp.publicKey)) throw new Error("local self-check failed");
  const bad = sig.slice(); bad[100] ^= 1;
  const enc = (s) => iface.encodeFunctionData("pqcVerify", [sdk.hex(kp.publicKey), sdk.hex(s), sdk.hex(msg)]);

  const rows = [];
  const retValid = await ethCall(A01, enc(sig), tag);
  rows.push({ id: "V1", what: "fresh hedged ML-DSA-87 signature, 187-byte product message", expect: "true", got: describeBool(retValid), raw: retValid });
  const retBad = await ethCall(A01, enc(bad), tag);
  rows.push({ id: "V2", what: "same signature, one bit flipped", expect: "false", got: describeBool(retBad), raw: retBad });
  const retKs = await ethCall(A02, iface.encodeFunctionData("pqcKeyStatus", [account]), tag);
  const [registered, alg, pk, proven] = iface.decodeFunctionResult("pqcKeyStatus", retKs);
  rows.push({
    id: "K1", what: "pqcKeyStatus of a fresh, never-registered address", expect: "registered=false",
    got: `registered=${registered}, algorithmId=${alg}, pubkey ${pk === "0x" ? "empty" : "present"}, possessionProven=${proven}; ${(retKs.length - 2) / 2} bytes`, raw: retKs,
  });

  const pass = rows[0].got === "true" && rows[1].got === "false" && registered === false;
  const lines = [
    "# Diana probe: pqcVerify and pqcKeyStatus (read-only)",
    "",
    `- Endpoint: ${RPC}`,
    `- Chain id: ${chainId}`,
    `- Block: ${block} (every eth_call pinned to it)`,
    `- Run at (UTC): ${new Date().toISOString()}`,
    "- Requests: eth_chainId, eth_blockNumber, 3 x eth_call. No transactions were sent.",
    `- Calldata: pqcVerify ${(enc(sig).length - 2) / 2} bytes (pubkey ${kp.publicKey.length}, signature ${sig.length}, message ${msg.length})`,
    "",
    "| id | check | expected | observed |",
    "|----|-------|----------|----------|",
    ...rows.map((r) => `| ${r.id} | ${r.what} | ${r.expect} | ${r.got} |`),
    "",
    `Result: ${pass ? "all three checks matched the expectation" : "AT LEAST ONE CHECK DID NOT MATCH THE EXPECTATION"}.`,
    "",
    "Reproduce: `npm run probe:diana` (needs network access to the RPC; the key pair is generated fresh each run).",
    "",
  ];
  const text = lines.join("\n");
  console.log(text);
  if (outFile) writeFileSync(outFile, text);
  if (!pass) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`probe-diana: could not complete (${e.cause?.code ?? e.name}: ${e.message}). RPC ${RPC} unreachable or refused; nothing was written.`);
  process.exitCode = 2;
});
