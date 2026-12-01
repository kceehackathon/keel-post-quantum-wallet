// Diana (testnet) account setup on the Cosmos lane: register the ML-DSA-87 key, open / close the EVM window.
// Uses the dev account in .env.local (scripts/dev-account.mjs). Testnet only: refuses any other chain id.
//
//   node scripts/diana-setup.mjs status
//   node scripts/diana-setup.mjs register            [--dry-run]   one-time, classical-only (bootstrap-exempt), with proof of possession
//   node scripts/diana-setup.mjs window [--blocks 2400] [--txs 10] [--value 10000000] [--targets 0xA,0xB] [--native-only] [--dry-run]
//   node scripts/diana-setup.mjs close                [--dry-run]
//   node scripts/diana-setup.mjs all                  register if needed, then open the default (unscoped) window
//
// --value is uqor (1 QOR = 1,000,000 uqor) and must cover, for every EVM tx in the window, value + gasLimit * maxFeePerGas.
// --targets refuses contract creation (documented), so deploy windows must be unscoped.
import {
  CHAIN_ID, REST, getAccount, fromB64, bytesEqual, getBalance, getPqcAccount, getWindow,
  msgRegisterPQCKeyV2, msgOpenEVMWindow, msgCloseEVMWindow, popSignBytes, mldsaSign,
  buildTx, feeFor, simulate, broadcast, waitTx, rest,
} from "./lib/qore-cosmos.mjs";
import { requireDevAccount } from "./lib/env.mjs";

const args = process.argv.slice(2);
const cmd = args[0] ?? "status";
const flag = (name, dflt) => { const i = args.indexOf(`--${name}`); return i < 0 ? dflt : args[i + 1]; };
const has = (name) => args.includes(`--${name}`);
const dryRun = has("dry-run");

const dev = requireDevAccount();

async function guardChain() {
  const r = await rest("/cosmos/base/tendermint/v1beta1/node_info");
  const net = r.json?.default_node_info?.network;
  if (net !== CHAIN_ID) throw new Error(`refusing: ${REST} is network ${net}, expected ${CHAIN_ID}`);
}

async function status() {
  const acc = await getAccount(dev.qor);
  const bal = await getBalance(dev.qor);
  const p = await getPqcAccount(dev.qor);
  const w = await getWindow(dev.qor);
  const s = {
    evm: dev.evm, qor: dev.qor,
    balance: bal.balances ?? bal,
    account: acc ? { number: String(acc.accountNumber), sequence: String(acc.sequence), pubKey: acc.pubKey?.["@type"] ?? null } : null,
    pqcRegistered: !!p.json?.account, pqc: p.json?.account ? { key_type: p.json.account.key_type, possession_proven: p.json.account.possession_proven, created_at_height: p.json.account.created_at_height } : null,
    pqcKeyMatchesLocal: p.json?.account ? bytesEqual(fromB64(p.json.account.public_key), dev.pqc.publicKey) : null,
    window: w?.found ? { live: w.live, remaining_txs: w.remaining_txs, remaining_blocks: w.remaining_blocks, remaining_value: w.remaining_value, allowed_targets: w.allowed_targets, native_only: w.native_only } : null,
  };
  console.log(JSON.stringify(s, null, 2));
  return s;
}

// Simulate, size gas (x1.3, as the SDK does for non-EVM messages; min 200k), sign for real, broadcast, wait.
async function send(label, messages, hybrid, gasFloor = 200_000) {
  const acc = await getAccount(dev.qor);
  if (!acc) throw new Error(`${dev.qor} is not on chain yet: fund it first (faucet at dashboard.qorechain.io/faucet, testnet)`);
  const base = { privateKey: dev.privateKey, pqc: hybrid ? dev.pqc : null, messages, sequence: acc.sequence, accountNumber: acc.accountNumber };
  const sim = await simulate(buildTx({ ...base, fee: feeFor(5_000_000) }).txBytes);
  if (sim.status !== 200) throw new Error(`${label}: simulation refused: ${JSON.stringify(sim.json).slice(0, 600)}`);
  const used = Number(sim.json.gas_info.gas_used);
  const gas = Math.max(gasFloor, Math.ceil(used * 1.3));
  const fee = feeFor(gas);
  console.log(`${label}: simulated gas ${used}, gas limit ${gas}, fee ${fee.amount[0].amount} uqor, sequence ${acc.sequence}`);
  if (dryRun) { console.log(`${label}: --dry-run, not broadcast`); return null; }
  const { txBytes } = buildTx({ ...base, fee });
  const b = await broadcast(txBytes);
  const tr = b.json?.tx_response;
  if (!tr || tr.code !== 0) throw new Error(`${label}: broadcast refused: ${JSON.stringify(b.json).slice(0, 600)}`);
  console.log(`${label}: broadcast ${tr.txhash}, waiting...`);
  const res = await waitTx(tr.txhash);
  if (res.code !== 0) throw new Error(`${label}: tx ${tr.txhash} failed code ${res.code} (${res.codespace}): ${res.raw_log}`);
  console.log(`${label}: committed at height ${res.height}, gas used ${res.gas_used}/${res.gas_wanted}, tx ${res.txhash}`);
  return res;
}

async function register() {
  const p = await getPqcAccount(dev.qor);
  if (p.json?.account) {
    const same = bytesEqual(fromB64(p.json.account.public_key), dev.pqc.publicKey);
    if (!same) throw new Error("a DIFFERENT PQC key is registered for this account; hybrid txs from the local key will be refused");
    console.log("register: already registered with the local key, nothing sent");
    return null;
  }
  const proof = mldsaSign(dev.pqc.secretKey, popSignBytes({ chainId: CHAIN_ID, account: dev.qor, publicKey: dev.pqc.publicKey }));
  const msg = msgRegisterPQCKeyV2({ sender: dev.qor, publicKey: dev.pqc.publicKey, ecdsaPubkey: dev.compressedPubkey, keyType: "hybrid", proofOfPossession: proof });
  return send("register", [msg], false, 600_000); // classical-only: the one bootstrap-exempt tx; docs use --gas 600000
}

async function openWindow() {
  const targets = (flag("targets", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const m = msgOpenEVMWindow({ sender: dev.qor, blocks: flag("blocks", "2400"), maxTxs: flag("txs", "10"), maxValue: flag("value", "10000000"), nativeOnly: has("native-only"), allowedTargets: targets });
  if (targets.length) console.log("note: a window with --targets refuses contract creation; use an unscoped window to deploy");
  const res = await send("window", [m], true);
  if (res) console.log(JSON.stringify(await getWindow(dev.qor), null, 2));
  return res;
}

await guardChain();
if (cmd === "status") await status();
else if (cmd === "register") await register();
else if (cmd === "window") await openWindow();
else if (cmd === "close") await send("close", [msgCloseEVMWindow({ sender: dev.qor })], true);
else if (cmd === "all") { await register(); await openWindow(); await status(); }
else { console.error("unknown command; see the header of this file"); process.exit(2); }
