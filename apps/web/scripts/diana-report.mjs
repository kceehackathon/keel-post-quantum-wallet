// Print the step table of a Diana run record (docs/diana-m4-run.json) as Markdown, for docs/LIVE_APP_RUN.md.
//   node scripts/diana-report.mjs [docs/diana-m4-run.json]
import { readFileSync } from "node:fs";
const run = JSON.parse(readFileSync(process.argv[2] ?? new URL("../docs/diana-m4-run.json", import.meta.url), "utf8"));
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const byHash = new Map(run.txs.filter((t) => t.hash).map((t) => [t.hash, t]));
const txCell = (t0) => {
  const t = { ...t0, ...(byHash.get(t0.hash) ?? {}) };
  if (t.kind === "evm" && !t.hash) return `REFUSED BY THE CHAIN (${esc(t.refused).slice(0, 160)})`;
  const h = t.hash ? `\`${t.hash}\`` : "";
  const extra = t.kind === "evm" ? ` ${t.who} EVM${t.status === 0 ? " status 0" : ""}${t.gasUsed ? `, gas used ${Number(t.gasUsed).toLocaleString("en")}${t.gasLimit ? ` of limit ${Number(t.gasLimit).toLocaleString("en")}` : ""}` : ""}` : t.kind === "cosmos" ? ` ${t.who} Cosmos${t.msg ? " " + t.msg.split(".").pop() : ""}${t.code ? " code " + t.code : ""}` : ` ${t.who ?? ""} ${t.kind ?? ""}`;
  return h + extra;
};
console.log("| # | Step | Result | What the page showed | Transactions | Seconds |");
console.log("|---|---|---|---|---|---|");
run.steps.forEach((s, i) => {
  const txs = s.txs.map(txCell).join("<br>") || "—";
  console.log(`| ${i + 1} | ${esc(s.name)} | ${s.result === "PASS" ? "MEASURED: PASS" : "FAIL: " + esc(s.error).slice(0, 200)} | ${esc(s.shown)} | ${txs} | ${s.seconds} |`);
});
const pass = run.steps.filter((s) => s.result === "PASS");
console.log(`\nTotal of the passed steps: ${pass.reduce((a, s) => a + s.seconds, 0).toFixed(1)} s`);
