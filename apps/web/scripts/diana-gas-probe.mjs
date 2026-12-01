// Gas and session budget of every M1 action on QoreChain Diana (TESTNET), measured once each through the SDK's own
// KeelClient (its per-call gas policy: Approver-signed = estimate, everyday = estimate x 1.15), the real Approver core
// (DirectTransport, auto-confirm: a script, not a person) and the in-page session provider against the real LCD.
//
//   KEEL_ENV_FILE=<abs path> node scripts/diana-gas-probe.mjs
//
// A throwaway account "gasprobe" (key in the git-ignored .env.live) is funded by the fee faucet helper, registers,
// opens, logs in, gets test fUSD (credited by one keeper pass), then runs each action once. Writes docs/diana-gas.json.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, JsonRpcProvider, Wallet, keccak256, hexlify, randomBytes, getBytes, formatUnits } from "ethers";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WEB, "../..");
const require = createRequire(import.meta.url);
const sdk = require(resolve(REPO, "sdk/keel/index.js"));
const ap = require(resolve(REPO, "sdk/keel/approver/index.js"));
const url = (p) => new URL("file:///" + resolve(REPO, p).replace(/\\/g, "/")).href;
const { createInpageProvider } = await import(url("sdk/keel/session/inpage.mjs"));
const klib = await import(url("scripts/keeper/lib.mjs"));
const faucet = await import(url("scripts/keeper/faucet.mjs"));
const keeper = await import(url("scripts/keeper/keeper.mjs"));
const log = (...a) => console.log("[gas]", ...a);

