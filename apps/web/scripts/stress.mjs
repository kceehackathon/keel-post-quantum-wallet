// Worst-case screenshots from the design fixture (scripts/stress/: the real screens with made-up data, no chain).
// Starts the Vite dev server on port 5199 for this run only, shoots, and stops it. For design review only.
//
//   node scripts/stress.mjs                       the standard set, into docs/redesign/stress/
//   node scripts/stress.mjs --out DIR name=QUERY#ROUTE[@WIDTH] ...    any shots, into DIR
//   (KEEL_BROWSER=chrome to use Chrome instead of Edge)
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 5199;
const base = `http://localhost:${PORT}/scripts/stress/index.html`;
const args = process.argv.slice(2);
const oi = args.indexOf("--out");
const OUT = oi >= 0 ? resolve(args[oi + 1]) : resolve(WEB, "docs/redesign/stress");
const custom = args.filter((a, i) => a.includes("=") && i !== oi + 1);
const STANDARD = [
  "home-stress=s=stress#/@390", "home-stress-desktop=s=stress#/@1440", "home-empty=s=empty#/@390",
  "swap-stress=s=stress#/swap@320", "send-links-stress=s=stress#/send?tab=link@320", "safety-stress=s=stress#/safety@390",
  "earn-stress=s=stress#/earn@390", "approver-long=ap=long@390", "approver-batch=ap=batch@320",
];
const shots = (custom.length ? custom : STANDARD).map((s) => {
  const [name, rest] = s.split(/=(.*)/s);
  const [target, w] = rest.split("@");
  const [query, route = "/"] = target.split("#");
  return { name, query, route, width: Number(w || 1440) };
});
mkdirSync(OUT, { recursive: true });
const log = (...a) => console.log("[stress]", ...a);

const server = spawn(process.execPath, [resolve(WEB, "node_modules/vite/bin/vite.js"), "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" });
let browser = null;
const problems = [];
try {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(base)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 500)); }
  browser = await chromium.launch({ channel: process.env.KEEL_BROWSER ?? "msedge", headless: true });
  const page = await browser.newPage();
  page.on("pageerror", (e) => problems.push("page error: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push("console: " + m.text().slice(0, 300)); });
  for (const s of shots) {
    const height = s.width <= 480 ? 844 : 900;
    await page.setViewportSize({ width: s.width, height });
    await page.goto(`${base}?${s.query}#${s.route}`);
    await page.waitForTimeout(1500); // quotes and earnings are debounced
    if (s.query.includes("type=")) { const [, v] = /type=([^&]*)/.exec(s.query); await page.locator("input.amount-input").first().fill(decodeURIComponent(v)).catch(() => {}); await page.waitForTimeout(900); }
    if (s.query.includes("tip=1")) { await page.locator(".tip-btn").first().click().catch(() => {}); await page.waitForTimeout(300); }
    if (s.query.includes("open=1")) { await page.locator("details > summary").first().click().catch(() => {}); await page.waitForTimeout(300); }
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (wide > 0) problems.push(`${s.name}: ${wide}px wider than the ${s.width}px viewport`);
    await page.screenshot({ path: resolve(OUT, s.name + ".png"), fullPage: true });
    log(s.name);
  }
} catch (e) {
  problems.push("FAILED: " + e.message);
  process.exitCode = 1;
} finally {
  log(problems.join("\n") || "no problems seen");
  await browser?.close().catch(() => {});
  server.kill();
}
