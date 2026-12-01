// Screenshots of every screen of the BUILT app and Approver, at 1440x900 and 390x844, against the real Keel M2
// contracts on a fresh local Hardhat node (port 8565; the preview server on 5199). For design review only: it writes
// apps/web/docs/redesign/{desktop,mobile}/*.png and reports any page wider than the phone viewport.
//
//   node scripts/screens.mjs            (KEEL_BROWSER=chrome to use Chrome instead of Edge)
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { Wallet, getAddress } from "ethers";
import { deployLocal, startNode } from "./local-chain.mjs";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(WEB, "docs/redesign");
for (const d of ["desktop", "mobile"]) mkdirSync(resolve(OUT, d), { recursive: true });
const NODE_PORT = 8565, PORT = 5199;
const RPC = `http://127.0.0.1:${NODE_PORT}`;
const base = `http://localhost:${PORT}`;
const vite = resolve(WEB, "node_modules/vite/bin/vite.js");
const log = (...a) => console.log("[screens]", ...a);
const DESK = { width: 1440, height: 900 }, PHONE = { width: 390, height: 844 };
const hardStop = setTimeout(() => { log("FAILED: overall timeout"); process.exit(3); }, 30 * 60_000);

const { child: node } = await startNode({ port: NODE_PORT, quiet: true });
const servers = [];
let browser = null;
const problems = [];
try {
  const { manifest } = await deployLocal({ rpc: RPC, write: false, milestone: "M2" });
  mkdirSync(resolve(WEB, "test/.tmp"), { recursive: true });
  const mf = resolve(WEB, "test/.tmp/screens-manifest.json");
  writeFileSync(mf, JSON.stringify(manifest, null, 2));
  log("M2 deployed; building");
  const b = spawnSync(process.execPath, [vite, "build", "--logLevel", "error", "--outDir", "test/.tmp/screens-dist"], { cwd: WEB, stdio: "inherit", env: { ...process.env, VITE_KEEL_MANIFEST: mf, VITE_EVM_RPC: RPC }, timeout: 400_000 });
  if (b.status !== 0) throw new Error("build failed");
  servers.push(spawn(process.execPath, [vite, "preview", "--outDir", "test/.tmp/screens-dist", "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" }));
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }

  browser = await chromium.launch({ channel: process.env.KEEL_BROWSER ?? "msedge", headless: true });
  const ctx = await browser.newContext({ viewport: DESK, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") problems.push("app console: " + m.text()); });
  const T = { timeout: 90_000 };
  let ap = null, pass = "";

  // one screen at both sizes; full page, so scrolled sections are in the picture
  const both = async (p, name, { phone = true, settle = 600 } = {}) => {
    await p.waitForTimeout(settle);
    await p.evaluate(() => window.scrollTo(0, 0));
    await p.screenshot({ path: resolve(OUT, "desktop", name + ".png"), fullPage: true });
    if (!phone) return;
    const was = p.viewportSize();
    await p.setViewportSize(PHONE);
    await p.waitForTimeout(400);
    const wide = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (wide > 0) problems.push(`${name}: ${wide}px wider than the phone viewport`);
    await p.screenshot({ path: resolve(OUT, "mobile", name + ".png"), fullPage: true });
    await p.setViewportSize(was);
  };
  const approve = async (shotName) => {
    await ap.getByRole("button", { name: "Approve", exact: true }).waitFor(T);
    if (shotName) await both(ap, shotName);
    const field = ap.getByLabel("Passphrase");
    if (await field.count()) await field.fill(pass);
    await ap.getByRole("button", { name: "Approve", exact: true }).click();
  };
  const go = async (hash) => { await page.goto(base + "/#" + hash); await page.waitForTimeout(900); };

  // ---- onboarding ----
  await page.goto(base + "/");
  await page.getByRole("button", { name: "Make the wallet key" }).waitFor(T);
  await both(page, "01-onboard-1-wallet-key");
  await page.getByRole("button", { name: "Make the wallet key" }).click();
  await page.getByRole("button", { name: "Open the Approver" }).waitFor(T);
  await both(page, "02-onboard-2-approver-key");
  const popupP = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Open the Approver" }).click();
  ap = await popupP;
  ap.on("console", (m) => { if (m.type() === "error") problems.push("approver console: " + m.text()); });
  await ap.setViewportSize(DESK);
  pass = (await ap.getByLabel("Generated passphrase").textContent(T)).trim();
  await both(ap, "30-approver-create-key");
  await ap.getByLabel("I have written my passphrase down").check();
  await ap.getByRole("button", { name: "Create the Approver key" }).click();
  const dlP = ap.waitForEvent("download", T);
  await ap.getByRole("button", { name: "Download backup file" }).click(T);
  const file = resolve(tmpdir(), `keel-screens-${Date.now()}.keelkey`);
  await (await dlP).saveAs(file);
  await both(ap, "31-approver-backup");
  await ap.getByLabel("Check the backup: choose the file you downloaded").setInputFiles(file);
  await ap.getByLabel("Passphrase").fill(pass);
  await ap.getByRole("button", { name: "Check the backup" }).click();
  await ap.getByText("Your Approver key is ready").waitFor(T);
  await both(ap, "32-approver-key-ready");

  await page.getByRole("button", { name: "Get test funds" }).waitFor(T);
  await both(page, "03-onboard-3-test-funds");
  await page.getByRole("button", { name: "Get test funds" }).click();
  await page.getByRole("button", { name: "Register with the Approver" }).waitFor(T);
  await both(page, "04-onboard-4-register");
  await page.getByRole("button", { name: "Register with the Approver" }).click();
  await approve("33-approver-request-register");
  await page.getByRole("button", { name: "Make the sheet in the Approver" }).waitFor(T);
  await both(page, "05-onboard-5-recovery-sheet");
  await page.getByRole("button", { name: "Make the sheet in the Approver" }).click();
  const words = (await ap.getByRole("list", { name: "Recovery words" }).locator("li").allTextContents()).map((w) => w.trim());
  await both(ap, "34-approver-sheet-words");
  await ap.getByRole("button", { name: "I've written them down" }).click();
  await ap.getByRole("button", { name: "Confirm" }).waitFor(T);
  await both(ap, "35-approver-sheet-check");
  for (let n = 1; n <= 24; n++) { const f = ap.getByLabel(`Word ${n}`, { exact: true }); if (await f.count()) await f.fill(words[n - 1]); }
  await ap.getByRole("button", { name: "Confirm" }).click();
  await ap.getByText("Recovery sheet set").waitFor(T);
  await page.getByRole("button", { name: "Open and log in" }).waitFor(T);
  await both(page, "06-onboard-6-open-and-log-in");
  await page.getByRole("button", { name: "Open and log in" }).click();
  await approve("36-approver-request-open-login");
  await page.getByText(/^Logged in · /).waitFor(T);

  // ---- money in ----
  for (let i = 0; i < 2; i++) { await page.getByRole("button", { name: "Get test fUSD" }).click(T); await page.getByText(/test fUSD sent to your deposit address and credited/).waitFor(T); }
  await page.getByRole("button", { name: "Get test fETH" }).click(T);
  await page.getByText(/1 test fETH sent to your deposit address and credited/).waitFor(T);

  // ---- a held send (Waiting item) ----
  await go("/send?tab=send");
  await both(page, "10-send-empty");
  await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
  await page.getByLabel("Amount (fUSD)").fill("1200");
  await page.getByRole("button", { name: "Approve sending 1,200.00 fUSD" }).click();
  await approve("37-approver-request-send");
  await page.getByText(/Waiting 24 hours \(item \d+\)/).waitFor(T);
  await both(page, "11-send-held");

  // ---- withdraw: approved to X, then a look-alike of X (warning), then declined ----
  const x = Wallet.createRandom().address.toLowerCase();
  const look = getAddress("0x" + x.slice(2, 6) + "f".repeat(32) + x.slice(-4));
  await go("/send?tab=withdraw");
  await page.getByLabel("To (address)").fill(getAddress(x));
  await page.getByLabel("Amount (fUSD)").fill("40");
  await both(page, "12-withdraw-form");
  await page.getByRole("button", { name: "Approve withdrawing 40.00 fUSD" }).click();
  await approve(null);
  await page.getByText(/Withdrawal of 40\.00 fUSD/).waitFor(T);
  await both(page, "13-withdraw-done");
  await page.getByLabel("To (address)").fill(look);
  await page.getByLabel("Amount (fUSD)").fill("40");
  await page.getByRole("button", { name: "Approve withdrawing 40.00 fUSD" }).click();
  await ap.getByRole("button", { name: "Approve", exact: true }).waitFor(T);
  await ap.getByText(/Look-alike address/).first().waitFor(T).catch(() => problems.push("no look-alike warning appeared"));
  await both(ap, "38-approver-lookalike-warning");
  await ap.getByRole("button", { name: "Decline" }).click();
  await page.getByRole("alert").first().waitFor(T).catch(() => {});
  await both(page, "14-withdraw-declined");

  // ---- pay link + claim page ----
  await go("/send?tab=link");
  await page.getByLabel("Amount (fUSD)").fill("5");
  await page.getByRole("button", { name: "Create pay link" }).click();
  const link = (await page.getByTestId("pay-link").textContent(T)).trim();
  await page.getByTestId("my-claims").waitFor(T).catch(() => {});
  await both(page, "15-pay-links");
  await page.goto(link.replace(/^https?:\/\/[^/]+/, base)); await page.waitForTimeout(1500);
  await both(page, "16-claim-pay-link");

  // ---- home ----
  await go("/");
  await page.getByTestId("waiting").waitFor(T);
  await both(page, "20-home");

  // ---- swap, earn, borrowing ----
  await go("/swap");
  await page.getByLabel("From", { exact: true }).selectOption("fUSD");
  await page.getByLabel("To", { exact: true }).selectOption("fETH");
  await page.getByLabel("Amount (fUSD)").fill("50");
  await page.getByTestId("swap-quote").waitFor(T).catch(() => {});
  await both(page, "21-swap-quote");
  await page.getByLabel("Amount (fUSD)").fill("800");
  await page.getByText("This needs your Approver").waitFor(T).catch(() => {});
  await both(page, "22-swap-needs-approver");
  await go("/earn");
  await page.getByText(/Earned, measured from the chain/).first().waitFor(T);
  await page.waitForTimeout(1500);
  await both(page, "23-earn");
  await go("/borrow");
  await page.getByLabel("New limit (fUSD)").fill("200");
  await page.getByRole("button", { name: "Request the raise with your Approver" }).click();
  await approve(null);
  await page.getByTestId("borrow-countdown").waitFor(T).catch(() => {});
  await both(page, "24-borrowing");

  // ---- Approver: unlocking, then locked and idle ----
  await go("/safety");
  await both(page, "25-safety");
  await ap.evaluate(() => { window.location.hash = "#/"; });
  await ap.getByRole("button", { name: "Lock now" }).click({ timeout: 10_000 }).catch(() => problems.push("no Lock now button"));
  await both(ap, "39-approver-locked-idle");
  await page.getByLabel("Save a new payee").fill(Wallet.createRandom().address);
  await page.getByRole("button", { name: "Save payee with your Approver" }).click();
  await ap.getByRole("button", { name: "Approve", exact: true }).waitFor(T);
  if (await ap.getByLabel("Passphrase").count()) await ap.getByLabel("Passphrase").fill(pass);
  else problems.push("the Approver was not locked for the payee request");
  await both(ap, "40-approver-request-locked", { settle: 200 });
  await ap.getByRole("button", { name: "Approve", exact: true }).click({ noWaitAfter: true });
  await ap.screenshot({ path: resolve(OUT, "desktop", "41-approver-unlocking.png"), fullPage: true });
  if (!(await ap.getByText("Unlocking…").count())) problems.push("the unlocking state was over before the screenshot");
  await page.getByText(/It becomes usable/).waitFor(T).catch(() => {});

  // ---- Approver: mismatch (a lying endpoint rewrites 1000.00 to 0010.00 in the contract's text) ----
  await ap.route(RPC + "/**", async (route) => {
    const body = route.request().postData() ?? "";
    const r = await route.fetch();
    let text = await r.text();
    if (/eth_call/.test(body)) text = text.replace(/313030302e3030/g, "303031302e3030");
    await route.fulfill({ response: r, body: text });
  });
  await ap.route(RPC, async (route) => {
    const body = route.request().postData() ?? "";
    const r = await route.fetch();
    let text = await r.text();
    if (/eth_call/.test(body)) text = text.replace(/313030302e3030/g, "303031302e3030");
    await route.fulfill({ response: r, body: text });
  });
  await go("/send?tab=withdraw");
  await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
  await page.getByLabel("Amount (fUSD)").fill("1000");
  await page.getByRole("button", { name: "Approve withdrawing 1,000.00 fUSD" }).click();
  await ap.getByText(/Nothing was signed/).first().waitFor({ timeout: 30_000 }).catch(() => problems.push("no mismatch screen"));
  await both(ap, "42-approver-mismatch");
  await ap.unroute(RPC + "/**"); await ap.unroute(RPC);
  await ap.getByRole("button", { name: "OK" }).click().catch(() => {});

  // ---- thief view ----
  await go("/thief");
  await both(page, "26-thief-start");
  await page.getByRole("button", { name: "The wallet key has leaked" }).click();
  await page.getByRole("button", { name: "Try everything a thief would" }).click(T);
  await page.getByText(/Total taken: /).waitFor({ timeout: 400_000 });
  await both(page, "27-thief-result");

  // ---- accept-safe (opened by whoever controls a safe address) ----
  const acct = await page.evaluate(() => document.querySelector("[data-testid=deposit-address]")?.textContent ?? null);
  void acct;
  await go(`/accept-safe?account=${getAddress(Wallet.createRandom().address)}&safe=${getAddress(Wallet.createRandom().address)}`);
  await page.getByText("Not accepted yet").waitFor(T).catch(() => {});
  await both(page, "28-accept-safe");

  // ---- freeze: Safety and Home when frozen ----
  await go("/safety");
  await page.getByRole("button", { name: /Freeze now/ }).first().click();
  await ap.getByRole("button", { name: "Decline" }).click(T).catch(() => {});
  await page.getByText(/Your account is frozen/).first().waitFor(T);
  await page.waitForTimeout(1500);
  await both(page, "29-safety-frozen");
  await go("/");
  await both(page, "29b-home-frozen");
  log("done");
} catch (e) {
  log("FAILED:", e.message);
  problems.push("FAILED: " + e.message);
  process.exitCode = 1;
} finally {
  clearTimeout(hardStop);
  writeFileSync(resolve(OUT, "screens.log.txt"), (problems.length ? problems : ["no problems seen"]).join("\n") + "\n");
  log(problems.join("\n") || "no problems seen");
  process.on("unhandledRejection", () => {});
  await browser?.close().catch(() => {});
  servers.forEach((s) => s.kill());
  node.kill();
}
