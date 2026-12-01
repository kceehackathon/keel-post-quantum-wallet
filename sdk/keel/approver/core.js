"use strict";
// The Approver's logic (ARCHITECTURE 3.3). APPROVER DOCUMENT ONLY: the app bundle must never import this file (it
// handles the strong key). Transport-independent: it receives a request message and returns a response message.
//
// evm-call   1. chainId and app checked against the Approver's OWN bundled manifest (app = KeelAccounts or Guardians);
//               the account must be the Approver's own account.
//            2. app.render(account, calldata) by eth_call on EVERY configured RPC endpoint.
//            3. the same text from the Approver's own encoder (sdk/keel/render.js), with the asset registry taken from the
//               manifest and the OPEN ACCOUNT key hash taken from the Approver's own key.
//            4. all byte-identical, or nothing is signed (D53: two-way with one endpoint, three-way with two).
//            5. the screen shows the CONTRACT's text verbatim; any page-supplied hint is dropped.
//            6. on approval: deterministic ML-DSA-87 over exactly those bytes, self-verified.
// window-open / window-close: the hybrid v2 sign bytes are decoded here (session/cosmos.js) and checked: chain,
//            message type, sender and signer = own account, blocks <= 17,280, max_txs <= 200, max_value <= 20 QOR
//            (D71), native_only false, no validator/staking/IBC lists, allowed_targets exactly the manifest's
//            windowTargets (lowercase, same order), one signer, fee in uqor at most FEE_CAP_UQOR.
// register-key: the possession text must name the manifest's Cosmos chain, algorithm 1, the own account and the
//            Approver's own public key.
// bundle:    every item is checked first; one approval covers all (login = window + START SESSION).
// OPEN ACCOUNT / SET SAFE ACCOUNT: refused (SheetNotOwn) when they would commit a recovery-sheet tip or safe account that
//            is not the sheet THIS Approver made (o.sheet): whoever holds that sheet could move the whole account.
// facts():   the Approver's PUBLIC facts (account, public key, sheet tip, safe account and its public key), for the
//            protocol's facts message; never a secret.
const { Interface, getBytes, getAddress } = require("ethers");
const { hex, unhex, equal, zeroize } = require("../bytes");
const pqkey = require("../pqkey");
const rj = require("../render");
const pools = require("../pools");
const ct = require("../cleartext");
const cosmos = require("../session/cosmos");
const { assetsOf, isContract } = require("../deployments");
const { WINDOW_BOUNDS } = require("../session/provider");
const P = require("./protocol");

const ACCOUNTS_IFACE = new Interface(require("../abi").ABI.IKeelAccounts);
const SEL_OPEN = ACCOUNTS_IFACE.getFunction("open").selector;
const SEL_SET_SAFE = ACCOUNTS_IFACE.getFunction("setSafeAccount").selector;
const ZERO32 = "0x" + "00".repeat(32);
const ZERO20 = "0x" + "00".repeat(20);
/** Diana's measured block time (DEPLOY_RUNBOOK 1), for "about N hours" in the window text. */
const BLOCK_SECONDS = 1.433;
const SHEET_NOT_OWN = "This would commit a recovery sheet or safe account that this Approver did not make. Whoever holds that sheet could move your whole account. Nothing was signed.";

/** "about 6 hours" / "about 40 minutes" for a number of blocks. */
function aboutDuration(blocks) {
  const s = Number(blocks) * BLOCK_SECONDS;
  if (s < 90 * 60) { const m = Math.max(1, Math.round(s / 60)); return `about ${m} minute${m === 1 ? "" : "s"}`; }
  const h = Math.round(s / 3600);
  return `about ${h} hour${h === 1 ? "" : "s"}`;
}
/** uqor -> "12 QOR" / "0.08 QOR" (at most 2 decimals, rounded up so the screen never understates a cost). */
function qorWords(uqor) {
  const cents = (BigInt(uqor) + 9_999n) / 10_000n;
  const whole = cents / 100n, frac = cents % 100n;
  const f = frac.toString().padStart(2, "0").replace(/0$/, "");
  return `${whole}${frac ? "." + f : ""} QOR`;
}

const FEE_CAP_UQOR = 1_000_000n; // 1 QOR: a register / window / close tx costs about 0.06-0.09 QOR (DEPLOY_RUNBOOK 2.3-2.4)
const MISMATCH = "Keel and this Approver disagree about what you are signing. Nothing was signed.";
const RENDER_IFACE = new Interface(["function render(address account, bytes call) view returns (bytes)"]);

