"use strict";
// Deployment manifest (deployments/<network>.json, schema deployments/schema.json; ARCHITECTURE 2.3).
// Browser-safe: there is no file loading here. Node callers `require("../../deployments/<net>.json")`; the web app
// and the Approver import the JSON at build time, so the Approver's manifest is BUNDLED with its build (A3.3 step 1)
// and is never taken from a request or fetched at run time.
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const LOWER = /^0x[0-9a-f]{40}$/;
const TOP = ["network", "chainId", "milestone", "deployer", "contracts", "tokens", "windowTargets", "buildHash", "deployedAt", "txHashes", "explorer", "pools", "constructorArgs", "sealed", "admin", "stages", "gas"]; // admin: legacy manifests only
const REQUIRED = ["network", "chainId", "milestone", "deployer", "contracts", "tokens", "windowTargets", "buildHash", "deployedAt"];
const REQUIRED_CONTRACTS = ["KeelAccounts", "KeelLedger", "KeelRender", "KeelPolicy", "KeelParams"];
/** Cosmos chain id of the lane that opens windows for each EVM chain id. 31337 has no Cosmos lane (model only). */
const COSMOS_CHAIN = Object.freeze({ 9800: "qorechain-diana", 31337: "keel-local-model" });
const MAX_WINDOW_TARGETS = 16;

class ManifestError extends Error {
  constructor(message) { super(`BadManifest: ${message}`); this.name = "ManifestError"; this.code = "BadManifest"; }
}

/**
 * Validate a manifest against the schema's rules and return a frozen copy with lookup helpers.
 * @param {object} m parsed JSON
 * @param {{requiredContracts?: string[]}} [opts] override the required contract list (tests with partial systems)
 */
function parseManifest(m, opts = {}) {
  const fail = (s) => { throw new ManifestError(s); };
  if (!m || typeof m !== "object" || Array.isArray(m)) fail("not an object");
  for (const k of Object.keys(m)) if (!TOP.includes(k)) fail(`unknown field ${k}`);
  for (const k of REQUIRED) if (!(k in m)) fail(`missing ${k}`);
  if (typeof m.network !== "string" || !/^[a-z0-9-]+$/.test(m.network)) fail("network");
  if (!(m.chainId in COSMOS_CHAIN)) fail(`chainId ${m.chainId}`);
  if (typeof m.milestone !== "string" || !/^M[0-5]$/.test(m.milestone)) fail("milestone");
  if (!ADDR.test(m.deployer)) fail("deployer");
  if (!m.contracts || typeof m.contracts !== "object") fail("contracts");
  for (const [n, a] of Object.entries(m.contracts)) { if (!/^[A-Z][A-Za-z0-9]*$/.test(n)) fail(`contract name ${n}`); if (!ADDR.test(a)) fail(`address of ${n}`); }
  for (const n of opts.requiredContracts ?? REQUIRED_CONTRACTS) if (!m.contracts[n]) fail(`contract ${n} missing`);
  if (!m.tokens || typeof m.tokens !== "object" || !m.tokens.fUSD) fail("tokens.fUSD missing");
  const ids = new Set();
  for (const [sym, t] of Object.entries(m.tokens)) {
    if (!t || typeof t !== "object") fail(`token ${sym}`);
    for (const k of Object.keys(t)) if (!["address", "decimals", "assetId"].includes(k)) fail(`token ${sym} field ${k}`);
    if (!ADDR.test(t.address)) fail(`token ${sym} address`);
    if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) fail(`token ${sym} decimals`);
    if (t.assetId !== undefined) { if (!Number.isInteger(t.assetId) || t.assetId < 0 || t.assetId > 255 || ids.has(t.assetId)) fail(`token ${sym} assetId`); ids.add(t.assetId); }
  }
  if (!Array.isArray(m.windowTargets) || m.windowTargets.length < 1 || m.windowTargets.length > MAX_WINDOW_TARGETS) fail("windowTargets size");
  if (new Set(m.windowTargets).size !== m.windowTargets.length) fail("windowTargets duplicates");
  for (const a of m.windowTargets) if (!LOWER.test(a)) fail(`windowTargets entry ${a} is not lowercase`);
  if (!m.windowTargets.includes(m.contracts.KeelAccounts?.toLowerCase())) fail("windowTargets must list KeelAccounts");
  if (typeof m.buildHash !== "string" || !/^0x[0-9a-f]{64}$/.test(m.buildHash)) fail("buildHash");
  if (typeof m.deployedAt !== "string" || Number.isNaN(Date.parse(m.deployedAt))) fail("deployedAt");
  const deep = JSON.parse(JSON.stringify(m));
  return Object.freeze({
    ...deep,
    cosmosChainId: COSMOS_CHAIN[m.chainId],
    contracts: Object.freeze(deep.contracts),
    tokens: Object.freeze(deep.tokens),
    windowTargets: Object.freeze(deep.windowTargets),
  });
}

/** The asset registry as the manifest states it: id -> {symbol, decimals, token}. Tokens without assetId are skipped. */
function assetsOf(manifest) {
  const out = new Map();
  for (const [symbol, t] of Object.entries(manifest.tokens)) if (t.assetId !== undefined) out.set(t.assetId, Object.freeze({ symbol, decimals: t.decimals, token: t.address }));
  return out;
}

/** True when `addr` is one of the named contracts of the manifest (case-insensitive). */
function isContract(manifest, name, addr) {
  const a = manifest.contracts[name];
  return !!a && typeof addr === "string" && a.toLowerCase() === addr.toLowerCase();
}

module.exports = { parseManifest, assetsOf, isContract, ManifestError, COSMOS_CHAIN, MAX_WINDOW_TARGETS };
