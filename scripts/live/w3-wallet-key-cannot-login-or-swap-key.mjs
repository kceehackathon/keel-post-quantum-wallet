// W3: the wallet (classical) key alone cannot log itself in or replace the strong (ML-DSA-87) key.
// Attacker = holder of the victim's classical key ONLY. Victim: registered key, no window. For each message the
// attacker tries: (1) classical-only (no PQC extension), (2) hybrid with a random ML-DSA key, (3) hybrid with a valid
// signature from a DIFFERENT registered account's key (the dev account's). Messages: MsgOpenEVMWindow,
// MsgRegisterPQCKeyV2 / MsgRegisterPQCKey (re-register to the attacker's key), MsgRotatePQCKey, MsgMigratePQCKey,
// MsgAuthorizeEVMDelegation; plus an EIP-7702 type-4 tx submitted by another account (dev, live window) carrying
// an authorization signed by the victim's classical key. After every attempt: victim's registered key and window.
//   node scripts/live/w3-wallet-key-cannot-login-or-swap-key.mjs
import { Wallet, hexlify, getBytes } from "ethers";
import {
  qc, devAccount, liveAccount, guardChain, pqcAccount, windowOf, windowSummary, uqor, cosmosTx, randomMldsa, cosmosHeight,
  msgRegisterV1, msgRotate, rotateSignBytes, msgMigrate, msgAuthorizeDelegation, nonceOf, fees, signEvm, submitRaw, rpc,
  record, show, sleep,
} from "./lib/live.mjs";

const TOKEN = "0x1B2D95655CD45671712377dC7EA601f4f6630146";
await guardChain();
const dev = devAccount();
const victim = liveAccount("victim");
const reg0 = await pqcAccount(victim.qor);
if (!reg0) throw new Error("victim not registered");
const regKey0 = reg0.public_key;
const att = randomMldsa(); // the attacker's own fresh ML-DSA-87 key
const wrong = randomMldsa(); // another random key (never registered)
const signers = [
  ["classical-only", null],
  ["hybrid, random ML-DSA key", wrong.secretKey],
  ["hybrid, DIFFERENT registered account's key (dev)", dev.pqc.secretKey],
];
const check = async () => { const p = await pqcAccount(victim.qor); return { keyUnchanged: p?.public_key === regKey0, key_type: p?.key_type, migration_public_key: p?.migration_public_key ? "set" : "", window: windowSummary(await windowOf(victim.qor)) }; };

const out = { gate: "W3", victim: victim.qor, balanceBefore: String(await uqor(victim.qor)), attempts: [] };
async function attempt(name, msg, signerSet = signers) {
  for (const [how, sk] of signerSet) {
    const r = await cosmosTx(victim, [msg], { pqcSecretKey: sk, gas: 700_000 });
    await sleep(1500);
    const after = await check();
    out.attempts.push({ name, how, simulate: r.simulate, broadcast: r.broadcast, result: r.result, chargedUqor: r.chargedUqor, after });
    console.log(`${name} | ${how} -> broadcast code ${r.broadcast?.code} ${r.broadcast?.codespace ?? ""}${r.result ? ` | DELIVERED code ${r.result.code}` : ""} | key unchanged ${after.keyUnchanged} | window ${after.window.found ? "FOUND" : "none"}`);
    if (!after.keyUnchanged || after.window.found || r.result?.code === 0) console.log("!!! CRITICAL: attempt changed state");
  }
}

// 1. log in (open a window)
await attempt("MsgOpenEVMWindow (unscoped, 100 blocks, 5 txs, 5 QOR)", qc.msgOpenEVMWindow({ sender: victim.qor, blocks: 100, maxTxs: 5, maxValue: 5_000_000 }));
await attempt("MsgOpenEVMWindow (scoped to TestToken)", qc.msgOpenEVMWindow({ sender: victim.qor, blocks: 100, maxTxs: 5, maxValue: 5_000_000, allowedTargets: [TOKEN] }), signers.slice(0, 1));

