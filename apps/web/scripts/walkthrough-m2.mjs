// Headless walkthrough of the BUILT app and Approver against the REAL Keel M2 contracts on a fresh local Hardhat node:
// onboarding -> deposit (test fUSD and fETH) -> a small swap with the wallet key -> a big swap that needs the Approver
// -> add liquidity with the Approver -> the local market maker trades, earnings appear -> remove with the wallet key ->
// the Thief view. Screenshots: apps/web/docs/m2-*.png; log: docs/m2-walkthrough.log.txt. playwright-core with the
// installed Edge (or Chrome, KEEL_BROWSER=chrome): no browser download. Every wait has a timeout; everything started
// here is stopped at the end.
//
//   node scripts/walkthrough-m2.mjs
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { deployLocal, startNode } from "./local-chain.mjs";
import { createMaker } from "./market-maker.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = resolve(WEB, "docs");
mkdirSync(DOCS, { recursive: true });
const PORT = 4173;
const base = `http://localhost:${PORT}`;
const RPC = "http://127.0.0.1:8545";
const log = (...a) => console.log("[walkthrough-m2]", ...a);
const vite = resolve(WEB, "node_modules/vite/bin/vite.js");
const hardStop = setTimeout(() => { log("FAILED: overall timeout (20 min)"); process.exit(3); }, 20 * 60_000);

let node = null;
try { await fetch(RPC, { method: "POST", body: "{}" }); throw new Error("port 8545 is busy: stop the running node first (the walkthrough starts a fresh one)"); } catch (e) { if (/busy/.test(e.message)) throw e; }
({ child: node } = await startNode({ port: 8545, quiet: true }));
const { manifest } = await deployLocal({ rpc: RPC, write: true, milestone: "M2" });
log("M2 deployed: KeelAccounts", manifest.contracts.KeelAccounts, "KeelPools", manifest.contracts.KeelPools);