class ApproverError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "ApproverError"; this.code = code; }
}
const refuse = (code, m) => { throw new ApproverError(code, m); };

/**
 * Holds the decrypted seed in a closure for at most `idleMs` without use (A3.2: 5 minutes, or until the tab hides),
 * then overwrites it. See bytes.zeroize for what overwriting does and does not achieve in JavaScript.
 */
class SeedHolder {
  constructor({ idleMs = 5 * 60_000 } = {}) { this.idleMs = idleMs; this._seed = null; this._timer = null; }
  get unlocked() { return this._seed !== null; }
  /** Take ownership of `seed` (the caller must not keep a reference). */
  set(seed) {
    if (!(seed instanceof Uint8Array) || seed.length !== pqkey.SEED_LEN) throw new RangeError("seed");
    this.lock();
    this._seed = seed;
    this._touch();
  }
  _touch() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.lock(), this.idleMs);
    if (this._timer && typeof this._timer.unref === "function") this._timer.unref();
  }
  /** Run fn(seed) while unlocked; resets the idle timer. */
  use(fn) {
    if (!this._seed) throw new ApproverError("Locked", "the Approver is locked");
    this._touch();
    return fn(this._seed);
  }
  lock() { clearTimeout(this._timer); this._timer = null; if (this._seed) zeroize(this._seed); this._seed = null; }
  /** Call from document.visibilitychange when the tab hides. */
  onHidden() { this.lock(); }
}

/**
 * Create the Approver core.
 * @param {object} o
 * @param {object} o.manifest parsed manifest (deployments.parseManifest), bundled with the Approver build
 * @param {string} o.account the Approver's own account (0x)
 * @param {Uint8Array} o.publicKey the Approver key's public key (from the envelope's seed at creation; pkHash checked)
 * @param {Array<{call: (tx: {to: string, data: string}) => Promise<string>}>} o.rpcs the EVM endpoints in the Approver's settings (>= 1)
 * @param {SeedHolder} o.seeds unlocked seed holder
 * @param {(screen: object) => Promise<boolean>} o.confirm shows the screen and resolves true only on "Approve"
 * @param {() => Promise<void>} [o.unlock] called when the holder is locked (asks for the passphrase)
 * @param {(screen: object) => Promise<object>} [o.context] fetches the "not part of what you sign" context (KeelLens etc.)
 * @param {() => any} [o.sheet] returns (or resolves to) the recovery sheet THIS Approver made, as
 *   null | {sheetTip, safeAccount, safePublicKey?} (public parts only, never the words). OPEN ACCOUNT and SET SAFE ACCOUNT
 *   with any other tip or safe account are refused (SheetNotOwn).
 */
