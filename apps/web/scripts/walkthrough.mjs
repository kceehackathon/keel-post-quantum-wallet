// Headless walkthrough of the BUILT app and Approver (two real documents, real window.open + postMessage) against the
// REAL Keel M1 contracts on a local Hardhat node: onboarding -> deposit -> small send with the wallet key -> a big
// withdrawal refused for the wallet key alone -> the same withdrawal approved in the Approver -> a big send held
// 24 hours -> the Thief view. Screenshots go to apps/web/docs/. Uses playwright-core with the Microsoft Edge (or
// Chrome) already installed: no browser download.
//
//   npm run walkthrough                    starts its own Hardhat node on :8545, deploys M1, builds, previews, drives
//   KEEL_TWO_ORIGIN=1 npm run walkthrough  the same with the app and the Approver on two origins
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { Wallet } from "ethers";
import { deployLocal, startNode } from "./local-chain.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = resolve(WEB, "docs");
mkdirSync(DOCS, { recursive: true });
const PORT = 4173;
const base = `http://localhost:${PORT}`;
const log = (...a) => console.log("[walkthrough]", ...a);
const TWO = process.env.KEEL_TWO_ORIGIN === "1";
const PREFIX = TWO ? "two-origin-" : "";
const vite = resolve(WEB, "node_modules/vite/bin/vite.js");

// 1. a fresh local chain with the real M1 system, and config/local.json for the build
let node = null;
try { await fetch("http://127.0.0.1:8545", { method: "POST", body: "{}" }); throw new Error("port 8545 is busy: stop the running node first (the walkthrough starts a fresh one)"); } catch (e) { if (/busy/.test(e.message)) throw e; }
({ child: node } = await startNode({ port: 8545, quiet: true }));
const { manifest } = await deployLocal({ rpc: "http://127.0.0.1:8545", write: true });
log("M1 deployed: KeelAccounts", manifest.contracts.KeelAccounts);

// 2. build and serve
const servers = [];
const build = (mode, env = {}) => { const r = spawnSync(process.execPath, [vite, "build", ...(mode ? ["--mode", mode] : []), "--logLevel", "error"], { cwd: WEB, env: { ...process.env, ...env }, stdio: "inherit" }); if (r.status !== 0) throw new Error("build " + (mode ?? "both") + " failed"); };
if (TWO) {
  build("app", { VITE_APPROVER_ORIGIN: "http://127.0.0.1:4174" });
  build("approver", { VITE_APP_ORIGINS: "http://localhost:4173" });
  servers.push(spawn(process.execPath, [vite, "preview", "--outDir", "dist/app", "--port", "4173", "--strictPort"], { cwd: WEB, stdio: "ignore" }));
  servers.push(spawn(process.execPath, [vite, "preview", "--outDir", "dist/approver", "--port", "4174", "--strictPort", "--host", "127.0.0.1"], { cwd: WEB, stdio: "ignore" }));
} else {
  build(null);
  servers.push(spawn(process.execPath, [vite, "preview", "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" }));
}
for (const u of TWO ? [base, "http://127.0.0.1:4174/approve.html"] : [base]) {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(u)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }
}

