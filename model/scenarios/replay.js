"use strict";
// Replays a JSON scenario file (model/scenarios/files/*.json) through apply(). Numeric strings are base units;
// strings ending in "u" are whole units of 18 decimals ("1500u" = 1500e18). Each step may carry
// "expect": { "ok": true } or { "ok": false, "error": "LimitExceeded", "args": [1] }. A step { "repeat": n,
// "step": {...} } repeats; { "runFor": seconds, "every": s } advances time with pokes. Returns the log.
const fs = require("node:fs");
const path = require("node:path");
const { Keel } = require("../keel");
const { units } = require("../math");
const W = require("../world");

const BIG = new Set(["amount", "amountIn", "minOut", "maxX", "maxU", "minLP", "lp", "minX", "minU", "maxRepay", "priceWad"]);
function decode(v, key) {
  if (Array.isArray(v)) return v.map((x) => decode(x));
  if (v && typeof v === "object") { const o = {}; for (const k in v) o[k] = decode(v[k], k); return o; }
  if (typeof v === "string" && BIG.has(key)) return v.endsWith("u") ? units(v.slice(0, -1), 18) : BigInt(v);
  return v;
}
function load(name) { return JSON.parse(fs.readFileSync(path.join(__dirname, "files", name), "utf8")); }
function replay(spec) {
  const k = new Keel(spec.cfg || {});
  for (const m of spec.markets) k.addMarket(m);
  const log = [];
  const run = (step, i) => {
    if (step.runFor) { W.runFor(k, step.runFor, step.every || 360); return; }
    if (step.repeat) { for (let j = 0; j < step.repeat; j++) run(step.step, i); return; }
    const { expect, note, ...action } = step;
    const r = k.apply(decode(action));
    log.push({ i, type: action.type, ok: r.ok, error: r.error, args: r.args, note });
    if (expect) {
      if (expect.ok !== r.ok || (expect.error && expect.error !== r.error) || (expect.args && JSON.stringify(expect.args) !== JSON.stringify(r.args)))
        throw new Error(`step ${i} (${action.type}${note ? ": " + note : ""}) expected ${JSON.stringify(expect)}, got ${JSON.stringify({ ok: r.ok, error: r.error, args: r.args })}`);
    }
  };
  spec.steps.forEach(run);
  return { k, log };
}
function files() { return fs.readdirSync(path.join(__dirname, "files")).filter((f) => f.endsWith(".json")); }

module.exports = { replay, load, files };
