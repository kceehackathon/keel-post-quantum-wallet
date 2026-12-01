// Create the Diana dev account ONCE: a classical eth_secp256k1 key and an independent ML-DSA-87 seed, stored in .env.local.
// If .env.local already holds an account it is reused and nothing is generated. Secrets are never printed.
// Usage: node scripts/dev-account.mjs            (prints qor1/0x addresses, balance, PQC key and window status)
import { writeFileSync, existsSync, readFileSync, appendFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { hexlify, keccak256 } from "ethers";
import { accountFromKeys, getBalance, getAccount, getPqcAccount, getWindow, EVM_RPC } from "./lib/qore-cosmos.mjs";
import { ENV_PATH, loadEnvLocal } from "./lib/env.mjs";

const repo = join(dirname(ENV_PATH));
// 1. make sure .env.local is git-ignored before anything secret is written
const gi = join(repo, ".gitignore");
let ignored = false;
try { execSync("git check-ignore -q .env.local", { cwd: repo, stdio: "ignore" }); ignored = true; } catch { ignored = false; }
if (!ignored) {
  appendFileSync(gi, (existsSync(gi) && !readFileSync(gi, "utf8").endsWith("\n") ? "\n" : "") + ".env.local\n");
  console.log("added .env.local to .gitignore");
}

// 2. create only if missing
let env = loadEnvLocal();
if (env?.DIANA_PRIVATE_KEY && env?.DIANA_MLDSA_SEED) {
  console.log("dev account: existing (.env.local), nothing generated");
} else {
  if (existsSync(ENV_PATH)) throw new Error(".env.local exists but lacks DIANA_PRIVATE_KEY/DIANA_MLDSA_SEED; fix it by hand, refusing to overwrite");
  let pk; do { pk = hexlify(randomBytes(32)); } while (BigInt(pk) === 0n || BigInt(pk) >= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n);
  const seed = hexlify(randomBytes(32)); // independent of the classical key, as the official SDK requires since 0.13.0
  writeFileSync(ENV_PATH, [
    "# Diana TESTNET dev account. Secrets. Never commit, never use on mainnet.",
    `DIANA_PRIVATE_KEY=${pk}`,
    `DIANA_MLDSA_SEED=${seed}`,
    "",
  ].join("\n"), { mode: 0o600 });
  console.log("dev account: generated and written to .env.local");
  env = loadEnvLocal();
}

const acct = accountFromKeys(env.DIANA_PRIVATE_KEY, env.DIANA_MLDSA_SEED);
console.log(`EVM address     : ${acct.evm}`);
console.log(`native address  : ${acct.qor}`);
console.log(`ML-DSA-87 pubkey: ${acct.pqc.publicKey.length} bytes, keccak256 ${keccak256(acct.pqc.publicKey).slice(0, 18)}...`);

// 3. read-only status
const bal = await getBalance(acct.qor);
const evmBal = await (await fetch(EVM_RPC, { method: "POST", headers: { "content-type": "application/json", "user-agent": "generic-client/1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [acct.evm, "latest"] }) })).json();
console.log(`bank balance    : ${JSON.stringify(bal.balances ?? bal)}`);
console.log(`EVM balance     : ${BigInt(evmBal.result ?? 0)} wei`);
const a = await getAccount(acct.qor);
console.log(`auth account    : ${a ? `number ${a.accountNumber}, sequence ${a.sequence}, pubkey ${a.pubKey ? a.pubKey["@type"] : "not yet set"}` : "not on chain yet (fund it from the faucet)"}`);
const p = await getPqcAccount(acct.qor);
console.log(`PQC key         : ${p.status === 200 && p.json?.account ? `registered (${p.json.account.algorithm_name ?? p.json.account.algorithm_id}, possession_proven=${p.json.account.possession_proven})` : "not registered"}`);
const w = await getWindow(acct.qor);
console.log(`EVM window      : ${w?.found ? `live=${w.live} remaining txs ${w.remaining_txs}, blocks ${w.remaining_blocks}, value ${w.remaining_value} uqor` : "none"}`);
