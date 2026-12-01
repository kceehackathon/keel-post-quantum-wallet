"use strict";
// P15: sdk/keel must be browser-safe (ARCHITECTURE 2.3): no Node built-ins, no Buffer, no node: imports, in every file
// shipped under sdk/keel AND every local file they import, transitively (this reaches scripts/lib/qore-cosmos.mjs).
// The scan reads the sources (comments stripped), follows require(), import ... from, export ... from and import(),
// and allows only the declared browser-safe packages.
const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const { builtinModules } = require("node:module");

const ROOT = path.join(__dirname, "../../..");
const SDK = path.join(ROOT, "sdk", "keel");
const ALLOWED_PACKAGES = [/^ethers$/, /^@noble\/hashes\/[a-z0-9]+\.js$/, /^@noble\/post-quantum\/[a-z0-9-]+\.js$/, /^@scure\/bip39(\/wordlists\/english\.js)?$/, /^hash-wasm$/];
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")]));

/** Remove comments, keeping strings, template literals and regex-ish text intact enough for specifier search. */
function stripComments(src) {
  let out = "", i = 0, q = null;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (q) { out += c; if (c === "\\") { out += n ?? ""; i += 2; continue; } if (c === q) q = null; i++; continue; }
    if (c === "/" && n === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === "/" && n === "/") { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; }
    if (c === '"' || c === "'" || c === "`") q = c;
    out += c; i++;
  }
  return out;
}

const SPEC = [/\brequire\(\s*(["'])([^"']+)\1\s*\)/g, /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g, /\bimport\s+[^"';]*?\bfrom\s*(["'])([^"']+)\1/g, /\bexport\s+[^"';]*?\bfrom\s*(["'])([^"']+)\1/g, /\bimport\s*(["'])([^"']+)\1/g];

/** Scan one source text: specifiers and forbidden globals. */
function scanSource(src) {
  const code = stripComments(src);
  const specs = new Set();
  for (const re of SPEC) for (const m of code.matchAll(re)) specs.add(m[2]);
  const problems = [];
  if (/\bBuffer\b/.test(code)) problems.push("uses Buffer");
  if (/\b__dirname\b|\b__filename\b/.test(code)) problems.push("uses __dirname/__filename");
  if (/\brequire\.resolve\b/.test(code)) problems.push("uses require.resolve");
  for (const line of code.split("\n")) if (/\bprocess\b/.test(line) && !/typeof process !== "undefined"/.test(line)) problems.push(`uses process without a typeof guard: ${line.trim().slice(0, 80)}`);
  return { specs: [...specs], problems };
}

function resolveLocal(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base, base + ".js", base + ".mjs", path.join(base, "index.js")]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return null;
}

/** Transitive scan from `entries`. @returns {{files: string[], violations: string[]}} */
function scan(entries) {
  const seen = new Set(), violations = [], queue = [...entries];
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    if (f.endsWith(".json")) continue;
    const { specs, problems } = scanSource(fs.readFileSync(f, "utf8"));
    for (const p of problems) violations.push(`${path.relative(ROOT, f)}: ${p}`);
    for (const s of specs) {
      if (s.startsWith(".")) {
        const r = resolveLocal(f, s);
        if (!r) violations.push(`${path.relative(ROOT, f)}: cannot resolve ${s}`);
        else queue.push(r);
      } else if (s.startsWith("node:") || BUILTINS.has(s) || BUILTINS.has(s.split("/")[0])) violations.push(`${path.relative(ROOT, f)}: Node built-in ${s}`);
      else if (!ALLOWED_PACKAGES.some((re) => re.test(s))) violations.push(`${path.relative(ROOT, f)}: package ${s} is not on the browser-safe list`);
    }
  }
  return { files: [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join("/")).sort(), violations };
}

const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(js|mjs|cjs)$/.test(e.name) ? [path.join(d, e.name)] : []));

describe("P15 browser safety", function () {
  it("sdk.no_node_builtins_static_scan", () => {
    // the scanner itself catches each kind of violation
    for (const bad of ['const fs = require("fs");', 'const c = require("node:crypto");', 'import { readFileSync } from "node:fs";', 'import p from "path";', 'const x = await import("child_process");',
      "const b = Buffer.from([1]);", "const d = __dirname;", "const e = process.env.X;", 'export { x } from "os";']) {
      const { specs, problems } = scanSource(bad);
      const flagged = problems.length > 0 || specs.some((s) => s.startsWith("node:") || BUILTINS.has(s));
      expect(flagged, bad).to.equal(true);
    }
    expect(scanSource('// require("fs")\n/* import x from "node:fs" */ const s = "https://x"; // Buffer').specs).to.deep.equal([]);

    const shipped = walk(SDK);
    expect(shipped.length).to.be.at.least(15);
    const { files, violations } = scan(shipped);
    expect(violations, violations.join("\n")).to.deep.equal([]);
    // every shipped file was scanned, and the transitive closure reached the wrapped encoder outside sdk/keel
    for (const f of shipped) expect(files).to.include(path.relative(ROOT, f).split(path.sep).join("/"));
    expect(files).to.include("scripts/lib/qore-cosmos.mjs");
    expect(files.filter((f) => !f.startsWith("sdk/keel/"))).to.deep.equal(["scripts/lib/qore-cosmos.mjs"]); // never the Buffer-based base sdk/*.js
    console.log(`      scanned ${files.length} files (${shipped.length} shipped under sdk/keel + transitive local imports): 0 violations`);

    // the app entry point never reaches the Approver's key-handling modules (P16 unit.app_bundle_never_imports_approver_modules)
    const app = scan([path.join(SDK, "index.js")]).files;
    for (const f of ["sdk/keel/approver/core.js", "sdk/keel/envelope.js", "sdk/keel/sheet.js", "sdk/keel/approver/index.js"]) expect(app, f).to.not.include(f);
    expect(app).to.include("sdk/keel/approver/protocol.js");
  });
});
