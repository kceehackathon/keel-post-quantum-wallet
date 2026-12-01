"use strict";
// Approver protocol (ARCHITECTURE 3.3): the message schema shared by the app and the Approver, and the
// ApproverTransport implementations. The app side imports THIS file only; the Approver's key-handling logic is in
// approver/core.js, which the app bundle must never import (test unit.app_bundle_never_imports_approver_modules).
//
// The schema carries no text to display and nothing the Approver must believe: a request names a chain, an app
// contract, an account and the exact bytes to be signed (EVM calldata or Cosmos sign bytes). The Approver checks each
// against its OWN bundled manifest and renders or decodes the bytes itself. So the same Approver logic can sit behind
// any transport, on this origin, another origin or another device, with no contract change:
//   phase 1 SameOriginTransport   window.open('/approve.html') + postMessage, exact origin and source checks, per-request id
//   phase 2 CrossOriginTransport  the same messages to a different, pinned origin (both sides pin each other)
//   phase 3 RelayTransport        a phone PWA via an encrypted relay (interface only in S1; see the class)
//
// Request  {protocol, type: "request", id, kind, chainId, account, calldata?, app?, items?, hint?}
//   kind "evm-call"      app (KeelAccounts or Guardians), calldata = 0x ABI calldata with an EMPTY PQAuth.sig
//   kind "window-open"   calldata = 0x hybrid v2 sign bytes of a MsgOpenEVMWindow tx (no app)
//   kind "window-close"  calldata = 0x hybrid v2 sign bytes of a MsgCloseEVMWindow tx (no app)
//   kind "register-key"  calldata = 0x UTF-8 bytes of the chain's possession-proof text (no app)
//   kind "bundle"        items = 2..4 of the above (without protocol/type/id/chainId/account), ONE approval (login)
//   hint                 optional free text from the page; the Approver never displays it as what is signed
// Response {protocol, type: "response", id, ok: true, sigs: [0x...]}  (one signature per item, in order)
//        | {protocol, type: "response", id, ok: false, error: {code, message}}
// Ready    {protocol, type: "ready"}  posted by the Approver document to its opener once it listens.
//
// Public facts (replaces the app-level "keel-approver-setup/1" message): how the app learns the Approver's PUBLIC key,
// the recovery-sheet tip and the safe account it made (and the safe account's public key). Never a secret.
//   FactsRequest {protocol, type: "facts-request", id}                  app -> Approver (answered like a request)
//   Facts        {protocol, type: "facts", id?, chainId, account, publicKey, sheetTip, safeAccount, safePublicKey}
//                                                                        Approver -> app: the answer (id = the request's) or
//                                                                        an unsolicited push after setup (no id)
// Origin- and window-pinned like every response: the app accepts Facts only from the pinned Approver origin AND from
// the window it opened itself (PostMessageTransport.openPage / request); the Approver posts them only to its allowed
// app origins. The facts are claims, not authority: the app re-checks the key against pqcKeyStatus after registration,
// and the Approver itself refuses OPEN ACCOUNT / SET SAFE ACCOUNT with any sheet it did not make (core.js, SheetNotOwn).
const { hex, randomBytes } = require("../bytes");

const PROTOCOL = "keel-approver/1";
const KINDS = Object.freeze(["evm-call", "window-open", "window-close", "register-key", "bundle"]);
const LEAF_KINDS = Object.freeze(["evm-call", "window-open", "window-close", "register-key"]);
const MAX_CALLDATA_BYTES = 32 * 1024;
const MAX_HINT = 280;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HEXDATA = /^0x([0-9a-fA-F]{2})+$/;
const ID = /^[0-9a-f]{32}$/;

class ProtocolError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "ProtocolError"; this.code = code; }
}
const bad = (m) => { throw new ProtocolError("BadRequest", m); };

/** A fresh 128-bit request id (lowercase hex). */
const newRequestId = () => hex(randomBytes(16)).slice(2);

function checkLeaf(it, where) {
  const allowed = it.kind === "evm-call" ? ["kind", "app", "calldata"] : ["kind", "calldata"];
  for (const k of Object.keys(it)) if (!allowed.includes(k)) bad(`${where}: field ${k} not allowed for ${it.kind}`);
  if (!LEAF_KINDS.includes(it.kind)) bad(`${where}: kind ${it.kind}`);
  if (it.kind === "evm-call" && !(typeof it.app === "string" && ADDR.test(it.app))) bad(`${where}: app`);
  if (typeof it.calldata !== "string" || !HEXDATA.test(it.calldata)) bad(`${where}: calldata must be 0x hex`);
  if ((it.calldata.length - 2) / 2 > MAX_CALLDATA_BYTES) bad(`${where}: calldata too long`);
  if (it.kind === "evm-call" && it.calldata.length < 10) bad(`${where}: calldata has no selector`);
  return Object.freeze(it.kind === "evm-call" ? { kind: it.kind, app: it.app, calldata: it.calldata.toLowerCase() } : { kind: it.kind, calldata: it.calldata.toLowerCase() });
}

