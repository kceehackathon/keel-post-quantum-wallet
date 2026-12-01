// Deploy a compiled contract to Diana (testnet, EVM chain id 9800) with the dev account in .env.local.
//   node scripts/diana-deploy.mjs <ContractName> [--args '["arg1", 2]'] [--dry-run]
// Needs: `npx hardhat compile`, a registered PQC key and a live, UNSCOPED EVM window (scripts/diana-setup.mjs all).
// --dry-run only estimates (works without funds). Prints address, gas used and the window value the tx consumes.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, ContractFactory, formatUnits } from "ethers";
import { EVM_RPC, EVM_CHAIN_ID, getWindow, getPqcAccount } from "./lib/qore-cosmos.mjs";
import { requireDevAccount } from "./lib/env.mjs";

const args = process.argv.slice(2);
const name = args[0];
if (!name || name.startsWith("--")) { console.error("usage: node scripts/diana-deploy.mjs <ContractName> [--args JSON] [--dry-run]"); process.exit(2); }
const ai = args.indexOf("--args");
const ctorArgs = ai < 0 ? [] : JSON.parse(args[ai + 1]);
const dryRun = args.includes("--dry-run");

// find artifacts/**/<name>.json
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "artifacts", "contracts");
function find(dir) { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) { const r = find(p); if (r) return r; } else if (f === `${name}.json`) return p; } return null; }
const file = find(root);
if (!file) throw new Error(`artifact ${name}.json not found under artifacts/contracts (run npx hardhat compile)`);
const art = JSON.parse(readFileSync(file, "utf8"));
if (!art.bytecode || art.bytecode === "0x") throw new Error(`${name} is abstract or a library/interface without bytecode`);

const dev = requireDevAccount();
const provider = new JsonRpcProvider(EVM_RPC, undefined, { staticNetwork: true });
const net = await provider.getNetwork();
if (net.chainId !== EVM_CHAIN_ID) throw new Error(`refusing: chain id ${net.chainId}, expected ${EVM_CHAIN_ID} (Diana testnet)`);
const wallet = new Wallet(dev.privateKey, provider);

const factory = new ContractFactory(art.abi, art.bytecode, wallet);
const txReq = await factory.getDeployTransaction(...ctorArgs);
const est = await provider.estimateGas({ ...txReq, from: dev.evm });
const gasLimit = (est * 115n) / 100n + 10_000n; // tight: Diana reportedly bills >= 50% of the limit
const fd = await provider.getFeeData();
const maxFee = fd.maxFeePerGas ?? fd.gasPrice;
const windowCostUqor = (gasLimit * maxFee + 10n ** 12n - 1n) / 10n ** 12n; // wei -> uqor rounds up
console.log(`${name}: initcode ${(txReq.data.length - 2) / 2} bytes, estimateGas ${est}, gasLimit ${gasLimit}, maxFeePerGas ${formatUnits(maxFee, "gwei")} gwei`);
console.log(`window value this tx consumes: up to ${windowCostUqor} uqor (gasLimit x maxFeePerGas); max fee ${formatUnits(gasLimit * maxFee, 18)} QOR`);
if (dryRun) process.exit(0);

const pqc = await getPqcAccount(dev.qor);
if (!pqc.json?.account) throw new Error("no PQC key registered: run node scripts/diana-setup.mjs register");
const w = await getWindow(dev.qor);
if (!w?.found || !w.live) throw new Error("no live EVM window: run node scripts/diana-setup.mjs window");
if ((w.allowed_targets ?? []).length || w.native_only) throw new Error("the live window is scoped (allowed_targets/native_only), which refuses contract creation: open an unscoped one");
if (BigInt(w.remaining_txs) < 1n || BigInt(w.remaining_value || 0) < windowCostUqor) throw new Error(`window too small: remaining txs ${w.remaining_txs}, value ${w.remaining_value} uqor, need ${windowCostUqor}`);

const nonce = await provider.getTransactionCount(dev.evm, "pending"); // read AFTER the window opened (it advanced the nonce)
const contract = await factory.deploy(...ctorArgs, { gasLimit, maxFeePerGas: maxFee, maxPriorityFeePerGas: fd.maxPriorityFeePerGas ?? 0n, nonce });
const tx = contract.deploymentTransaction();
console.log(`tx ${tx.hash} (nonce ${nonce}), waiting...`);
const rc = await tx.wait();
const code = await provider.getCode(await contract.getAddress());
console.log(JSON.stringify({ contract: name, address: await contract.getAddress(), tx: tx.hash, block: rc.blockNumber, status: rc.status, gasUsed: String(rc.gasUsed), gasLimit: String(gasLimit), effectiveGasPriceGwei: formatUnits(rc.gasPrice, "gwei"), feeQOR: formatUnits(rc.gasUsed * rc.gasPrice, 18), runtimeCodeBytes: (code.length - 2) / 2 }, null, 2));