const servers = [];
const b = spawnSync(process.execPath, [vite, "build", "--logLevel", "error"], { cwd: WEB, stdio: "inherit", timeout: 300_000 });
if (b.status !== 0) { node.kill(); throw new Error("build failed"); }
servers.push(spawn(process.execPath, [vite, "preview", "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" }));
for (let i = 0; i < 60; i++) { try { if ((await fetch(base)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }

const browser = await chromium.launch({ channel: process.env.KEEL_BROWSER ?? "msedge", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const observed = [];
const notes = [];
page.on("console", (m) => { if (m.type() === "error") observed.push("app console error: " + m.text()); });
const shot = async (p, name) => { await p.screenshot({ path: resolve(DOCS, name), fullPage: true }); log("screenshot", name); };
const T = { timeout: 60_000 };
let pass = "";
let ap = null;
const approve = async (name) => {
  await ap.getByRole("button", { name: "Approve" }).waitFor(T);
  if (name) await shot(ap, name);
  const field = ap.getByLabel("Passphrase");
  if (await field.count()) await field.fill(pass);
  await ap.getByRole("button", { name: "Approve" }).click();
};
const note = (s) => { notes.push(s); log(s); };
const text = async (loc) => (await loc.textContent(T)).replace(/\s+/g, " ").trim();

try {
  // onboarding (as in the M1 walkthrough)
  await page.goto(base + "/");
  await page.getByRole("button", { name: "Make the wallet key" }).click(T);
  const popupP = page.waitForEvent("popup", T);
  await page.getByRole("button", { name: "Open the Approver" }).click(T);
  ap = await popupP;
  ap.on("console", (m) => { if (m.type() === "error") observed.push("approver console error: " + m.text()); });
  await ap.setViewportSize({ width: 520, height: 880 });
  pass = (await ap.getByLabel("Generated passphrase").textContent(T)).trim();
  await ap.getByLabel("I have written my passphrase down").check();
  await ap.getByRole("button", { name: "Create the Approver key" }).click();
  const dlP = ap.waitForEvent("download", T);
  await ap.getByRole("button", { name: "Download backup file" }).click(T);
  const file = resolve(tmpdir(), `keel-walkthrough-m2-${Date.now()}.keelkey`);
  await (await dlP).saveAs(file);
  await ap.getByLabel("Check the backup: choose the file you downloaded").setInputFiles(file);
  await ap.getByLabel("Passphrase").fill(pass);
  await ap.getByRole("button", { name: "Check the backup" }).click();
  await ap.getByText("Your Approver key is ready").waitFor(T);
  await page.getByRole("button", { name: "Get test funds" }).click(T);
  await page.getByRole("button", { name: "Register with the Approver" }).click(T);
  await approve(null);
  await page.getByRole("button", { name: "Make the sheet in the Approver" }).click(T);
  const words = (await ap.getByRole("list", { name: "Recovery words" }).locator("li").allTextContents()).map((w) => w.trim());
  await ap.getByRole("button", { name: "I've written them down" }).click();
  for (let n = 1; n <= 24; n++) { const f = ap.getByLabel(`Word ${n}`, { exact: true }); if (await f.count()) await f.fill(words[n - 1]); }
  await ap.getByRole("button", { name: "Confirm" }).click();
  await ap.getByText("Recovery sheet set").waitFor(T);
  await page.getByRole("button", { name: "Open and log in" }).click(T);
  await approve(null);
  await page.getByText(/^Logged in · /).waitFor(T);
  note("onboarded: Approver key, recovery sheet, one approval for login + OPEN ACCOUNT + START SESSION");

  // 1. deposit: test fUSD (twice) and test fETH; Home lists every token with its fUSD value and the total
  for (let i = 0; i < 2; i++) { await page.getByRole("button", { name: "Get test fUSD" }).click(T); await page.getByText(/test fUSD sent to your deposit address and credited/).waitFor(T); }
  await page.getByRole("button", { name: "Get test fETH" }).click(T);
  await page.getByText(/1 test fETH sent to your deposit address and credited/).waitFor(T);
  await page.getByTestId("holding-fETH").waitFor(T);
  await page.waitForTimeout(1500);
  await shot(page, "m2-1-home-balances.png");
  note("deposit: balance " + (await text(page.getByTestId("balance"))) + " = " + (await text(page.getByTestId("holdings"))));

  // 2. a small swap with the wallet key alone
  await page.goto(base + "/#/swap");
  await page.getByLabel("From", { exact: true }).selectOption("fUSD");
  await page.getByLabel("To", { exact: true }).selectOption("fETH");
  await page.getByLabel("Amount (fUSD)").fill("50");
  await page.getByText("Your wallet key can do this now").waitFor(T);
  await shot(page, "m2-2-swap-quote-wallet-key.png");
  await page.getByRole("button", { name: "Swap with the wallet key" }).click();
  await page.getByText(/Swapped 50\.00 fUSD for .* with your wallet key\./).waitFor(T);
  note("swap 50 fUSD with the wallet key: " + (await text(page.getByText(/Swapped 50\.00 fUSD/))));

  // 3. a big swap: over the wallet key's daily notional, so the Approver is needed (said before sending)
  await page.getByLabel("Amount (fUSD)").fill("800");
  await page.getByTestId("swap-reasons").waitFor(T);
  await page.waitForTimeout(600);
  await shot(page, "m2-3-swap-needs-approver.png");
  note("swap 800 fUSD: " + (await text(page.getByTestId("swap-quote"))).slice(0, 400));
  await page.getByRole("button", { name: "Approve the swap in your Approver" }).click();
  await approve("m2-4-approver-swap-text.png");
  await page.getByText(/Swapped 800\.00 fUSD for .*, approved with your Approver\./).waitFor(T);
  const signedSwap = await ap.locator("pre.signed-text").first().textContent().catch(() => "");
  note("swap 800 fUSD approved in the Approver: done");

  // the 800 swap moved the pool 1.8%; adding waits until Keel's slow price follows (local chain: skip ahead 90 minutes)
  const maker = await createMaker({ rpc: RPC, manifest }).setup();
  await maker.advance(90 * 60);
  note("local chain: clock moved 90 minutes (with pool pokes) so Keel's slow price follows the pool before adding");

  // 4. add liquidity with the Approver; the position shows
  await page.goto(base + "/#/earn");
  const card = page.getByTestId("pool-fETH");
  await card.getByLabel("fUSD to add").fill("400");
  await card.getByText(/Adds .* units\./).waitFor(T);
  await card.getByRole("button", { name: "Add with your Approver" }).click();
  await approve("m2-5-approver-add-liquidity.png");
  await card.getByText(/Added about /).waitFor(T);
  await card.getByTestId("position-value").waitFor(T);
  await page.waitForTimeout(1200);
  await shot(page, "m2-6-earn-position.png");
  note("add liquidity (400 fUSD + fETH) with the Approver: position " + (await text(card.getByTestId("position"))).slice(0, 300));

  // 5. the market maker trades; measured earnings appear (fees by share; interest 0: no borrowing in M2)
  const n = await maker.makeMarket({ pool: 0, rounds: 6, sizeBps: 60, step: 600 });
  note(`market maker: ${n} strong-key swaps in the fETH pool over 40 minutes of chain time`);
  await page.goto(base + "/#/earn");
  await page.getByTestId("earn-fETH-24h").waitFor(T);
  await page.waitForTimeout(5000);
  await shot(page, "m2-7-earn-earnings.png");
  note("earnings 24 h: " + (await text(page.getByTestId("earn-fETH-24h"))) + " | 7 days: " + (await text(page.getByTestId("earn-fETH-7d"))));

  // 6. remove with the wallet key (an exit into your own balance)
  await card.getByRole("button", { name: "25%" }).click();
  await card.getByText(/Your wallet key can take this out now/).waitFor(T);
  await card.getByRole("button", { name: "Remove with the wallet key" }).click();
  await card.getByText(/Took 25% out of the fETH\/fUSD pool into your balance\./).waitFor(T);
  await page.waitForTimeout(800);
  await shot(page, "m2-8-remove-wallet-key.png");
  note("remove 25% with the wallet key: done, no Approver");

  // zap: a large one is explained before anything is sent
  await card.getByLabel("Zap amount").fill("900");
  await card.getByTestId("zap-reasons").waitFor(T);
  await card.getByTestId("zap-reasons").scrollIntoViewIfNeeded();
  await shot(page, "m2-9-zap-large-explained.png");
  note("zap 900 fUSD: " + (await text(card.getByTestId("zap-reasons"))));

  // 7. the Thief view, with the pools
  await page.goto(base + "/#/thief");
  await page.getByRole("button", { name: "The wallet key has leaked" }).click(T);
  await page.getByRole("button", { name: "Try everything a thief would" }).click(T);
  await page.getByText(/Total taken: /).waitFor({ timeout: 300_000 });
  await page.waitForTimeout(800);
  await shot(page, "m2-10-thief-view.png");
  note("thief view: " + (await text(page.getByText(/Total taken: /))));
  for (const r of (await page.getByTestId("thief-attempts").locator("li").allTextContents())) note("  " + r.replace(/\s+/g, " ").trim());

  // phone width
  await page.setViewportSize({ width: 380, height: 800 });
  await page.goto(base + "/#/swap");
  await page.getByLabel("From", { exact: true }).selectOption("fUSD");
  await page.getByLabel("Amount (fUSD)").fill("25");
  await page.getByTestId("swap-quote").waitFor(T);
  await page.waitForTimeout(800);
  await shot(page, "m2-11-swap-phone-width.png");
  await page.goto(base + "/#/earn");
  await page.getByTestId("earn-fETH-24h").waitFor(T);
  await page.waitForTimeout(1500);
  await shot(page, "m2-12-earn-phone-width.png");
  await page.goto(base + "/#/");
  await page.getByTestId("holdings").waitFor(T);
  await page.waitForTimeout(1000);
  await shot(page, "m2-13-home-phone-width.png");

  writeFileSync(resolve(DOCS, "m2-walkthrough.log.txt"), ["OK (real Keel M2 contracts on a local Hardhat node; single origin http://localhost:4173)", ...notes, ...(observed.length ? observed : ["no console errors"]), "signed SWAP text:", signedSwap ?? ""].join("\n") + "\n");
  log("DONE.", observed.length ? observed.join("\n") : "no console errors");
} catch (e) {
  log("FAILED:", e.message);
  writeFileSync(resolve(DOCS, "m2-walkthrough.log.txt"), ["FAILED: " + e.message, ...notes, ...observed].join("\n") + "\n");
  await shot(page, "m2-failure-app.tmp.png").catch(() => {});
  if (ap) await shot(ap, "m2-failure-approver.tmp.png").catch(() => {});
  process.exitCode = 1;
} finally {
  process.on("unhandledRejection", () => {});
  await ctx.close().catch(() => {});
  await browser.close().catch(() => {});
  servers.forEach((s) => s.kill());
  node?.kill();
  clearTimeout(hardStop);
}
