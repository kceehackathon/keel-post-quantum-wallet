// The pool / ceiling keeper for Keel on QoreChain Diana (TESTNET): KeelPools.poke(pool) about hourly and
// KeelCredit.pokeCeiling(asset) at least daily. Both functions are open to anyone ("authority ANY") and only advance
// the pool's slow price and the collateral-ceiling ratchet; they move no value.
//
//   KEEL_ENV_FILE=<abs path> node scripts/keeper/poke.mjs [--deployment diana-m4] [--force | --force-pools] [--pools-only] [--dry-run]
//
// Without --force it sends only what is DUE: a pool poke when the pool's last poke (oracleExt.lastTs) is 55 minutes or
// more old, and a ceiling poke when this script's own record (test/.tmp/poke-state.json, git-ignored) says the last one
// for that asset was 23 hours or more ago (a swap, mint or burn also pokes the pool, so the pool value is read on chain).
// --pools-only skips the ceilings: a scheduled job that keeps no record between runs uses it, and sends the ceilings
// from a separate daily run with --force. It sends from the dev account, from an EVM window scoped to exactly [KeelPools, KeelCredit]. One JSON line per action.
import { ethers } from "ethers";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { guard, live, loadManifest, provider, ensureWindow, sendFrom, toQor, REPO } from "./lib.mjs";

const out = (x) => console.log(JSON.stringify({ at: new Date().toISOString(), ...x }, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
const POOL_DUE_S = 55 * 60;
const CEIL_DUE_S = 23 * 3600;
const STATE = join(REPO, "apps/web/test/.tmp/poke-state.json");
const POOLS_ABI = [
  "function poke(uint8 p)",
  "function oracleExt(uint8 p) view returns (tuple(uint256 low7dWad, uint256 high7dWad, uint256 kMin7d, uint256 peakWad, uint256 floorWad, uint256 pHiWad, uint256 pLoWad, int256 lnPO, uint256 bornAt, uint256 lastTs))",
];
const CREDIT_ABI = ["function pokeCeiling(uint8 asset) returns (uint256)", "function ceilings(uint8 a) view returns (uint256 collateralCeilingUsd, uint256 collateralUsedUsd, uint256 debtCeiling, uint256 debtUsed)"];

/** Pokes what is due. Returns the list of actions (each with its tx hash and gas). */
export async function pokeAll(manifest, { force = false, forcePools = false, poolsOnly = false, dryRun = false, log = out } = {}) {
  const dev = live.devAccount();
  const pools = new ethers.Contract(manifest.contracts.KeelPools, POOLS_ABI, provider);
  const credit = new ethers.Contract(manifest.contracts.KeelCredit, CREDIT_ABI, provider);
  const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
  const key = (k) => `${manifest.network}:${k}`;
  const now = Math.floor(Date.now() / 1000);
  const todo = [];
  for (const p of manifest.pools ?? []) {
    const e = await pools.oracleExt(p.id);
    const age = now - Number(e.lastTs);
    if (force || forcePools || age >= POOL_DUE_S) todo.push({ kind: "pool", name: p.asset, id: p.id, ageSeconds: age, to: manifest.contracts.KeelPools, data: pools.interface.encodeFunctionData("poke", [p.id]) });
    else log({ event: "pool-not-due", pool: p.asset, ageSeconds: age });
  }
  for (const p of poolsOnly ? [] : manifest.pools ?? []) {
    const age = now - Number(state[key(`ceiling:${p.assetId}`)] ?? 0);
    if (force || age >= CEIL_DUE_S) todo.push({ kind: "ceiling", name: p.asset, id: p.assetId, ageSeconds: age, to: manifest.contracts.KeelCredit, data: credit.interface.encodeFunctionData("pokeCeiling", [p.assetId]) });
    else log({ event: "ceiling-not-due", asset: p.asset, ageSeconds: age });
  }
  const done = [];
  if (dryRun || !todo.length) { for (const t of todo) log({ event: "would-send", kind: t.kind, name: t.name }); return done; }
  await ensureWindow(dev, [manifest.contracts.KeelPools, manifest.contracts.KeelCredit], { txs: todo.length + 1, uqor: BigInt(todo.length) * 300_000n, open: { blocks: 600, maxTxs: 12, maxValue: 3_000_000 }, log });
  for (const t of todo) {
    const r = await sendFrom(dev, t.to, t.data);
    const x = { event: t.kind === "pool" ? "pool-poked" : "ceiling-poked", name: t.name, id: t.id, tx: r.hash, block: r.block, gasUsed: String(r.gasUsed), feeQOR: ethers.formatUnits(r.feeWei, 18) };
    if (t.kind === "ceiling") {
      state[key(`ceiling:${t.id}`)] = Math.floor(Date.now() / 1000);
      mkdirSync(dirname(STATE), { recursive: true });
      writeFileSync(STATE, JSON.stringify(state, null, 2));
      const c = await credit.ceilings(t.id);
      x.collateralCeilingUsd = c.collateralCeilingUsd; x.collateralUsedUsd = c.collateralUsedUsd; x.debtCeiling = c.debtCeiling;
    }
    log(x);
    done.push(x);
  }
  return done;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  await guard();
  const manifest = loadManifest(flag("deployment"));
  const dev = live.devAccount();
  const before = await live.uqor(dev.qor);
  await pokeAll(manifest, { force: args.includes("--force"), forcePools: args.includes("--force-pools"), poolsOnly: args.includes("--pools-only"), dryRun: args.includes("--dry-run") });
  out({ event: "poke-done", devSpentQOR: toQor(before - (await live.uqor(dev.qor))), devLeftQOR: toQor(await live.uqor(dev.qor)) });
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("keeper/poke.mjs")) {
  main().catch((e) => { console.error(String(e?.message ?? e).slice(0, 400)); process.exit(1); });
}
