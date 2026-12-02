// The real thing: the BUILT app and Approver in a headless Edge (playwright-core, no browser download) against
// QoreChain DIANA (testnet, EVM 9800) and the diana-m4 deployment. No model, no stand-ins: the page signs Cosmos-lane
// register/window txs itself (through the same-origin /lcd rewrite of `vite preview`) and sends EVM txs to Diana's RPC.
//
//   KEEL_ENV_FILE=<abs path of the dev env file> node scripts/diana-walkthrough.mjs [group ...]
//     groups, in order: onboardA moneyA claimB newA thief  (default: all; a group already done is skipped)
//   KEEL_TWO_ORIGIN=1   app on http://localhost:4173, Approver on http://127.0.0.1:4174 (default: one origin)
//   KEEL_FRESH=1        forget the saved run (new browser profiles = new users)
//   KEEL_SKIP_BUILD=1   reuse dist/
//
// RESUMABLE: each person is a PERSISTENT browser profile under test/.tmp/diana-profiles/ (git-ignored), so the wallet
// key and the Approver's encrypted key survive a stop; test/.tmp/diana-state.json (git-ignored: it holds the test
// Approver passphrases) says which steps are done; docs/diana-<deployment>-run.json (no secrets) is rewritten after EVERY step with
// what the page showed, the tx hashes the pages broadcast (captured from their own network traffic) and the seconds the
// step took. Every wait has an explicit timeout, and every step a hard limit: a stall fails fast with a message.
//
// Brand-new user A: wallet key -> Approver key + backup -> fees from the testnet fee faucet helper (standing in for the
// official faucet's sign-in) -> register the Approver key from the page -> recovery sheet; the safe account registers
// itself in the Approver -> OPEN ACCOUNT + log in in one approval -> test fUSD to the deposit box, credited by the keeper
// (started here) -> send 25 with the wallet key -> wallet-key withdraw refused -> Approver withdraw -> big send held 24 h
// -> pay link, claimed by user B in a second browser profile -> Thief view -> close the chain login -> Thief view again
// (the contract's refusal and the chain's admission refusal). Diana TESTNET only.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { JsonRpcProvider, Wallet, formatUnits } from "ethers";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WEB, "../..");
const DOCS = resolve(WEB, "docs");
const TMP = resolve(WEB, "test/.tmp");
mkdirSync(DOCS, { recursive: true }); mkdirSync(TMP, { recursive: true });
if (!process.env.KEEL_ENV_FILE) throw new Error("set KEEL_ENV_FILE to the absolute path of the dev account's env file");
const TWO = process.env.KEEL_TWO_ORIGIN === "1";
const NET = process.env.KEEL_DEPLOYMENT || "diana-m4";
const TAG = TWO ? "two-origin-" : "";
const PREFIX = `diana-${NET.replace(/^diana-/, "")}-` + TAG; // diana-m4-run.json, diana-m4-1-....png
const STATE = resolve(TMP, `${PREFIX}state.json`);
const RUN = resolve(DOCS, `${PREFIX}run.json`);
const PROFILES = resolve(TMP, `${PREFIX}profiles`);
const base = "http://localhost:4173";
const approverOrigin = TWO ? "http://127.0.0.1:4174" : base;
const vite = resolve(WEB, "node_modules/vite/bin/vite.js");
const EVM_RPC = "https://evm-testnet.qore.host";
const GROUPS = ["onboardA", "moneyA", "claimB", "newA", "thief"];
const want = process.argv.slice(2).filter((a) => GROUPS.includes(a));
const log = (...a) => console.log(`[diana ${new Date().toISOString().slice(11, 19)}]`, ...a);
const W = 90_000; // every single wait
const STEP_LIMIT = 300_000; // every step