/**
 * Validate a request (strict: unknown fields are refused, so a page cannot smuggle a "text to show").
 * @returns {Readonly<{id: string, kind: string, chainId: number, account: string, items: ReadonlyArray<object>, hint?: string}>}
 *   normalised: every request becomes a list of items (one for a leaf kind).
 */
function validateRequest(msg) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) bad("not an object");
  if (msg.protocol !== PROTOCOL || msg.type !== "request") bad("not a Keel Approver request");
  const top = ["protocol", "type", "id", "kind", "chainId", "account", "hint", ...(msg.kind === "bundle" ? ["items"] : msg.kind === "evm-call" ? ["app", "calldata"] : ["calldata"])];
  for (const k of Object.keys(msg)) if (!top.includes(k)) bad(`field ${k} not allowed`);
  if (typeof msg.id !== "string" || !ID.test(msg.id)) bad("id");
  if (!KINDS.includes(msg.kind)) bad(`kind ${msg.kind}`);
  if (!Number.isSafeInteger(msg.chainId)) bad("chainId");
  if (typeof msg.account !== "string" || !ADDR.test(msg.account)) bad("account");
  if (msg.hint !== undefined && (typeof msg.hint !== "string" || msg.hint.length > MAX_HINT)) bad("hint");
  let items;
  if (msg.kind === "bundle") {
    if (!Array.isArray(msg.items) || msg.items.length < 2 || msg.items.length > 4) bad("bundle needs 2..4 items");
    items = msg.items.map((it, i) => { if (!it || typeof it !== "object" || it.kind === "bundle") bad(`items[${i}]`); return checkLeaf({ ...it }, `items[${i}]`); });
  } else {
    const leaf = { kind: msg.kind, calldata: msg.calldata };
    if (msg.kind === "evm-call") leaf.app = msg.app;
    items = [checkLeaf(leaf, "request")];
  }
  return Object.freeze({ id: msg.id, kind: msg.kind, chainId: msg.chainId, account: msg.account, items: Object.freeze(items), ...(msg.hint !== undefined ? { hint: msg.hint } : {}) });
}

/** Build a request message (app side). `fields` = {kind, chainId, account, app?, calldata?, items?, hint?}. */
function makeRequest(fields) {
  const msg = { protocol: PROTOCOL, type: "request", id: fields.id ?? newRequestId(), ...fields };
  validateRequest(msg);
  return msg;
}

const okResponse = (id, sigs) => ({ protocol: PROTOCOL, type: "response", id, ok: true, sigs });
const errResponse = (id, code, message) => ({ protocol: PROTOCOL, type: "response", id, ok: false, error: { code: String(code), message: String(message).slice(0, 500) } });

const FACT_FIELDS = ["protocol", "type", "id", "chainId", "account", "publicKey", "sheetTip", "safeAccount", "safePublicKey"];
const PK_HEX = /^0x[0-9a-f]{5184}$/; // ML-DSA-87 public key, 2,592 bytes
const TIP = /^0x[0-9a-f]{64}$/;

/**
 * Validate a Facts message (strict). `expect.chainId` / `expect.id` pin it to this app's chain and request.
 * @returns {Readonly<{chainId: number, account: string, publicKey: string, sheetTip: string|null, safeAccount: string|null, safePublicKey: string|null}>}
 */