await klib.guard();
const NET = process.env.KEEL_DEPLOYMENT || "diana-m4";
const mjson = klib.loadManifest(NET);
const manifest = sdk.deployments.parseManifest(mjson);
const g = klib.live.liveAccount("gasprobe");
const envLive = Object.fromEntries(readFileSync(klib.live.LIVE_ENV, "utf8").split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const seedHex = envLive.LIVE_GASPROBE_SEED;
const provider = new JsonRpcProvider(klib.live.qc.EVM_RPC, 9800, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
const wallet = new Wallet(g.privateKey, provider);
const U = 10n ** 6n;

// fund + register (the account's first tx)
if (!(await klib.live.getAccount(g.qor))) await faucet.fundQor(g.evm, 1.2);
if (!(await klib.live.pqcAccount(g.qor))) { const r = await klib.live.register(g); log("registered", r.broadcast?.txhash, r.result?.code); }

const seeds = new ap.core.SeedHolder({ idleMs: 3_600_000 });
const pk = sdk.pqkey.publicKeyOf(getBytes(seedHex));
let sheet = null;
const core = ap.core.createApprover({ manifest, account: g.evm, publicKey: pk, rpcs: [provider], seeds, confirm: async () => true, sheet: () => sheet });
const reseed = () => { if (!seeds.unlocked) seeds.set(getBytes(seedHex)); };
const approver = { request: async (f) => { reseed(); return new ap.protocol.DirectTransport(core).request(f); } };
const session = createInpageProvider({ withPrivateKey: async (_a, fn) => fn(g.privateKey), lcd: klib.live.qc.REST });
const client = new sdk.client.KeelClient({ manifest, provider, wallet, approver, session });
const sent = [];
client.onSent = (r) => sent.push({ ...r, label: current });
let current = "";
const rows = [];
async function act(label, fn, { expectHeld = false } = {}) {
  current = label;
  const n0 = sent.length;
  const t0 = Date.now();
  try {
    const r = await fn();
    for (const s of sent.slice(n0)) {
      const [tx, rc] = await Promise.all([provider.getTransaction(s.hash), provider.getTransactionReceipt(s.hash)]);
      const billed = rc.gasUsed > tx.gasLimit / 2n ? rc.gasUsed : tx.gasLimit / 2n;
      rows.push({ action: label, fn: s.fn, signer: s.strong ? "Approver (estimate)" : "wallet key (estimate x 1.15)", tx: s.hash, block: rc.blockNumber, status: rc.status, estimate: String(s.estimate), gasLimit: String(tx.gasLimit), gasUsed: String(rc.gasUsed), billedGas: String(billed), billedAtFloor: billed !== rc.gasUsed, feeQOR: formatUnits(rc.gasUsed * rc.gasPrice, 18), windowValueQOR: formatUnits(tx.gasLimit * tx.maxFeePerGas, 18), seconds: (Date.now() - t0) / 1000 });
      log(label, s.fn, "est", String(s.estimate), "limit", String(tx.gasLimit), "used", String(rc.gasUsed));
    }
    if (r?.window?.txHash || r?.txHash) rows.push({ action: label, cosmos: r.window?.txHash ?? r.txHash });
    void expectHeld;
    return r;
  } catch (e) { rows.push({ action: label, error: String(e?.message ?? e).slice(0, 300) }); log(label, "ERROR", e.message); return null; }
}

const balanceBefore = await klib.live.uqor(g.qor);
if (!(await client.provider.call({ to: manifest.contracts.KeelAccounts, data: client.iface.encodeFunctionData("isOpen", [g.evm]) }).then((r) => BigInt(r) === 1n))) {
  await act("OPEN ACCOUNT + START SESSION (login window first)", () => client.openAndLogin({}));
} else {
  await act("log in (window + START SESSION)", () => client.login());
}
await faucet.mintToBox(g.evm, 400, { manifest: mjson });
const k = await keeper.prepareKeeper(mjson);
await keeper.pass(mjson, k, klib.logReader(mjson));
const r1 = Wallet.createRandom().address, r2 = Wallet.createRandom().address;
await act("send 5 to a new person (wallet key)", () => client.send({ to: r1, amount: 5n * U }));
await act("send 150 to a new person (Approver, over the wallet key's day)", () => client.send({ to: r2, amount: 150n * U, strong: true }));
await act("withdraw 10 to a new address (Approver)", () => client.withdraw({ to: Wallet.createRandom().address, amount: 10n * U, dest: sdk.client.DEST.NEW }));
await act("SAVE PAYEE (Approver)", () => client.savePayee({ payee: r1 }));
await act("remove payee (wallet key)", () => client.removePayee(r1));
const L = { eNewPerDayUsd: 50n * U, ePayeePerDayUsd: 250n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 100n * U, dailyTotalUsd: 25_000n * U };
await act("lower limits (wallet key)", () => client.setLimits(L, { strong: false }));
await act("raise limits (Approver; held 48 h)", () => client.setLimits({ ...L, eNewPerDayUsd: 200n * U }, { strong: true }));
// the raise's held id from the last receipt's Held event
const lastHeld = async () => {
  const rc = await provider.getTransactionReceipt(sent[sent.length - 1].hash);
  const iface = new Interface(sdk.abi.ABI.IKeelPolicy);
  for (const l of rc.logs) { try { const p = iface.parseLog(l); if (p?.name === "Held") return p.args.heldId; } catch { /* other */ } }
  return null;
};
const raiseId = await lastHeld();
if (raiseId !== null) await act("cancel a held item (wallet key)", () => client.cancel(raiseId));
const secret = hexlify(randomBytes(32));
const link = await act("CREATE PAY LINK 2 fUSD (wallet key)", () => client.createLink({ amount: 2n * U, secretHash: keccak256(secret) }));
if (link?.linkId) await act("cancel the pay link (wallet key)", () => client.cancelClaimable(link.linkId));
const link2 = await act("CREATE PAY LINK 2 fUSD again (wallet key)", () => client.createLink({ amount: 2n * U, secretHash: keccak256(secret) }));
if (link2?.linkId) await act("claim own pay link to self: commit + reveal (ClaimDesk, wallet key)", () => client.claimLink({ linkId: link2.linkId, secret }));
// SET SAFE ACCOUNT needs an address with a registered key: the keeper's (measurement only; then cancelled)
sheet = { sheetTip: keccak256(randomBytes(32)), safeAccount: k.evm };
await act("SET SAFE ACCOUNT (Approver; held 72 h)", () => client.setSafeAccount({ safeAccount: k.evm, sheetTip: sheet.sheetTip }));
const safeId = await lastHeld();
if (safeId !== null) await act("cancel a held item (Approver)", () => client.cancel(safeId, { strong: true }));
await act("freeze (wallet key; contract only)", () => client._eSend("freeze", []));
await act("UNFREEZE (Approver)", () => client._strongSend("unfreeze", [null]));
await act("START SESSION again (Approver; window reused)", () => client.login());
await act("end session (wallet key)", () => client._eSend("endSession", []));
await act("close the chain login (Approver co-signs)", () => client._windowTx(() => session.closeWindow({ address: g.evm, coSign: client._coSignFor("window-close") })));
const balanceAfter = await klib.live.uqor(g.qor);
const out = { network: NET, account: g.evm, at: new Date().toISOString(), maxFeePerGasGwei: 212.5, rows, spentQOR: klib.toQor(balanceBefore - balanceAfter) };
writeFileSync(resolve(WEB, "docs/diana-gas.json"), JSON.stringify(out, (k2, v) => (typeof v === "bigint" ? v.toString() : v), 2));
log("written docs/diana-gas.json; spent", out.spentQOR, "QOR");
process.exit(0);