function createApprover(o) {
  if (!o.manifest || !o.account || !(o.publicKey instanceof Uint8Array) || !Array.isArray(o.rpcs) || o.rpcs.length < 1 || !o.seeds || typeof o.confirm !== "function") {
    throw new ApproverError("BadConfig", "manifest, account, publicKey, rpcs (>= 1), seeds and confirm are required");
  }
  const manifest = o.manifest;
  const account = getAddress(o.account);
  const qor = cosmos.qorOf(account);
  const ownPkHash = pqkey.pkHash(o.publicKey);
  const assets = assetsOf(manifest);
  const ctx = {
    chainId: manifest.chainId,
    assetInfo: (id) => { const a = assets.get(Number(id)); if (!a) throw new rj.RenderError("UnknownAsset", `asset ${id}`); return a; },
    keyHashOf: (a) => { if (a.toLowerCase() !== account.toLowerCase()) throw new rj.RenderError("NoPqKey", a); return ownPkHash; },
  };

  async function checkEvmCall(item) {
    if (!(isContract(manifest, "KeelAccounts", item.app) || isContract(manifest, "Guardians", item.app))) refuse("AppNotInManifest", `${item.app} is not KeelAccounts or Guardians in this Approver's manifest`);
    let local;
    // R2 (SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL): the pool's token, read by THIS Approver from KeelPools
    // in its own manifest on each of its own endpoints (they must agree), never taken from the request
    let poolAsset = () => null;
    try { poolAsset = await pools.poolAssetFor(item.calldata, manifest.contracts.KeelPools, o.rpcs); } catch { refuse("RenderMismatch", MISMATCH); }
    try { local = rj.render({ ...ctx, poolAsset }, getAddress(item.app), account, item.calldata); } catch (e) { refuse("CannotRender", `this Approver cannot render the call (${e.code ?? e.message})`); }
    const data = RENDER_IFACE.encodeFunctionData("render", [account, item.calldata]);
    const texts = [];
    for (const [i, rpc] of o.rpcs.entries()) {
      let raw;
      try { raw = await rpc.call({ to: item.app, data }); } catch (e) { refuse("RenderUnavailable", `endpoint ${i + 1} did not render: ${e.shortMessage ?? e.message}`); }
      try { texts.push(getBytes(RENDER_IFACE.decodeFunctionResult("render", raw)[0])); } catch { refuse("RenderMismatch", MISMATCH); }
    }
    for (const t of texts) if (!equal(t, local)) refuse("RenderMismatch", MISMATCH);
    if (isContract(manifest, "KeelAccounts", item.app)) await checkSheet(item.calldata);
    return { kind: "evm-call", app: getAddress(item.app), bytes: local, text: ct.toText(local) };
  }

  /** OPEN ACCOUNT / SET SAFE ACCOUNT may only commit the sheet this Approver made (OPEN may also commit none). */
  async function checkSheet(calldata) {
    const sel = calldata.slice(0, 10).toLowerCase();
    if (sel !== SEL_OPEN && sel !== SEL_SET_SAFE) return;
    let tip, safe;
    try {
      const d = ACCOUNTS_IFACE.decodeFunctionData(sel === SEL_OPEN ? "open" : "setSafeAccount", calldata);
      [tip, safe] = sel === SEL_OPEN ? [d[0], d[1]] : [d[1], d[0]];
    } catch { refuse("CannotRender", "this Approver cannot decode the call"); }
    if (sel === SEL_OPEN && tip.toLowerCase() === ZERO32 && safe.toLowerCase() === ZERO20) return; // commits nothing
    const own = o.sheet ? await o.sheet() : null;
    if (!own || !own.sheetTip || !own.safeAccount) refuse("SheetNotOwn", SHEET_NOT_OWN);
    if (tip.toLowerCase() !== own.sheetTip.toLowerCase() || getAddress(safe) !== getAddress(own.safeAccount)) refuse("SheetNotOwn", SHEET_NOT_OWN);
  }

  function checkCosmos(item) {
    const sb = unhex(item.calldata);
    let d;
    try { d = cosmos.decodeHybridSignBytes(sb); } catch (e) { refuse("BadSignBytes", e.message); }
    if (d.chainId !== manifest.cosmosChainId) refuse("WrongChain", `sign bytes are for ${d.chainId}`);
    if (d.signer !== account) refuse("WrongAccount", "the transaction is signed by another wallet key");
    const fee = d.fee.coins;
    if (fee.length !== 1 || fee[0].denom !== "uqor" || !/^[0-9]+$/.test(fee[0].amount) || BigInt(fee[0].amount) > FEE_CAP_UQOR) refuse("BadFee", "fee must be at most 1 QOR in uqor");
    const m = d.message;
    if (m.sender !== qor) refuse("WrongAccount", "the message is for another account");
    if (item.kind === "window-close") {
      if (m.type !== "close-window") refuse("WrongMessage", "not a MsgCloseEVMWindow");
      return { kind: item.kind, bytes: sb, text: `Log this browser out of QoreChain. After this, this browser's wallet key can't send anything until you log in again.\nNetwork fee for this step: up to ${qorWords(fee[0].amount)}.` };
    }
    if (m.type !== "open-window") refuse("WrongMessage", "not a MsgOpenEVMWindow");
    if (m.blocks < 1n || m.blocks > BigInt(WINDOW_BOUNDS.maxBlocks)) refuse("WindowOverBounds", `blocks ${m.blocks} > ${WINDOW_BOUNDS.maxBlocks}`);
    if (m.maxTxs < 1n || m.maxTxs > BigInt(WINDOW_BOUNDS.maxTxs)) refuse("WindowOverBounds", `max_txs ${m.maxTxs} > ${WINDOW_BOUNDS.maxTxs}`);
    if (m.maxValueUqor < 1n || m.maxValueUqor > WINDOW_BOUNDS.maxValueUqor) refuse("WindowOverBounds", `max_value ${m.maxValueUqor} uqor > 20 QOR`);
    if (m.nativeOnly) refuse("WindowOverBounds", "native_only must be false");
    if (m.validators.length || m.stakingValidators.length || m.ibcReceivers.length) refuse("WindowOverBounds", "validator, staking and IBC lists must be empty");
    const want = manifest.windowTargets;
    if (m.allowedTargets.length !== want.length || m.allowedTargets.some((t, i) => t !== want[i])) refuse("TargetsNotManifest", "allowed_targets must equal this Approver's manifest windowTargets exactly");
    return {
      kind: item.kind, bytes: sb,
      text: [`Log in from this browser for ${aboutDuration(m.blocks)}; this browser may then spend up to ${qorWords(m.maxValueUqor)} on fees and send up to ${m.maxTxs} transactions, only to Keel.`, `Network fee for this step: up to ${qorWords(fee[0].amount)}.`].join("\n"),
      window: { blocks: m.blocks, maxTxs: m.maxTxs, maxValueUqor: m.maxValueUqor, targets: [...m.allowedTargets] },
    };
  }

  function checkRegister(item) {
    const b = unhex(item.calldata);
    let p;
    try { p = cosmos.decodePopText(b); } catch (e) { refuse("BadSignBytes", e.message); }
    if (p.chainId !== manifest.cosmosChainId) refuse("WrongChain", `possession text is for ${p.chainId}`);
    if (p.algorithmId !== pqkey.ALG_ML_DSA_87) refuse("WrongAlgorithm", `algorithm ${p.algorithmId}`);
    if (p.account !== qor) refuse("WrongAccount", "possession text names another account");
    if (!equal(unhex(p.publicKeyHex), o.publicKey)) refuse("NotOwnKey", "the key in the possession text is not this Approver's key");
    return { kind: item.kind, bytes: b, text: p.text };
  }

  /** Handle one request message; always returns a response message (never throws). */
  async function handle(msg) {
    const id = typeof msg?.id === "string" ? msg.id : "";
    try {
      const req = P.validateRequest(msg); // the hint, if any, is not used below
      if (req.chainId !== manifest.chainId) refuse("WrongChain", `chain ${req.chainId}, this Approver is for ${manifest.chainId}`);
      if (getAddress(req.account) !== account) refuse("WrongAccount", "this Approver holds the key of another account");
      const screens = [];
      for (const it of req.items) {
        if (it.kind === "evm-call") screens.push(await checkEvmCall(it));
        else if (it.kind === "register-key") screens.push(checkRegister(it));
        else screens.push(checkCosmos(it));
      }
      const screen = Object.freeze({ id: req.id, account, items: screens.map((s) => Object.freeze({ kind: s.kind, app: s.app, text: s.text, window: s.window })) });
      const context = o.context ? await o.context(screen).catch(() => null) : null;
      if (!(await o.confirm({ ...screen, context }))) refuse("Declined", "the user did not approve");
      if (!o.seeds.unlocked) { if (o.unlock) await o.unlock(); }
      const sigs = o.seeds.use((seed) => screens.map((s) => {
        const { sig, publicKey } = pqkey.signWithSeed(seed, s.bytes);
        if (!equal(publicKey, o.publicKey)) refuse("WrongKey", "the unlocked key is not this Approver's key");
        return hex(sig);
      }));
      return P.okResponse(req.id, sigs);
    } catch (e) {
      return P.errResponse(id, e.code ?? "Error", e.message);
    }
  }

  /** The PUBLIC facts the app may learn (protocol "facts" message). Never a secret. */
  async function facts() {
    const sh = o.sheet ? await o.sheet() : null;
    return P.makeFacts({
      chainId: manifest.chainId, account, publicKey: hex(o.publicKey),
      sheetTip: sh?.sheetTip ?? null, safeAccount: sh?.safeAccount ? getAddress(sh.safeAccount) : null, safePublicKey: sh?.safePublicKey ?? null,
    });
  }

  return Object.freeze({ handle, facts, account, qor, pkHash: ownPkHash, manifest });
}

module.exports = { createApprover, SeedHolder, ApproverError, FEE_CAP_UQOR, MISMATCH, SHEET_NOT_OWN, aboutDuration, qorWords };