function validateFacts(msg, expect = {}) {
  const badF = (m) => { throw new ProtocolError("BadFacts", m); };
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.protocol !== PROTOCOL || msg.type !== "facts") badF("not a Keel Approver facts message");
  for (const k of Object.keys(msg)) if (!FACT_FIELDS.includes(k)) badF(`field ${k} not allowed`);
  if (msg.id !== undefined && (typeof msg.id !== "string" || !ID.test(msg.id))) badF("id");
  if (expect.id !== undefined && msg.id !== expect.id) badF("not the answer to this request");
  if (!Number.isSafeInteger(msg.chainId) || (expect.chainId !== undefined && msg.chainId !== expect.chainId)) badF("chainId");
  if (typeof msg.account !== "string" || !ADDR.test(msg.account)) badF("account");
  if (typeof msg.publicKey !== "string" || !PK_HEX.test(msg.publicKey.toLowerCase())) badF("publicKey");
  const tip = msg.sheetTip ?? null, safe = msg.safeAccount ?? null, spk = msg.safePublicKey ?? null;
  if (tip !== null && (typeof tip !== "string" || !TIP.test(tip.toLowerCase()))) badF("sheetTip");
  if (safe !== null && (typeof safe !== "string" || !ADDR.test(safe))) badF("safeAccount");
  if ((tip === null) !== (safe === null)) badF("sheetTip and safeAccount come together");
  if (spk !== null && (typeof spk !== "string" || !PK_HEX.test(spk.toLowerCase()) || safe === null)) badF("safePublicKey");
  return Object.freeze({ chainId: msg.chainId, account: msg.account, publicKey: msg.publicKey.toLowerCase(), sheetTip: tip && tip.toLowerCase(), safeAccount: safe, safePublicKey: spk && spk.toLowerCase() });
}

/** Build a Facts message (Approver side). */
function makeFacts(f, id) {
  const msg = { protocol: PROTOCOL, type: "facts", ...(id ? { id } : {}), chainId: f.chainId, account: f.account, publicKey: f.publicKey, sheetTip: f.sheetTip ?? null, safeAccount: f.safeAccount ?? null, safePublicKey: f.safePublicKey ?? null };
  validateFacts(msg);
  return msg;
}

/** Validate a response for request `id` with `n` items; returns the signatures or throws the Approver's refusal. */
function readResponse(msg, id, n) {
  if (!msg || msg.protocol !== PROTOCOL || msg.type !== "response" || msg.id !== id) throw new ProtocolError("BadResponse", "not the response to this request");
  if (msg.ok === false) throw new ProtocolError(msg.error?.code ?? "Refused", msg.error?.message ?? "refused");
  if (msg.ok !== true || !Array.isArray(msg.sigs) || msg.sigs.length !== n || !msg.sigs.every((s) => typeof s === "string" && HEXDATA.test(s))) throw new ProtocolError("BadResponse", "malformed signatures");
  return msg.sigs;
}

// ------------------------------------------------------------------ transports (app side)

/**
 * postMessage client used by phases 1 and 2. It pins the peer origin for sending (targetOrigin) AND receiving
 * (event.origin) and also requires event.source to be the window it opened, so neither another tab nor a frame on
 * the pinned origin can answer for the Approver. Each request has a fresh 128-bit id; responses with any other id
 * are ignored; a request times out.
 */
class PostMessageTransport {
  /**
   * @param {{self: object, peerOrigin: string, approverUrl: string, timeoutMs?: number, windowName?: string, readyTimeoutMs?: number}} o
   *   self: the app's window; approverUrl: absolute URL or path of approve.html on peerOrigin.
   */
  constructor(o) {
    if (!o || !o.self || typeof o.peerOrigin !== "string") throw new ProtocolError("BadTransport", "self and peerOrigin are required");
    if (!/^https?:\/\/[^/]+$/.test(o.peerOrigin)) throw new ProtocolError("BadTransport", "peerOrigin must be scheme://host[:port] with no path");
    this.self = o.self; this.peerOrigin = o.peerOrigin; this.url = o.approverUrl; this.name = o.windowName ?? "keel-approver";
    this.timeoutMs = o.timeoutMs ?? 10 * 60_000; this.readyTimeoutMs = o.readyTimeoutMs ?? 30_000;
    this.peer = null; this.ready = null; this.pending = new Map(); this.rejected = 0;
    this.factListeners = new Set();
    this._onMessage = (ev) => this._handle(ev);
    this.self.addEventListener("message", this._onMessage);
  }

  _handle(ev) {
    if (ev.origin !== this.peerOrigin || !this.peer || ev.source !== this.peer) { this.rejected++; return; }
    const d = ev.data;
    if (!d || d.protocol !== PROTOCOL) { this.rejected++; return; }
    if (d.type === "ready") { this._readyResolve?.(); return; }
    if (d.type === "facts" && d.id === undefined) { for (const l of [...this.factListeners]) l(d); return; } // a push after setup
    if (d.type !== "response" && d.type !== "facts") return;
    const p = this.pending.get(d.id);
    if (!p) return; // unknown or already answered id: ignored
    this.pending.delete(d.id);
    clearTimeout(p.timer);
    p.resolve(d);
  }