const channel = process.env.KEEL_BROWSER ?? "msedge";
const browser = await chromium.launch({ channel, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const observed = [];
const notes = [];
page.on("console", (m) => { if (m.type() === "error") observed.push("app console error: " + m.text()); });
const shot = async (p, name) => { await p.screenshot({ path: resolve(DOCS, PREFIX + name), fullPage: true }); log("screenshot", PREFIX + name); };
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

try {
  await page.goto(base + "/");
  await page.getByRole("button", { name: "Make the wallet key" }).click(T);
  const popupP = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Open the Approver" }).click(T);
  ap = await popupP;
  ap.on("console", (m) => { if (m.type() === "error") observed.push("approver console error: " + m.text()); });
  await ap.setViewportSize({ width: 520, height: 880 });
  pass = (await ap.getByLabel("Generated passphrase").textContent(T)).trim();
  await shot(ap, "walkthrough-1-approver-create.png");
  await ap.getByLabel("I have written my passphrase down").check();
  await ap.getByRole("button", { name: "Create the Approver key" }).click();
  const dlP = ap.waitForEvent("download", T);
  await ap.getByRole("button", { name: "Download backup file" }).click(T);
  const dl = await dlP;
  const file = resolve(tmpdir(), `keel-walkthrough-${Date.now()}.keelkey`);
  await dl.saveAs(file);
  await ap.getByLabel("Check the backup: choose the file you downloaded").setInputFiles(file);
  await ap.getByLabel("Passphrase").fill(pass);
  await ap.getByRole("button", { name: "Check the backup" }).click();
  await ap.getByText("Your Approver key is ready").waitFor(T);
  note("Approver key created, backup downloaded and test-decrypted; the app received the Approver's public facts");

  await page.getByRole("button", { name: "Get test funds" }).click(T);
  await page.getByRole("button", { name: "Register with the Approver" }).click(T);
  await approve("walkthrough-2-approver-register.png");
  note("register-key approved");

  await page.getByRole("button", { name: "Make the sheet in the Approver" }).click(T);
  const words = (await ap.getByRole("list", { name: "Recovery words" }).locator("li").allTextContents()).map((w) => w.trim());
  await ap.getByRole("button", { name: "I've written them down" }).click();
  for (let n = 1; n <= 24; n++) { const f = ap.getByLabel(`Word ${n}`, { exact: true }); if (await f.count()) await f.fill(words[n - 1]); }
  await ap.getByRole("button", { name: "Confirm" }).click();
  await ap.getByText("Recovery sheet set").waitFor(T);
  note("recovery sheet made and confirmed");

  await page.getByRole("button", { name: "Open and log in" }).click(T);
  await approve("walkthrough-3-approver-open-and-login.png");
  await page.getByText(/^Logged in · /).waitFor(T);
  note("one approval: login window + OPEN ACCOUNT (with the sheet) + START SESSION");

  // Deposit: test fUSD to the account's own deposit box, credited.
  await page.getByRole("button", { name: "Get test fUSD" }).click(T);
  await page.getByText(/test fUSD sent to your deposit address and credited/).waitFor(T);
  await page.getByRole("button", { name: "Get test fUSD" }).click(T);
  await page.getByText(/test fUSD sent to your deposit address and credited/).waitFor(T);
  await page.waitForTimeout(1500);
  await shot(page, "walkthrough-4-home-logged-in.png");
  note("deposit: balance " + (await page.getByTestId("balance").textContent()));

  // Send 25 with the wallet key alone.
  await page.goto(base + "/#/send?tab=send");
  await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
  await page.getByLabel("Amount (fUSD)").fill("25");
  await page.getByRole("button", { name: "Send 25.00 fUSD" }).click();
  await page.getByText(/Sent 25\.00 fUSD to /).waitFor(T);
  await shot(page, "walkthrough-5-send-wallet-key.png");
  note("send 25 with the wallet key alone: ok");

  // A big withdrawal with the wallet key alone: refused by the contract, in plain words.
  const outside = Wallet.createRandom().address;
  await page.goto(base + "/#/send?tab=withdraw");
  await page.getByLabel("To (address)").fill(outside);
  await page.getByLabel("Amount (fUSD)").fill("250");
  await page.getByLabel("Use only the wallet key (never ask the Approver)").check();
  await page.getByRole("button", { name: "Withdraw 250.00 fUSD" }).click();
  await page.getByRole("alert").first().waitFor(T);
  const refusal = (await page.getByRole("alert").first().textContent()).replace(/Details.*$/s, "");
  await shot(page, "walkthrough-6-withdraw-refused-wallet-key.png");
  note("withdraw 250 with the wallet key alone: " + refusal);

  // The same withdrawal approved in the Approver.
  await page.getByLabel("Use only the wallet key (never ask the Approver)").uncheck();
  await page.getByRole("button", { name: "Approve withdrawing 250.00 fUSD" }).click();
  await ap.getByRole("button", { name: "Approve" }).waitFor(T);
  const signed = await ap.getByTestId("signed-text").first().textContent();
  await approve("walkthrough-7-approver-withdraw.png");
  await page.getByText(/Withdrawal of 250\.00 fUSD/).waitFor(T);
  note("withdraw 250 approved in the Approver: done");

  // A big send to someone new: approved, then held 24 hours (cancellable).
  await page.goto(base + "/#/send?tab=send");
  await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
  await page.getByLabel("Amount (fUSD)").fill("1200");
  await page.getByRole("button", { name: "Approve sending 1,200.00 fUSD" }).click();
  await approve(null);
  await page.getByText(/Waiting 24 hours \(item \d+\)/).waitFor(T);
  note("send 1,200 to someone new: " + (await page.getByText(/Waiting 24 hours/).textContent()));
  await page.goto(base + "/#/");
  await page.getByTestId("waiting").waitFor(T);
  await page.waitForTimeout(1200);
  await shot(page, "walkthrough-8-held-send.png");

  // The Thief view: only the wallet key, every attempt live.
  await page.goto(base + "/#/thief");
  await page.getByRole("button", { name: "The wallet key has leaked" }).click(T);
  await page.getByRole("button", { name: "Try everything a thief would" }).click(T);
  await page.getByText(/Total taken: /).waitFor({ timeout: 180_000 });
  await page.waitForTimeout(800);
  await shot(page, "walkthrough-9-thief-view.png");
  const rows = (await page.getByTestId("thief-attempts").locator("li").allTextContents()).map((s) => s.replace(/\s+/g, " ").trim());
  note("thief view: " + (await page.getByText(/Total taken: /).textContent()));
  for (const r of rows) note("  " + r);

  await page.goto(base + "/#/safety");
  await page.waitForTimeout(1500);
  await shot(page, "walkthrough-10-safety.png");
  await page.setViewportSize({ width: 380, height: 800 });
  await page.goto(base + "/#/");
  await page.waitForTimeout(1500);
  await shot(page, "walkthrough-11-home-phone-width.png");
  await page.goto(base + "/#/thief");
  await page.waitForTimeout(800);
  writeFileSync(resolve(DOCS, PREFIX + "walkthrough.log.txt"), ["OK (real Keel M1 contracts on a local Hardhat node)", TWO ? "app http://localhost:4173, Approver http://127.0.0.1:4174" : "single origin http://localhost:4173", ...notes, ...observed, "signed WITHDRAW text:", signed].join("\n") + "\n");
  log("DONE.", observed.length ? observed.join("\n") : "no console errors");
} catch (e) {
  log("FAILED:", e.message);
  await shot(page, "walkthrough-failure-app.tmp.png").catch(() => {});
  if (ap) await shot(ap, "walkthrough-failure-approver.tmp.png").catch(() => {});
  process.exitCode = 1;
} finally {
  process.on("unhandledRejection", () => {}); // playwright reports the closing popup as a rejected navigation
  await ctx.close().catch(() => {});
  await browser.close().catch(() => {});
  servers.forEach((s) => s.kill());
  node?.kill();
}