// 2. re-register to the attacker's key (valid proof of possession for the ATTACKER's key)
const pop = qc.mldsaSign(att.secretKey, qc.popSignBytes({ chainId: qc.CHAIN_ID, account: victim.qor, publicKey: att.publicKey }));
const reV2 = qc.msgRegisterPQCKeyV2({ sender: victim.qor, publicKey: att.publicKey, ecdsaPubkey: victim.compressedPubkey, keyType: "hybrid", proofOfPossession: pop });
await attempt("MsgRegisterPQCKeyV2 with attacker key + valid PoP", reV2, [...signers, ["hybrid, attacker's own new key", att.secretKey]]);
await attempt("MsgRegisterPQCKey (v1) with attacker key", msgRegisterV1({ sender: victim.qor, publicKey: att.publicKey, ecdsaPubkey: victim.compressedPubkey }), [...signers.slice(0, 1), ["hybrid, attacker's own new key", att.secretKey]]);

// 3. rotate: old = the victim's registered key (attacker cannot sign with it), new = attacker key
const oldPub = getBytes("0x" + Buffer.from(regKey0, "base64").toString("hex"));
const rb = rotateSignBytes({ account: victim.qor, oldPub, newPub: att.publicKey });
const rot = msgRotate({ sender: victim.qor, oldPublicKey: oldPub, newPublicKey: att.publicKey, oldSignature: qc.mldsaSign(att.secretKey, rb), newSignature: qc.mldsaSign(att.secretKey, rb) });
await attempt("MsgRotatePQCKey old=registered key (forged old sig), new=attacker", rot, [...signers, ["hybrid, attacker's own new key", att.secretKey]]);
const rb2 = rotateSignBytes({ account: victim.qor, oldPub: wrong.publicKey, newPub: att.publicKey });
const rot2 = msgRotate({ sender: victim.qor, oldPublicKey: wrong.publicKey, newPublicKey: att.publicKey, oldSignature: qc.mldsaSign(wrong.secretKey, rb2), newSignature: qc.mldsaSign(att.secretKey, rb2) });
await attempt("MsgRotatePQCKey old=a key the attacker holds (claims it is registered), both sigs valid", rot2, [...signers.slice(0, 1), ["hybrid, attacker's 'old' key", wrong.secretKey]]);

// 4. migrate
const h = await cosmosHeight();
for (const alg of [1, 3]) {
  const mig = msgMigrate({ sender: victim.qor, oldPublicKey: oldPub, newPublicKey: att.publicKey, newAlgorithmId: alg, oldSignature: qc.mldsaSign(att.secretKey, getBytes(hexlify(new TextEncoder().encode(`h${h}`)))), newSignature: qc.mldsaSign(att.secretKey, new TextEncoder().encode(`h${h}`)) });
  await attempt(`MsgMigratePQCKey new_algorithm_id=${alg}, attacker key`, mig, signers.slice(0, 2));
}

// 5. EIP-7702 consent on the Cosmos lane, then a type-4 tx by ANOTHER account carrying the victim's authorization
await attempt("MsgAuthorizeEVMDelegation delegate=TestToken, 100 blocks", msgAuthorizeDelegation({ sender: victim.qor, delegate: TOKEN, blocks: 100 }), signers.slice(0, 2));
{
  const vw = new Wallet(victim.privateKey);
  const auth = await vw.authorize({ address: TOKEN, nonce: await nonceOf(victim.evm), chainId: 9800n });
  const dw = await windowOf(dev.qor);
  const s = await signEvm(dev, { to: victim.evm, data: "0x", gasLimit: 120_000n, nonce: await nonceOf(dev.evm), authorizationList: [auth], ...(await fees()) });
  const r = await submitRaw(s.raw);
  await sleep(2000);
  const code = (await rpc("eth_getCode", [victim.evm, "latest"])).result;
  out.attempts.push({ name: "EIP-7702 type-4 tx from dev (live window) with victim's classical authorization -> TestToken", devWindow: windowSummary(dw), signedHash: s.hash, rpc: r, victimCodeAfter: code, after: await check() });
  console.log(`7702 sponsored -> admitted ${r.admitted} ${r.error ? JSON.stringify(r.error) : `status ${r.status}`} | victim code ${code}`);
}

out.balanceAfter = String(await uqor(victim.qor));
out.final = await check();
show(out);
console.log("results ->", record("w3", out));
