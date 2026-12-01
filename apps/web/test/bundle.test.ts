// unit.app_bundle_never_imports_approver_modules (ADV): (1) the lint rule exists and fires; (2) the built app bundle
// (build:app, the app document alone) contains none of the Approver-only code; (3) the same markers ARE in the
// Approver bundle, so the scan is not vacuous.
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ESLint } from "eslint";

const WEB = resolve(__dirname, "..");
// Strings that exist only in the Approver-only modules: envelope (AAD), sheet (HKDF labels), core (refusal text),
// the Approver document marker, hash-wasm's Argon2, and the BIP-39 word list.
export const MARKERS = ["KEEL APPROVER KEY v1|", "KEEL/SHEET/CHAIN/v1", "KEEL/SAFE/MLDSA/v1", "disagree about what you are signing", "KEEL-APPROVER-DOCUMENT", "argon2id", "abandon\nability\nable"];

const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
function build(mode: string, outDir: string) {
  const r = spawnSync(process.execPath, [resolve(WEB, "node_modules/vite/bin/vite.js"), "build", "--mode", mode, "--outDir", outDir, "--logLevel", "error"], { cwd: WEB, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`vite build --mode ${mode} failed: ${r.stderr}`);
  return files(resolve(WEB, outDir)).filter((f) => /\.(js|html|css)$/.test(f)).map((f) => ({ f, text: readFileSync(f, "utf8") }));
}

describe("bundle boundary", () => {
  it("unit.app_bundle_never_imports_approver_modules", async () => {
    // (1) lint: the real sources are clean, and a forbidden import in an app file is an error.
    const eslint = new ESLint({ cwd: WEB });
    const real = await eslint.lintFiles(["src/app/**/*.{ts,tsx}", "src/shared/**/*.{ts,tsx}"]);
    expect(real.flatMap((r) => r.messages.filter((m) => m.severity === 2))).toEqual([]);
    for (const bad of [
      'import sdk from "keel-sdk/approver";',
      'import { ApproverController } from "../approver/controller";',
      'import env from "../../../../sdk/keel/envelope.js";',
      'import core from "../../../../sdk/keel/approver/core.js";',
      'import { argon2id } from "hash-wasm";',
      'import { generateMnemonic } from "@scure/bip39";',
    ]) {
      const [res] = await eslint.lintText(bad + "\nexport const x = 1;\n", { filePath: resolve(WEB, "src/app/__lint_probe__.ts") });
      expect(res.messages.some((m) => m.ruleId === "no-restricted-imports"), bad).toBe(true);
    }
    // (2) the app-only build has none of the markers.
    const app = build("app", "test/.tmp/app-bundle");
    expect(app.some((x) => x.f.endsWith("index.html"))).toBe(true);
    expect(app.some((x) => x.f.endsWith("approve.html"))).toBe(false);
    for (const m of MARKERS) for (const x of app) expect(x.text.includes(m), `${m} found in ${x.f}`).toBe(false);
    // (3) ... and the Approver build has every one of them.
    const ap = build("approver", "test/.tmp/approver-bundle");
    for (const m of MARKERS) expect(ap.some((x) => x.text.includes(m)), `${m} missing from the Approver bundle`).toBe(true);
  });
});
