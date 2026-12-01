"use strict";
// The SessionProvider interface (ARCHITECTURE 3.4, frozen). JSDoc for the shapes, plus a runtime conformance check
// used by session.providers_implement_interface. The contracts never depend on which provider opened the window.
//
// interface SessionProvider {
//   readonly id: "model" | "inpage" | "wallet" | "cli-helper";
//   capabilities(): { registerKey, openWindow, closeWindow, queryWindow: boolean };
//   registerKey({ address, pqPublicKey, proveOwnership(bytes) -> Promise<sig> }): Promise<{ txHash }>;
//   openWindow({ address, blocks, maxTxs, maxValueUqor, allowedTargets, coSign(signBytes, display) -> Promise<sig> }):
//     Promise<{ txHash, openedAtBlock: bigint, untilBlock: bigint }>;
//   closeWindow({ address, coSign }): Promise<{ txHash }>;
//   queryWindow({ address }): Promise<null | { untilBlock: bigint, txsLeft: number, valueLeftUqor: bigint, targets: string[] }>;
// }
//
// `coSign` and `proveOwnership` always route to the Approver. `display` (WindowDisplay) is a convenience for the
// requesting page only: the Approver decodes the sign bytes itself and never shows `display` as what is signed.

/** @typedef {{blocks: number, maxTxs: number, maxValueUqor: bigint, allowedTargets: string[], close?: boolean}} WindowDisplay */

const IDS = Object.freeze(["model", "inpage", "wallet", "cli-helper"]);
const METHODS = Object.freeze(["capabilities", "registerKey", "openWindow", "closeWindow", "queryWindow"]);
const CAPABILITIES = Object.freeze(["registerKey", "openWindow", "closeWindow", "queryWindow"]);

/** Window bounds the Approver enforces (D71) and the SDK defaults. */
const WINDOW_BOUNDS = Object.freeze({ maxBlocks: 17_280, maxTxs: 200, maxValueUqor: 20_000_000n });
const WINDOW_DEFAULTS = Object.freeze({ blocks: 15_000, maxTxs: 120, maxValueUqor: 12_000_000n });
/** START SESSION ends this many blocks before the window (D38). */
const SESSION_MARGIN_BLOCKS = 30;

class ProviderError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "ProviderError"; this.code = code; }
}

/**
 * Check that `p` implements SessionProvider. Throws ProviderError("NotAProvider") listing what is missing.
 * @returns {object} p
 */
function assertSessionProvider(p) {
  const missing = [];
  if (!p || typeof p !== "object") throw new ProviderError("NotAProvider", "not an object");
  if (!IDS.includes(p.id)) missing.push(`id (${String(p.id)})`);
  for (const m of METHODS) if (typeof p[m] !== "function") missing.push(m);
  if (!missing.length) {
    const caps = p.capabilities();
    for (const c of CAPABILITIES) if (typeof caps?.[c] !== "boolean") missing.push(`capabilities().${c}`);
  }
  if (missing.length) throw new ProviderError("NotAProvider", missing.join(", "));
  return p;
}

/** Validate openWindow arguments against the D71 bounds (providers call this before asking for a co-signature). */
function checkWindowArgs(a) {
  if (!Number.isInteger(a.blocks) || a.blocks < 1 || a.blocks > WINDOW_BOUNDS.maxBlocks) throw new ProviderError("BadWindow", `blocks ${a.blocks}`);
  if (!Number.isInteger(a.maxTxs) || a.maxTxs < 1 || a.maxTxs > WINDOW_BOUNDS.maxTxs) throw new ProviderError("BadWindow", `maxTxs ${a.maxTxs}`);
  if (typeof a.maxValueUqor !== "bigint" || a.maxValueUqor <= 0n || a.maxValueUqor > WINDOW_BOUNDS.maxValueUqor) throw new ProviderError("BadWindow", `maxValueUqor ${a.maxValueUqor}`);
  if (!Array.isArray(a.allowedTargets) || a.allowedTargets.length < 1 || a.allowedTargets.length > 16) throw new ProviderError("BadWindow", "allowedTargets");
  for (const t of a.allowedTargets) if (!/^0x[0-9a-f]{40}$/.test(t)) throw new ProviderError("BadWindow", `target ${t} must be lowercase 0x`);
  if (typeof a.coSign !== "function") throw new ProviderError("BadWindow", "coSign missing");
}

module.exports = { IDS, METHODS, CAPABILITIES, WINDOW_BOUNDS, WINDOW_DEFAULTS, SESSION_MARGIN_BLOCKS, ProviderError, assertSessionProvider, checkWindowArgs };
