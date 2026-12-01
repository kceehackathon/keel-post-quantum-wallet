// The deposit keeper for Keel on QoreChain Diana (TESTNET), ARCHITECTURE 2.5 "keeper: flush of boxes on deposit events".
//
//   KEEL_ENV_FILE=<abs path> node scripts/keeper/keeper.mjs [--deployment diana-m4] [--once] [--every 5]
//
// What it does, and why it is safe to run by anyone:
//   - money sent to a Keel account's deposit box (DepositBoxFactory.boxOf(owner)) is part of the balance only after
//     KeelLedger.flush(owner, asset), which is open to ANYONE and credits ONLY the box's owner (ARCHITECTURE table row 1,
//     I11). The user's login window lists KeelAccounts and ClaimDesk, not the ledger, so the user's browser cannot
//     call flush itself; this keeper does, from its OWN account;
//   - the keeper is a dedicated Diana account (generated on first run, key in the git-ignored .env.live): funded with a
//     little test QOR from the dev account, its ML-DSA-87 key registered (its first tx), and an EVM window scoped to
//     exactly [KeelLedger] (LIVE_GATES W18 pattern). With that window its classical key can do nothing but call the
//     ledger, and flush can only credit owners;
//   - every `--every` seconds: the open accounts (AccountOpened events, read in spans of <= 9,000 blocks), the fUSD
//     balance of each box, and a flush where it is above zero. One JSON line per action on stdout.
import { ethers } from "ethers";
import { ABI, guard, live, loadManifest, logReader, provider, ensureWindow, sendFrom, sleep, toQor } from "./lib.mjs";
import { fundQor } from "./faucet.mjs";

const out = (x) => console.log(JSON.stringify({ at: new Date().toISOString(), ...x }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
const LOW_UQOR = 500_000n; // 0.5 QOR
const WINDOW = { blocks: 17_280, maxTxs: 200, maxValue: 6_000_000 }; // about 6.9 h; ~0.09 QOR of window value per flush

/** The keeper account: funded, registered, with a window scoped to [KeelLedger]. */
export async function prepareKeeper(manifest, { fundQorAmount = 1.5, log = out } = {}) {
  const k = live.liveAccount("keeper");
  if (!(await live.getAccount(k.qor))) { log({ event: "keeper-funding", keeper: k.evm }); await fundQor(k.evm, fundQorAmount, { log }); }
  if (!(await live.pqcAccount(k.qor))) {
    const r = await live.register(k);
    log({ event: "keeper-registered", keeper: k.evm, cosmosTx: r.broadcast?.txhash, height: r.result?.height, code: r.result?.code, feeUqor: r.feeUqor });
    if (r.result?.code !== 0) throw new Error("keeper registration failed: " + JSON.stringify(r).slice(0, 400));
  }
  // Top up from the dev account when fees run low, so an unattended (scheduled) keeper does not stop.
  if ((await live.uqor(k.qor)) < LOW_UQOR) { log({ event: "keeper-topup", keeper: k.evm }); await fundQor(k.evm, fundQorAmount, { log }); }
  await ensureWindow(k, [manifest.contracts.KeelLedger], { txs: 3, uqor: 300_000n, open: WINDOW, log });
  return k;
}

/** One pass: flush every open account's box that holds fUSD. Returns the flushes done. */
export async function pass(manifest, k, reader, { log = out } = {}) {
  const accounts = new ethers.Contract(manifest.contracts.KeelAccounts, ABI.accounts, provider);
  const factory = new ethers.Contract(manifest.contracts.DepositBoxFactory, ABI.factory, provider);
  const token = new ethers.Contract(manifest.tokens.fUSD.address, ABI.token, provider);
  const ledger = new ethers.Interface(ABI.ledger);
  const evs = await reader.logs(manifest.contracts.KeelAccounts, [accounts.interface.getEvent("AccountOpened").topicHash]);
  const owners = [...new Set(evs.map((l) => ethers.getAddress(ethers.dataSlice(l.topics[1], 12))))];
  const done = [];
  for (const owner of owners) {
    const box = await factory.boxOf(owner);
    const bal = await token.balanceOf(box);
    if (bal === 0n) continue;
    if (!(await accounts.isOpen(owner))) continue;
    await ensureWindow(k, [manifest.contracts.KeelLedger], { txs: 1, uqor: 120_000n, open: WINDOW, log });
    const t0 = Date.now();
    const r = await sendFrom(k, manifest.contracts.KeelLedger, ledger.encodeFunctionData("flush", [owner, manifest.tokens.fUSD.assetId ?? 0]));
    const x = { event: "flushed", owner, box, fusd: ethers.formatUnits(bal, manifest.tokens.fUSD.decimals), tx: r.hash, block: r.block, gasUsed: r.gasUsed, gasLimit: r.gasLimit, feeQOR: ethers.formatUnits(r.feeWei, 18), seconds: (Date.now() - t0) / 1000 };
    log(x);
    done.push(x);
  }
  return done;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  const every = Number(flag("every") ?? 5) * 1000;
  await guard();
  const manifest = loadManifest(flag("deployment"));
  const k = await prepareKeeper(manifest);
  out({ event: "keeper-ready", keeper: k.evm, qor: k.qor, deployment: manifest.network, ledger: manifest.contracts.KeelLedger, balanceQOR: toQor(await live.uqor(k.qor)) });
  const reader = logReader(manifest);
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });
  do {
    try { await pass(manifest, k, reader); } catch (e) { out({ event: "error", message: String(e?.shortMessage ?? e?.message ?? e).slice(0, 300) }); }
    if (args.includes("--once")) break;
    for (let t = 0; t < every && !stop; t += 250) await sleep(250);
  } while (!stop);
  out({ event: "keeper-stopped", balanceQOR: toQor(await live.uqor(k.qor)) });
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("keeper/keeper.mjs")) {
  main().catch((e) => { console.error(e?.message ?? e); process.exit(1); });
}