  async _ensurePeer(route) {
    const url = route ? `${this.url}#/${route}` : this.url;
    if (this.peer && !this.peer.closed && this.ready) {
      if (route) this.self.open(url, this.name); // same window, new page (a hash change: the document stays, so does `ready`)
      return this.ready;
    }
    this.peer = this.self.open(url, this.name);
    if (!this.peer) throw new ProtocolError("PopupBlocked", "the Approver window could not be opened");
    this.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new ProtocolError("Timeout", "the Approver did not start")), this.readyTimeoutMs);
      this._readyResolve = () => { clearTimeout(t); resolve(); };
    });
    return this.ready;
  }

  /**
   * Send a request and wait for its response.
   * @param {object} fields see makeRequest
   * @returns {Promise<string[]>} signatures (0x hex), one per item
   */
  async request(fields) {
    const msg = makeRequest(fields);
    const n = msg.kind === "bundle" ? msg.items.length : 1;
    await this._ensurePeer();
    const resp = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(msg.id); reject(new ProtocolError("Timeout", "no answer from the Approver")); }, this.timeoutMs);
      this.pending.set(msg.id, { resolve, timer });
      this.peer.postMessage(msg, this.peerOrigin);
    });
    return readResponse(resp, msg.id, n);
  }

  /**
   * Open (or re-open) the Approver window at one of its pages (e.g. "create?account=0x...", "sheet"). Only the window
   * opened here may answer or push facts afterwards.
   */
  openPage(route) { const p = this._ensurePeer(route); p.catch(() => {}); return p; }

  /**
   * Ask the Approver for its public facts. Resolves with the validated facts (chain-pinned to `chainId`).
   * @param {{chainId: number}} o
   */
  async facts({ chainId }) {
    await this._ensurePeer();
    const id = newRequestId();
    const resp = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ProtocolError("Timeout", "no answer from the Approver")); }, this.timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.peer.postMessage({ protocol: PROTOCOL, type: "facts-request", id }, this.peerOrigin);
    });
    if (resp.type === "response" && resp.ok === false) throw new ProtocolError(resp.error?.code ?? "Refused", resp.error?.message ?? "refused");
    return validateFacts(resp, { id, chainId });
  }

  /** Subscribe to facts the Approver window pushes after setup (validated against `chainId`). Returns an unsubscribe. */
  onFacts({ chainId }, fn, onBad = () => {}) {
    const l = (d) => { try { fn(validateFacts(d, { chainId })); } catch (e) { onBad(e); } };
    this.factListeners.add(l);
    return () => this.factListeners.delete(l);
  }

  close() { this.self.removeEventListener("message", this._onMessage); for (const p of this.pending.values()) clearTimeout(p.timer); this.pending.clear(); this.factListeners.clear(); }
}

/** Phase 1: the Approver document on the app's own origin. */
class SameOriginTransport extends PostMessageTransport {
  constructor(o = {}) {
    const self = o.self ?? globalThis.window;
    super({ ...o, self, peerOrigin: self.location.origin, approverUrl: o.approverUrl ?? "/approve.html" });
  }
}