if (process.env.KEEL_FRESH === "1") { rmSync(STATE, { force: true }); rmSync(PROFILES, { recursive: true, force: true }); rmSync(RUN, { force: true }); }
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { done: {}, users: {} };
const run = existsSync(RUN) ? JSON.parse(readFileSync(RUN, "utf8")) : { network: NET, chainId: 9800, twoOrigin: TWO, app: base, approver: approverOrigin, startedAt: new Date().toISOString(), sessions: [], steps: [], txs: [], faucet: [], users: {} };
const saveState = () => writeFileSync(STATE, JSON.stringify(state, null, 2));
const saveRun = () => writeFileSync(RUN, JSON.stringify(run, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const imp = (p) => import(new URL("file:///" + resolve(REPO, p).replace(/\\/g, "/")).href);
const faucet = await imp("scripts/keeper/faucet.mjs");
const klib = await imp("scripts/keeper/lib.mjs");
await klib.guard();
const manifest = klib.loadManifest(NET);
const dev = klib.live.devAccount();
const session = { startedAt: new Date().toISOString(), devQorAtStart: klib.toQor(await klib.live.uqor(dev.qor)), groups: want.length ? want : GROUPS };
run.sessions.push(session);

// ------------------------------------------------------------------ build and serve (vite preview has the /lcd proxy)
const children = [];
const env = { ...process.env, VITE_KEEL_NETWORK: NET };
const build = (mode, extra = {}) => { const r = spawnSync(process.execPath, [vite, "build", ...(mode ? ["--mode", mode] : []), "--logLevel", "error"], { cwd: WEB, env: { ...env, ...extra }, stdio: "inherit", timeout: 300_000 }); if (r.status !== 0) throw new Error("build failed"); };
if (process.env.KEEL_SKIP_BUILD !== "1") { if (TWO) { build("app", { VITE_APPROVER_ORIGIN: approverOrigin }); build("approver", { VITE_APP_ORIGINS: base }); } else build(null); }
if (TWO) {
  children.push(spawn(process.execPath, [vite, "preview", "--outDir", "dist/app", "--port", "4173", "--strictPort"], { cwd: WEB, env, stdio: "ignore" }));
  children.push(spawn(process.execPath, [vite, "preview", "--outDir", "dist/approver", "--port", "4174", "--strictPort", "--host", "127.0.0.1"], { cwd: WEB, env, stdio: "ignore" }));
} else children.push(spawn(process.execPath, [vite, "preview", "--port", "4173", "--strictPort"], { cwd: WEB, env, stdio: "ignore" }));
const stopAll = () => { for (const c of children) { try { c.kill(); } catch { /* gone */ } } };
process.on("exit", stopAll);
for (const u of TWO ? [base, approverOrigin + "/approve.html"] : [base]) {
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) { try { ok = (await fetch(u, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* starting */ } if (!ok) await new Promise((r) => setTimeout(r, 500)); }
  if (!ok) { stopAll(); throw new Error(`preview server ${u} did not start`); }
}
session.lcdCheck = {};
for (const o of [...new Set([base, approverOrigin])]) {
  const r = await fetch(o + "/lcd/cosmos/base/tendermint/v1beta1/node_info", { signal: AbortSignal.timeout(15_000) });
  session.lcdCheck[o] = { status: r.status, network: (await r.json().catch(() => ({})))?.default_node_info?.network };
}
log("lcd rewrite", JSON.stringify(session.lcdCheck));

// ------------------------------------------------------------------ the keeper, as a child process
const keeperLog = [];
const keeper = spawn(process.execPath, [resolve(REPO, "scripts/keeper/keeper.mjs"), "--deployment", NET, "--every", "4"], { cwd: REPO, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
children.push(keeper);
keeper.stdout.on("data", (b) => { for (const line of String(b).split(/\r?\n/).filter(Boolean)) { try { const j = JSON.parse(line); keeperLog.push(j); run.keeper = [...(run.keeper ?? []), j].slice(-200); if (j.event !== "keeper-ready") log("keeper", line); } catch { log("keeper", line); } } });
keeper.stderr.on("data", (b) => log("keeper stderr", String(b).trim()));
for (let i = 0; i < 240 && !keeperLog.some((k) => k.event === "keeper-ready"); i++) await new Promise((r) => setTimeout(r, 500));
if (!keeperLog.some((k) => k.event === "keeper-ready")) { stopAll(); throw new Error("keeper did not start"); }

// ------------------------------------------------------------------ steps
let current = null;
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${what} took more than ${ms / 1000} s`)), ms))]);
async function step(id, name, fn) {
  if (state.done[id]) { log(`skip ${id} (done)`); return; }
  const s = { id, name, startedAt: new Date().toISOString(), txs: [], shown: null };
  current = s;
  const t0 = Date.now();
  log(`--- ${id}: ${name}`);
  try { s.shown = (await within(fn(s), STEP_LIMIT, id)) ?? null; s.result = "PASS"; state.done[id] = true; saveState(); } catch (e) { s.result = "FAIL"; s.error = String(e?.message ?? e).slice(0, 600); throw e; } finally {
    s.seconds = Math.round((Date.now() - t0) / 100) / 10;
    run.steps = run.steps.filter((x) => !(x.id === id && x.result === "FAIL")).concat([s]);
    current = null;
    saveRun();
    log(`    ${s.result} in ${s.seconds} s${s.shown ? ": " + String(s.shown).slice(0, 240) : ""}`);
  }
}
const faucetLog = (x) => { run.faucet.push({ step: current?.id ?? null, ...x }); current?.txs.push({ who: "faucet (dev account)", kind: x.event, hash: x.cosmosTx ?? x.tx }); log("faucet", JSON.stringify(x)); };

function watch(context, who) {
  context.on("response", async (res) => {
    try {
      const req = res.request();
      if (req.method() !== "POST") return;
      const url = req.url();
      if (url.startsWith(EVM_RPC)) {
        const body = JSON.parse(req.postData() ?? "{}");
        const calls = Array.isArray(body) ? body : [body];
        const ids = new Set(calls.filter((c) => c.method === "eth_sendRawTransaction").map((c) => c.id));
        if (!ids.size) return;
        const out = await res.json();
        for (const o of (Array.isArray(out) ? out : [out]).filter((x) => ids.has(x.id))) { // a batch also carries other calls
          const rec = { who, kind: "evm", hash: o.result ?? null, refused: o.error ? o.error.message : null, step: current?.id ?? null, at: new Date().toISOString() };
          run.txs.push(rec); current?.txs.push(rec);
          log(`    tx ${who} ${rec.hash ?? "REFUSED BY THE CHAIN: " + rec.refused}`);
        }
      } else if (/\/lcd\/cosmos\/tx\/v1beta1\/txs$/.test(url)) {
        const tr = (await res.json())?.tx_response;
        const rec = { who, kind: "cosmos", hash: tr?.txhash ?? null, code: tr?.code, rawLog: tr?.code ? tr.raw_log : undefined, step: current?.id ?? null, at: new Date().toISOString() };
        run.txs.push(rec); current?.txs.push(rec);
        log(`    cosmos ${who} ${rec.hash} code ${rec.code}`);
      }
    } catch { /* not JSON */ }
  });
}

// ------------------------------------------------------------------ people (persistent profiles)
const channel = process.env.KEEL_BROWSER ?? "msedge";
const consoleErrors = [];
const shot = async (p, name) => { await p.screenshot({ path: resolve(DOCS, PREFIX + name), fullPage: true, timeout: 30_000 }); log("    screenshot", PREFIX + name); return PREFIX + name; };
/** The address a console error came from, without its query string (a pay link carries its secret there). */
const where = (m) => { const u = String(m.location()?.url ?? "").split("?")[0].split("#")[0]; return u ? ` [${u}]` : ""; };
const people = [];
async function person(who) {
  const ctx = await chromium.launchPersistentContext(resolve(PROFILES, who), { channel, headless: true, viewport: { width: 1100, height: 900 }, acceptDownloads: true });
  watch(ctx, who);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.setDefaultTimeout(W);
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`${who} app: ${m.text()}${where(m)}`); });
  state.users[who] = state.users[who] ?? {};
  const p = { who, ctx, page, u: state.users[who] };
  const isAp = (pg) => /approve\.html/.test(pg.url());
  ctx.on("page", (pg) => { pg.setDefaultTimeout(W); pg.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`${who} approver: ${m.text()}${where(m)}`); }); });
  /** The Approver window (the app opens it); waits for it if it is not open yet. */
  p.ap = async () => {
    // a popup starts as about:blank and navigates; poll the context's pages for the Approver document
    for (const t0 = Date.now(); Date.now() - t0 < W;) {
      const open = ctx.pages().find((pg) => isAp(pg) && !pg.isClosed());
      if (open) { if (!open.__sized) { await open.setViewportSize({ width: 520, height: 880 }); open.__sized = true; } return open; }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`TIMEOUT: the Approver window did not open within ${W / 1000} s`);
  };
  p.approve = async (name) => {
    const ap = await p.ap();
    await ap.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: W });
    if (name) await shot(ap, name);
    const field = ap.getByLabel("Passphrase");
    if (await field.count()) await field.fill(p.u.pass);
    await ap.getByRole("button", { name: "Approve", exact: true }).click();
  };
  people.push(p);
  await page.goto(base + "/#/", { timeout: W });
  return p;
}

async function onboard(p, { sheet, shots, fund }) {
  const { page, who } = p;
  await step(`${who}.walletKey`, `${who}: make the wallet key`, async () => {
    await page.getByRole("button", { name: "Make the wallet key" }).click();
    await page.getByRole("button", { name: "Open the Approver" }).waitFor();
    return "wallet key made (in this browser profile, under a non-extractable key)";
  });
  await step(`${who}.approverKey`, `${who}: create the Approver key and its backup`, async () => {
    const apP = p.ap();
    await page.getByRole("button", { name: "Open the Approver" }).click();
    const ap = await apP;
    p.u.pass = (await ap.getByLabel("Generated passphrase").textContent()).trim();
    saveState();
    if (shots) await shot(ap, "1-approver-create.png");
    await ap.getByLabel("I have written my passphrase down").check();
    await ap.getByRole("button", { name: "Create the Approver key" }).click();
    const dlP = ap.waitForEvent("download", { timeout: W });
    await ap.getByRole("button", { name: "Download backup file" }).click();
    const file = resolve(TMP, `${PREFIX}${who}.keelkey`);
    await (await dlP).saveAs(file);
    await ap.getByLabel("Check the backup: choose the file you downloaded").setInputFiles(file);
    await ap.getByLabel("Passphrase").fill(p.u.pass);
    await ap.getByRole("button", { name: "Check the backup" }).click();
    await ap.getByText("Your Approver key is ready").waitFor();
    return "Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted";
  });
  await step(`${who}.fund`, `${who}: fund the new account with test QOR for fees (testnet fee faucet helper)`, async () => {
    const qor1 = (await page.getByLabel("Your QoreChain address").textContent()).trim();
    p.u.qor1 = qor1; p.u.address = klib.evmOf(qor1); saveState();
    run.users[who] = { ...(run.users[who] ?? {}), address: p.u.address, qor1 };
    if (shots) await shot(page, "2-fund-address.png");
    await faucet.fundQor(qor1, fund, { log: faucetLog });
    await page.getByRole("button", { name: "Register with the Approver" }).waitFor();
    return `the page showed ${qor1}; ${fund} test QOR sent by the faucet helper; the page noticed the funds by itself`;
  });
  await step(`${who}.register`, `${who}: register the quantum-safe (Approver) key from the page`, async () => {
    await page.getByRole("button", { name: "Register with the Approver" }).click();
    await p.approve(shots ? "3-approver-register.png" : null);
    await page.getByRole("heading", { name: /5\. Write down your recovery sheet/ }).waitFor();
    return "MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key";
  });
  if (sheet) {
    await step(`${who}.sheet`, `${who}: recovery sheet; the safe account registers its own key in the Approver`, async () => {
      const apP = p.ap();
      await page.getByRole("button", { name: "Make the sheet in the Approver" }).click();
      const ap = await apP;
      const words = (await ap.getByRole("list", { name: "Recovery words" }).locator("li").allTextContents()).map((w) => w.trim());
      await ap.getByRole("button", { name: "I've written them down" }).click();
      for (let n = 1; n <= 24; n++) { const f = ap.getByLabel(`Word ${n}`, { exact: true }); if (await f.count()) await f.fill(words[n - 1]); }
      await ap.getByRole("button", { name: "Confirm" }).click();
      const safeQor = (await ap.getByLabel("Safe account QoreChain address").textContent()).trim();
      p.u.safe = klib.evmOf(safeQor); saveState();
      run.users[who].safeAccount = p.u.safe;
      if (shots) await shot(ap, "4-approver-safe-account.png");
      await faucet.fundQor(safeQor, 0.3, { log: faucetLog });
      await ap.getByText("Recovery sheet set").waitFor({ timeout: 240_000 });
      await page.getByTestId("safe-acceptance").getByText("It has accepted").waitFor({ timeout: 120_000 });
      await page.getByRole("button", { name: "Open and log in" }).waitFor();
      if (shots) await shot(page, "4b-safe-accepted.png");
      return `safe account ${p.u.safe}: 0.3 test QOR from the faucet helper; the Approver window registered its key, opened a short window, sent acceptAsSafe from the safe address and closed the window by itself; the page shows "It has accepted"`;
    });
  } else {
    await step(`${who}.sheet`, `${who}: skip the recovery sheet`, async () => {
      await page.getByRole("button", { name: "Skip for now" }).click();
      await page.getByRole("button", { name: "Open and log in" }).waitFor();
      return "skipped (Keel keeps this user at 50 fUSD or less until a sheet is set)";
    });
  }
  await step(`${who}.open`, `${who}: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval)`, async () => {
    await page.getByRole("button", { name: "Open and log in" }).click();
    await p.approve(shots ? "5-approver-open-and-login.png" : null);
    await page.getByText(/^Logged in · /).waitFor({ timeout: 150_000 });
    await page.waitForTimeout(1500);
    if (shots) await shot(page, "6-home-logged-in.png");
    return `one approval; the status pill says "${(await page.getByText(/^Logged in · /).textContent()).trim()}"`;
  });
}

let exitCode = 0;
const doGroup = (g) => (!want.length || want.includes(g));
try {
  const A = await person("A");
  if (doGroup("onboardA")) await onboard(A, { sheet: true, shots: true, fund: Number(process.env.KEEL_FUND_A ?? 1.5) });
  const page = A.page;
  if (doGroup("moneyA")) {
    await step("A.deposit", "A: test fUSD into the deposit address; the keeper credits it", async () => {
      await page.goto(base + "/#/");
      await faucet.mintToBox(A.u.address, 2000, { manifest, log: faucetLog });
      await page.getByText("Waiting to be credited").waitFor({ timeout: 20_000 }).then(() => shot(page, "7-deposit-waiting.png")).catch(() => null);
      await page.getByTestId("balance").filter({ hasText: "2,000.00" }).waitFor({ timeout: 120_000 });
      await page.waitForTimeout(1500);
      await shot(page, "8-home-credited.png");
      const flush = keeperLog.filter((k) => k.event === "flushed" && k.owner === A.u.address).pop();
      if (flush) current.txs.push({ who: "keeper", kind: "evm", hash: flush.tx, what: "KeelLedger.flush", gasUsed: flush.gasUsed });
      return `balance ${await page.getByTestId("balance").textContent()}${flush ? `; credited by the keeper's flush ${flush.tx}` : ""}`;
    });
    await step("A.send25", "A: send 25 fUSD to a new person with the wallet key alone", async () => {
      await page.goto(base + "/#/send?tab=send");
      await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
      await page.getByLabel("Amount (fUSD)").fill("25");
      await page.getByRole("button", { name: "Send 25.00 fUSD" }).click();
      await page.getByText(/Sent 25\.00 fUSD to /).waitFor();
      await shot(page, "9-send-wallet-key.png");
      return (await page.getByText(/Sent 25\.00 fUSD to /).textContent()).trim();
    });
    const outside = A.u.outside ?? (A.u.outside = Wallet.createRandom().address);
    saveState();
    await step("A.withdrawRefused", "A: withdraw 250 fUSD with the wallet key alone (must be refused)", async () => {
      await page.goto(base + "/#/send?tab=withdraw");
      await page.getByLabel("To (address)").fill(outside);
      await page.getByLabel("Amount (fUSD)").fill("250");
      await page.getByLabel("Use only the wallet key (never ask the Approver)").check();
      await page.getByRole("button", { name: "Withdraw 250.00 fUSD" }).click();
      await page.getByRole("alert").first().waitFor();
      await shot(page, "10-withdraw-refused-wallet-key.png");
      return (await page.getByRole("alert").first().textContent()).replace(/Details.*$/s, "").trim();
    });
    await step("A.withdrawApprover", "A: the same withdrawal, approved in the Approver", async () => {
      await page.goto(base + "/#/send?tab=withdraw");
      await page.getByLabel("To (address)").fill(outside);
      await page.getByLabel("Amount (fUSD)").fill("250");
      await page.getByLabel("Use only the wallet key (never ask the Approver)").setChecked(false); // the form keeps its state
      await page.getByRole("button", { name: "Approve withdrawing 250.00 fUSD" }).click();
      const ap = await A.ap();
      await ap.getByRole("button", { name: "Approve", exact: true }).waitFor();
      run.withdrawText = await ap.getByTestId("signed-text").first().textContent();
      await A.approve("11-approver-withdraw.png");
      await page.getByText(/Withdrawal of 250\.00 fUSD/).waitFor();
      return (await page.getByText(/Withdrawal of 250\.00 fUSD/).textContent()).trim();
    });
    await step("A.heldSend", "A: big send (1,200 fUSD) to a new person: approved, then held 24 hours", async () => {
      await page.goto(base + "/#/send?tab=send");
      await page.getByLabel("To (address)").fill(Wallet.createRandom().address);
      await page.getByLabel("Amount (fUSD)").fill("1200");
      await page.getByRole("button", { name: "Approve sending 1,200.00 fUSD" }).click();
      await A.approve(null);
      await page.getByText(/Waiting 24 hours \(item \d+\)/).waitFor();
      const t = (await page.getByText(/Waiting 24 hours/).textContent()).trim();
      await page.goto(base + "/#/");
      await page.getByTestId("waiting").waitFor();
      await page.waitForTimeout(1500);
      await shot(page, "12-held-send-waiting.png");
      return t + " | Home, Waiting: " + (await page.getByTestId("waiting").textContent()).replace(/\s+/g, " ").trim();
    });
    await step("A.payLink", "A: create a pay link for 20 fUSD (wallet key)", async () => {
      await page.goto(base + "/#/send?tab=link");
      await page.getByLabel("Amount (fUSD)").fill("20");
      await page.getByRole("button", { name: "Create pay link" }).click();
      await page.getByTestId("pay-link").waitFor();
      A.u.link = (await page.getByTestId("pay-link").textContent()).trim();
      saveState();
      await shot(page, "13-pay-link.png");
      return "link created: " + A.u.link.replace(/s=0x[0-9a-f]+/, "s=<secret>");
    });
  }
  if (doGroup("claimB")) {
    const B = await person("B");
    await onboard(B, { sheet: false, shots: false, fund: 0.5 });
    await step("B.claim", "B: open A's pay link in the second browser profile and claim it (commit, then reveal)", async () => {
      if (!A.u.link) throw new Error("no pay link saved: run group moneyA first");
      await B.page.goto(A.u.link);
      await B.page.getByRole("button", { name: "Claim" }).click();
      await B.page.getByText("The money is in your account.").waitFor({ timeout: 150_000 });
      await shot(B.page, "14-claimed-by-second-profile.png");
      await B.page.goto(base + "/#/");
      await B.page.getByTestId("balance").filter({ hasText: "20.00" }).waitFor();
      return "Claimed: \"The money is in your account.\"; B's balance " + (await B.page.getByTestId("balance").textContent());
    });
  }
  if (doGroup("newA")) {
    const poolSection = (sym) => page.getByTestId(`pool-${sym}`);
    await step("A.swap", "A: swap 50 fUSD for fETH inside Keel (wallet key if the limits allow, else the Approver)", async () => {
      await page.goto(base + "/#/swap");
      await page.getByLabel("Amount (fUSD)").fill("50");
      await page.getByTestId("swap-quote").waitFor({ timeout: 60_000 });
      const quote = (await page.getByTestId("quote-out").textContent()).trim();
      const btn = page.getByRole("button", { name: /^(Swap with the wallet key|Approve the swap in your Approver)$/ });
      const label = (await btn.textContent()).trim();
      await shot(page, "18-swap-quote.png");
      await btn.click();
      if (/Approver/.test(label)) await A.approve("19-approver-swap-text.png");
      await page.getByText(/Swapped 50\.00\s+fUSD for /).waitFor({ timeout: 120_000 });
      await shot(page, "20-swapped.png");
      return `quote ${quote} (button: "${label}"); ` + (await page.getByText(/Swapped 50\.00\s+fUSD for /).textContent()).trim();
    });
    await step("A.earnAdd", "A: add liquidity (20 fUSD plus the matching fETH) to the fETH pool with the Approver", async () => {
      await page.goto(base + "/#/earn");
      const sec = poolSection("fETH");
      await sec.waitFor({ timeout: 60_000 });
      await sec.getByLabel("fUSD to add").fill("20");
      await sec.getByRole("status").filter({ hasText: /^Adds / }).waitFor({ timeout: 60_000 });
      await shot(page, "21-earn-add-quote.png");
      await sec.getByRole("button", { name: "Add with your Approver" }).click();
      await A.approve("22-approver-add-liquidity.png");
      await sec.getByText(/Added about /).waitFor({ timeout: 120_000 });
      await page.waitForTimeout(2500);
      await shot(page, "23-earn-position.png");
      return `${(await sec.getByText(/Added about /).textContent()).trim()} | position: ${(await sec.getByTestId("position-amounts").textContent()).trim()}`;
    });
    await step("A.earnRemove", "A: take 25% of the position out again (wallet key if allowed)", async () => {
      await page.goto(base + "/#/earn");
      const sec = poolSection("fETH");
      await sec.getByRole("button", { name: "25%" }).click();
      const btn = sec.getByRole("button", { name: /^Remove with (the wallet key|your Approver)$/ });
      await btn.waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1500);
      const label = (await btn.textContent()).trim();
      await btn.click();
      if (/Approver/.test(label)) await A.approve(null);
      await sec.getByText(/Took 25% out/).waitFor({ timeout: 120_000 });
      await shot(page, "24-earn-removed.png");
      return `${label}: ${(await sec.getByText(/Took 25% out/).textContent()).trim()}`;
    });
    await step("A.borrowRaise", "A: Borrowing screen: request a limit raise (Approver), see the 48 h wait", async () => {
      await page.goto(base + "/#/borrow");
      await page.getByTestId("borrow-limit").waitFor({ timeout: 60_000 });
      const before = (await page.getByTestId("borrow-limit").textContent()).trim();
      await page.getByLabel("New limit (fUSD)").fill("100");
      await page.getByRole("button", { name: "Request the raise with your Approver" }).click();
      await A.approve("25-approver-borrow-raise.png");
      await page.getByTestId("borrow-countdown").waitFor({ timeout: 120_000 });
      await shot(page, "26-borrow-waiting.png");
      return `limit before ${before}; ${(await page.getByTestId("borrow-countdown").textContent()).trim()}; limit now ${(await page.getByTestId("borrow-limit").textContent()).trim()}`;
    });
    await step("A.borrowCancel", "A: cancel the waiting raise with the wallet key", async () => {
      await page.getByRole("button", { name: "Cancel the raise" }).click();
      await page.getByText(/Raise \d+ cancelled\./).waitFor({ timeout: 120_000 });
      await page.getByTestId("borrow-no-pending").waitFor({ timeout: 60_000 });
      await shot(page, "27-borrow-cancelled.png");
      return `${(await page.getByText(/Raise \d+ cancelled\./).textContent()).trim()} | limit ${(await page.getByTestId("borrow-limit").textContent()).trim()}`;
    });
  }
  if (doGroup("thief")) {
    await step("A.thief1", "A: Thief view while logged in (only the wallet key; every attempt against the real chain)", async () => {
      await page.goto(base + "/#/thief");
      await page.getByRole("button", { name: "The wallet key has leaked" }).click();
      await page.getByRole("button", { name: "Try everything a thief would" }).click();
      await page.getByText(/Total taken: /).waitFor({ timeout: 240_000 });
      await page.waitForTimeout(800);
      await shot(page, "15-thief-view.png");
      run.thief1 = (await page.getByTestId("thief-attempts").locator("li").allTextContents()).map((s) => s.replace(/\s+/g, " ").trim());
      return (await page.getByText(/Total taken: /).textContent()).trim();
    });
    await step("A.freeze", "A: Freeze now (wallet key freezes the account; the Approver closes the chain login)", async () => {
      await page.goto(base + "/#/safety");
      await page.getByRole("button", { name: /Freeze now|Freeze$/ }).first().click();
      await A.approve(null);
      await page.getByText(/Your account is frozen/).first().waitFor({ timeout: 120_000 });
      await page.getByRole("button", { name: "Unfreeze with your Approver" }).waitFor({ timeout: 60_000 });
      await shot(page, "16-frozen-logged-out.png");
      return (await page.getByText(/Your account is frozen/).first().textContent()).trim();
    });
    await step("A.thief2", "A: Thief view on the frozen account: refused by the contract, and also by the chain at admission if the freeze closed the chain login", async () => {
      await page.goto(base + "/#/");
      await page.waitForTimeout(1000);
      await page.goto(base + "/#/thief");
      await page.getByRole("button", { name: "The wallet key has leaked" }).click();
      await page.getByRole("button", { name: "Try everything a thief would" }).click();
      await page.getByText(/Total taken: /).waitFor({ timeout: 240_000 });
      await page.waitForTimeout(800);
      await shot(page, "17-thief-view-logged-out.png");
      run.thief2 = (await page.getByTestId("thief-attempts").locator("li").allTextContents()).map((s) => s.replace(/\s+/g, " ").trim());
      return (await page.getByText(/Total taken: /).textContent()).trim();
    });
    await step("A.unfreeze", "A: unfreeze with the Approver", async () => {
      await page.goto(base + "/#/safety");
      await page.getByRole("button", { name: "Unfreeze with your Approver" }).click();
      // When the freeze also closed the chain login, unfreezing takes two approvals: open the login, then UNFREEZE.
      for (let i = 0; i < 3; i++) {
        await A.approve(null);
        const unfrozen = page.getByText(/Unfrozen/).first().waitFor({ timeout: 120_000 }).then(() => true);
        const asksAgain = (async () => { await page.waitForTimeout(5000); const ap = await A.ap(); await ap.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 110_000 }); return false; })();
        unfrozen.catch(() => {}); asksAgain.catch(() => {});
        if (await Promise.race([unfrozen, asksAgain])) break;
      }
      await page.getByText(/Unfrozen/).first().waitFor({ timeout: 120_000 });
      await shot(page, "28-unfrozen.png");
      return (await page.getByText(/Unfrozen/).first().textContent()).trim();
    });
    await step("A.closeLogin", "A: close the chain login with the Approver (QoreChain itself then refuses the browser's wallet key)", async () => {
      await page.goto(base + "/#/safety");
      await page.getByRole("button", { name: "Close the chain login" }).click();
      await A.approve(null);
      await page.getByText(/chain login is closed/).waitFor({ timeout: 120_000 });
      await shot(page, "29-chain-login-closed.png");
      return (await page.getByText(/chain login is closed/).textContent()).trim();
    });
    await step("A.thief3", "A: Thief view again, chain login closed: refused by the chain at admission", async () => {
      await page.goto(base + "/#/");
      await page.waitForTimeout(1000);
      await page.goto(base + "/#/thief");
      await page.getByRole("button", { name: "The wallet key has leaked" }).click();
      await page.getByRole("button", { name: "Try everything a thief would" }).click();
      await page.getByText(/Total taken: /).waitFor({ timeout: 240_000 });
      await page.waitForTimeout(800);
      await shot(page, "30-thief-view-chain-login-closed.png");
      run.thief3 = (await page.getByTestId("thief-attempts").locator("li").allTextContents()).map((s) => s.replace(/\s+/g, " ").trim());
      return (await page.getByText(/Total taken: /).textContent()).trim();
    });
  }
  log("DONE");
} catch (e) {
  exitCode = 1;
  log("FAILED:", e.message);
  for (const p of people) {
    await p.page.screenshot({ path: resolve(DOCS, `${PREFIX}failure-${p.who}-app.tmp.png`), fullPage: true, timeout: 15_000 }).catch(() => {});
    const ap = p.ctx.pages().find((pg) => /approve\.html/.test(pg.url()));
    if (ap) await ap.screenshot({ path: resolve(DOCS, `${PREFIX}failure-${p.who}-approver.tmp.png`), fullPage: true, timeout: 15_000 }).catch(() => {});
  }
} finally {
  try {
    const rpc = new JsonRpcProvider(EVM_RPC, 9800, { staticNetwork: true, batchMaxCount: 1 });
    for (const t of run.txs.filter((x) => x.kind === "evm" && x.hash && x.gasUsed === undefined)) {
      try {
        const [tx, rc] = await within(Promise.all([rpc.getTransaction(t.hash), rpc.getTransactionReceipt(t.hash)]), 20_000, "receipt");
        Object.assign(t, { status: rc?.status, block: rc?.blockNumber, to: tx?.to, gasLimit: String(tx?.gasLimit), gasUsed: String(rc?.gasUsed), feeQOR: rc ? formatUnits(rc.gasUsed * rc.gasPrice, 18) : null, windowValueQOR: tx ? formatUnits(tx.gasLimit * (tx.maxFeePerGas ?? 0n), 18) : null, selector: tx?.data?.slice(0, 10) });
      } catch (e) { t.receiptError = String(e?.message ?? e).slice(0, 200); }
    }
    for (const t of run.txs.filter((x) => x.kind === "cosmos" && x.hash && x.code === 0 && !x.height)) {
      try { const r = await within(klib.live.rest(`/cosmos/tx/v1beta1/txs/${t.hash}`), 20_000, "cosmos tx"); const x = r.json?.tx_response; Object.assign(t, { height: x?.height, gasUsed: x?.gas_used, msg: x?.tx?.body?.messages?.[0]?.["@type"] }); } catch { /* keep */ }
    }
    for (const [who, u] of Object.entries(state.users)) {
      if (!u.qor1) continue;
      try { run.users[who] = { ...(run.users[who] ?? {}), windowAtEnd: klib.live.windowSummary(await klib.live.windowOf(u.qor1)), qorLeft: klib.toQor(await klib.live.uqor(u.qor1)) }; } catch { /* keep */ }
    }
    session.consoleErrors = consoleErrors;
    session.endedAt = new Date().toISOString();
    session.devQorAtEnd = klib.toQor(await klib.live.uqor(dev.qor));
    run.totalStepSeconds = run.steps.filter((s) => s.result === "PASS").reduce((s, x) => s + x.seconds, 0);
  } catch (e) { log("finishing:", e.message); }
  saveRun();
  log("run record:", RUN);
  process.on("unhandledRejection", () => {}); // playwright reports the closing popup as a rejected navigation
  for (const p of people) await within(p.ctx.close(), 15_000, "close browser").catch(() => {});
  stopAll();
  process.exit(exitCode);
}
