// Testnet fee faucet for the Keel demo on QoreChain Diana (EVM 9800). TESTNET ONLY, test funds only.
//
//   KEEL_ENV_FILE=<abs path> node scripts/keeper/faucet.mjs <0x… or qor1…> [more addresses] [--qor 1] [--fusd 2000]
//
// The official faucet (dashboard.qorechain.io/faucet) needs a person to sign in, once a day per account. For a demo
// this helper stands in for it, from the dev account:
//   --qor N    sends N test QOR (default 1, at most 3) to each address by a Cosmos MsgSend, hybrid-signed with the dev
//              account's registered ML-DSA-87 key (no EVM window needed);
//   --fusd N   mints N of the deployment's own TEST fUSD (KeelTestFUSD, no value; at most 10,000 per call) into each
//              address's Keel DEPOSIT BOX (DepositBoxFactory.boxOf), from a dev window that admits the token. The
//              keeper (scripts/keeper/keeper.mjs) then credits it.
// Prints one JSON line per transfer (tx hashes, fees). Nothing secret is printed.
import { ethers } from "ethers";
import { ABI, guard, live, loadManifest, provider, qorOf, evmOf, ensureWindow, sendFrom, serial, toQor } from "./lib.mjs";

const MAX_QOR = 3;
const MAX_FUSD = 10_000;
const once = serial();

/** Send `qor` test QOR from the dev account to `address` (0x or qor1). */
export function fundQor(address, qor = 1, { log = (x) => console.log(JSON.stringify(x)) } = {}) {
  if (!(qor > 0 && qor <= MAX_QOR)) throw new Error(`--qor must be in (0, ${MAX_QOR}]`);
  return once(async () => {
    const dev = live.devAccount();
    const to = qorOf(address);
    const amount = BigInt(Math.round(qor * 1e6));
    const r = await live.cosmosTx(dev, [live.msgSend({ from: dev.qor, to, amount })], { pqcSecretKey: dev.pqc.secretKey, label: "faucet MsgSend" });
    const ok = r.result?.code === 0;
    const out = { event: "faucet-qor", to, evm: evmOf(to), uqor: String(amount), ok, cosmosTx: r.broadcast?.txhash, height: r.result?.height, feeUqor: r.feeUqor, error: ok ? undefined : (r.result?.raw_log ?? r.broadcast?.raw_log ?? r.error) };
    log(out);
    if (!ok) throw new Error(`faucet MsgSend failed: ${out.error}`);
    return out;
  });
}

/** Mint `fusd` test fUSD into the deposit box of `owner`. */
export function mintToBox(owner, fusd, { manifest = loadManifest(), log = (x) => console.log(JSON.stringify(x)) } = {}) {
  if (!(fusd > 0 && fusd <= MAX_FUSD)) throw new Error(`--fusd must be in (0, ${MAX_FUSD}]`);
  return once(async () => {
    const dev = live.devAccount();
    const token = new ethers.Contract(manifest.tokens.fUSD.address, ABI.token, provider);
    const sym = await token.symbol();
    if (sym !== "tfUSD") throw new Error(`refusing: ${manifest.tokens.fUSD.address} is not the Keel TEST fUSD (symbol ${sym}); official tokens come from the official faucet`);
    const box = await new ethers.Contract(manifest.contracts.DepositBoxFactory, ABI.factory, provider).boxOf(evmOf(owner));
    await ensureWindow(dev, [manifest.tokens.fUSD.address], { txs: 1, uqor: 100_000n, log });
    const units = BigInt(Math.round(fusd * 10 ** manifest.tokens.fUSD.decimals));
    const r = await sendFrom(dev, manifest.tokens.fUSD.address, token.interface.encodeFunctionData("mint", [box, units]));
    const out = { event: "faucet-fusd", owner: evmOf(owner), box, fusd, tx: r.hash, block: r.block, gasUsed: String(r.gasUsed), feeQOR: ethers.formatUnits(r.feeWei, 18) };
    log(out);
    return out;
  });
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(`--${n}`); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const qor = flag("qor");
  const fusd = flag("fusd");
  const name = flag("deployment");
  const addrs = args.filter((a) => !a.startsWith("--"));
  if (!addrs.length) { console.error("usage: node scripts/keeper/faucet.mjs <0x…|qor1…> [...] [--qor 1] [--fusd 2000] [--deployment diana-m4]"); process.exit(2); }
  await guard();
  const manifest = loadManifest(name);
  const dev = live.devAccount();
  const before = await live.uqor(dev.qor);
  for (const a of addrs) {
    if (fusd === undefined || qor !== undefined) await fundQor(a, qor === undefined ? 1 : Number(qor));
    if (fusd !== undefined) await mintToBox(a, Number(fusd), { manifest });
  }
  console.log(JSON.stringify({ event: "faucet-done", devSpentQOR: toQor(before - (await live.uqor(dev.qor))), devLeftQOR: toQor(await live.uqor(dev.qor)) }));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("keeper/faucet.mjs")) {
  main().catch((e) => { console.error(e?.message ?? e); process.exit(1); });
}