/** Phase 2: the Approver on a different, pinned origin (e.g. https://approve.keel.example). */
class CrossOriginTransport extends PostMessageTransport {
  constructor(o) {
    const self = o.self ?? globalThis.window;
    if (!o.approverOrigin || o.approverOrigin === self.location.origin) throw new ProtocolError("BadTransport", "CrossOriginTransport needs a different, pinned Approver origin");
    if (!/^https:\/\//.test(o.approverOrigin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o.approverOrigin)) throw new ProtocolError("BadTransport", "the Approver origin must be https");
    super({ ...o, self, peerOrigin: o.approverOrigin, approverUrl: o.approverUrl ?? o.approverOrigin + "/approve.html" });
  }
}

/**
 * Phase 3 (interface only in S1): a phone PWA. Design, so phase 3 needs no change to messages, Approver logic or
 * contracts: the app shows a QR code with {relayUrl, channelId, appEphemeralX25519Pub}; the phone answers with its
 * own ephemeral X25519 key; both derive an AES-256-GCM key by HKDF-SHA-256 over the X25519 shared secret and both
 * public keys; every request/response above travels as {channelId, seq, iv, ct} through the relay, which sees only
 * ciphertext. A short authentication string (6 digits from the transcript hash) is compared on both screens once.
 */
class RelayTransport {
  constructor() { throw new ProtocolError("NotImplemented", "RelayTransport (phase 3, phone PWA) is specified but not implemented in S1"); }
  // eslint-disable-next-line class-methods-use-this
  async request() { throw new ProtocolError("NotImplemented", "RelayTransport"); }
}

/**
 * In-process transport (tests, Node scripts, CLI): calls an ApproverCore directly with the same messages, so the
 * schema and the checks are identical to the browser path.
 */
class DirectTransport {
  constructor(core) { this.core = core; }
  async request(fields) {
    const msg = makeRequest(fields);
    const resp = await this.core.handle(JSON.parse(JSON.stringify(msg)));
    return readResponse(resp, msg.id, msg.kind === "bundle" ? msg.items.length : 1);
  }
  /** The Approver's public facts (core.facts()), through the same validation as the browser path. */
  async facts({ chainId }) {
    if (typeof this.core.facts !== "function") throw new ProtocolError("NoFacts", "this Approver gives no facts");
    const id = newRequestId();
    const f = await this.core.facts();
    return validateFacts(JSON.parse(JSON.stringify({ ...f, id })), { id, chainId });
  }
  close() {}
}

// ------------------------------------------------------------------ Approver side

/**
 * The Approver document's listener. Accepts messages only from `allowedOrigins` (exact string match on
 * event.origin) that carry a valid request, answers only to the requesting window and origin, refuses a request id
 * it has seen before, and posts {type: "ready"} to its opener on each allowed origin.
 * @param {{self: object, allowedOrigins: string[], handle: (msg: object, meta: {origin: string}) => Promise<object>, facts?: () => Promise<object|null>, onRejected?: (why: string, ev: object) => void}} o
 *   facts: the Approver's public facts (core.facts()); answers "facts-request" messages from the allowed origins.
 */
class ApproverEndpoint {
  constructor(o) {
    if (!Array.isArray(o.allowedOrigins) || o.allowedOrigins.length === 0) throw new ProtocolError("BadTransport", "allowedOrigins required");
    for (const a of o.allowedOrigins) if (!/^https?:\/\/[^/]+$/.test(a)) throw new ProtocolError("BadTransport", `origin ${a}`);
    this.self = o.self; this.allowed = [...o.allowedOrigins]; this.handleFn = o.handle; this.factsFn = o.facts ?? null; this.onRejected = o.onRejected ?? (() => {});
    this.seen = new Set();
    this._onMessage = (ev) => { this._handle(ev).catch(() => {}); };
    this.self.addEventListener("message", this._onMessage);
    const opener = this.self.opener;
    if (opener) for (const origin of this.allowed) opener.postMessage({ protocol: PROTOCOL, type: "ready" }, origin);
  }

  async _handle(ev) {
    if (!this.allowed.includes(ev.origin)) return this.onRejected("origin", ev);
    if (!ev.source || typeof ev.source.postMessage !== "function") return this.onRejected("source", ev);
    const d = ev.data;
    if (d && d.protocol === PROTOCOL && d.type === "facts-request" && typeof d.id === "string" && ID.test(d.id) && Object.keys(d).length === 3) {
      let f = null;
      try { f = this.factsFn ? await this.factsFn() : null; } catch { f = null; }
      ev.source.postMessage(f ? { ...f, id: d.id } : errResponse(d.id, "NoKey", "this Approver has no key yet"), ev.origin);
      return undefined;
    }
    if (!d || d.protocol !== PROTOCOL || d.type !== "request") return this.onRejected("not-a-request", ev);
    let resp;
    if (typeof d.id !== "string" || !ID.test(d.id)) return this.onRejected("id", ev);
    if (this.seen.has(d.id)) resp = errResponse(d.id, "Replay", "this request id was already handled");
    else {
      this.seen.add(d.id);
      try { resp = await this.handleFn(d, { origin: ev.origin }); } catch (e) { resp = errResponse(d.id, e.code ?? "Error", e.message); }
    }
    ev.source.postMessage(resp, ev.origin);
  }

  /** Push the public facts to the opener, on each allowed app origin only (after key creation or a new sheet). */
  pushFacts(f) {
    const opener = this.self.opener;
    if (!opener || !f) return;
    const msg = makeFacts(f);
    for (const origin of this.allowed) opener.postMessage(msg, origin);
  }

  close() { this.self.removeEventListener("message", this._onMessage); }
}

module.exports = {
  PROTOCOL, KINDS, LEAF_KINDS, ProtocolError, newRequestId, validateRequest, makeRequest, okResponse, errResponse, readResponse, validateFacts, makeFacts,
  PostMessageTransport, SameOriginTransport, CrossOriginTransport, RelayTransport, DirectTransport, ApproverEndpoint,
};
