"use strict";
// KeelClient (ARCHITECTURE 2.3, 3.4): builds calldata, fetches render() by eth_call, cross-checks it with the local
// encoder, obtains strong-key signatures from the Approver, verifies them, sends with gasLimit = estimate x 1.15.
//
// The client refuses to ask for a signature unless the contract's render (on every configured endpoint) and the local
// render are byte-identical; it also verifies the returned signature over those bytes under the account's registered
// key before sending. The Approver repeats the render check with its own manifest and endpoints, so the client check is
// a first, not the only, line. It never sends text to the Approver: only (chain, app, account, calldata).
//
// Nonce rule (the nonce trap, DEPLOY_RUNBOOK 2.4): opening or closing a window is a Cosmos tx that consumes the
// account sequence, which IS the EVM nonce. The client never caches an EVM nonce: every EVM tx reads `pending` just
// before it is signed, and after a window tx the client waits until `pending` has moved past the value read before it.
// The read is a raw `eth_getTransactionCount(address, "pending")` through provider.send when the provider has one:
// a default ethers provider answers an identical getTransactionCount from a 250 ms cache, which after a fast block
// returned a stale count ("nonce too low"; seen on the local chain).
//
// Gas rule (LIVE_GATES W7, D71), a per-call policy: QoreChain bills max(gasUsed, gasLimit / 2) and charges gasLimit x
// maxFeePerGas against the login window. Strong-key (Approver-signed) calls are sent with ceil(estimate x 1.10),
// everyday calls with ceil(estimate x 1.15) (measured per action on Diana: defaultGasPolicy). `o.gasPolicy` replaces
// the rule (it gets {fn, strong, estimate, to} and returns the limit). Nothing here relies on eth_call or
// eth_estimateGas above Diana's 5,000,000-gas cap (the largest M1 action estimates at about 0.48M) or on state
// overrides (they empty the PQC precompiles on Diana).
const { Interface, getAddress, getBytes, ZeroHash, ZeroAddress, keccak256, AbiCoder } = require("ethers");
const errors = require("./errors");
const { hex, unhex, equal } = require("./bytes");
const rj = require("./render");
const ct = require("./cleartext");
const pqkey = require("./pqkey");
const { ABI, PQC_KEY_STATUS_ADDRESS } = require("./abi");
const { assetsOf } = require("./deployments");
const pools = require("./pools");
const { assertSessionProvider, WINDOW_DEFAULTS, SESSION_MARGIN_BLOCKS } = require("./session/provider");

const GAS_NUM = 115n, GAS_DEN = 100n;
const DEFAULT_DEADLINE_AHEAD = 300; // blocks (about 7 minutes on Diana); the contract allows at most 2,520
const MAX_NONCE_SCAN = 4096;
const DEST = Object.freeze({ SAVED_PAYEE: 0, NEW: 1 });
const EMPTY_AUTH = (nonce = 0n, deadlineBlock = 0n) => ({ nonce, deadlineBlock, sig: "0x" });
const KEY_STATUS = new Interface(ABI.PQC_KEY_STATUS);

class ClientError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "ClientError"; this.code = code; }
}

/** gasLimit = ceil(estimate x 1.15) (A10: QoreChain bills >= 50% of the limit, so keep it tight). */
const gasLimitFor = (estimate) => (BigInt(estimate) * GAS_NUM + GAS_DEN - 1n) / GAS_DEN;

const STRONG_NUM = 110n;
/** gasLimit = ceil(estimate x 1.10). */
const strongGasLimitFor = (estimate) => (BigInt(estimate) * STRONG_NUM + GAS_DEN - 1n) / GAS_DEN;

/**
 * The default per-call gas policy: strong-key (Approver-signed) calls estimate x 1.10, everyday calls estimate x 1.15.
 * Measured on Diana for every M1 action (docs/LIVE_APP_RUN.md, "Gas and session budget"): an Approver-signed SEND
 * used EXACTLY its estimate (480,978 of 480,978), so "gasLimit = estimate" (the W7 rule, from a harness whose estimate
 * was 1.6x its use) left no headroom at all; with x 1.10 none of the measured Approver-signed actions is billed at the
 * 50% floor (each uses more than 55% of its limit), so the margin costs nothing but window value.
 * @param {{fn: string, strong: boolean, estimate: bigint, to: string}} c
 * @returns {bigint}
 */
const defaultGasPolicy = (c) => (c.strong ? strongGasLimitFor(c.estimate) : gasLimitFor(c.estimate));

const DESK_ABI = Object.freeze([
  "function claim(uint256 id)", "function commit(bytes32 commitment)", "function reveal(uint256 id, bytes32 secret, address claimer)",
  "event LinkCreated(uint256 indexed id, address indexed from, uint8 asset, uint256 amount, bytes32 secretHash, uint64 expiresAt)",
  "event ClaimableCreated(uint256 indexed id, address indexed from, address indexed to, uint8 asset, uint256 amount, uint64 expiresAt)",
]);
const PENDING_ABI = Object.freeze(["function pendingOutflowsOf(address account) view returns (uint256[] ids)"]);

/** Index of the PQAuth tuple among a function's inputs. */
const authIndex = (frag) => frag.inputs.findIndex((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig" && c.type === "bytes"));

class KeelClient {
  /**
   * @param {object} o
   * @param {object} o.manifest parsed manifest (deployments.parseManifest)
   * @param {object} o.provider ethers provider (call, estimateGas, getBlockNumber, getTransactionCount)
   * @param {object} o.wallet wallet-key signer: {address, sendTransaction(tx)} (ethers Wallet, WalletKey.connect(), ...)
   * @param {{request: (fields: object) => Promise<string[]>}} [o.approver] an ApproverTransport
   * @param {object} [o.session] a SessionProvider (login/logout/freeze)
   * @param {Array<{call: Function}>} [o.extraRpcs] further endpoints whose render must also agree
   * @param {object} [o.abi] ABI of the accounts contract (default IKeelAccounts)
   * @param {number} [o.deadlineAhead] blocks until a signed action expires (default 300, max 2,520)
   * @param {{pollMs?: number, tries?: number}} [o.noncePoll] how to wait for the nonce to advance after a window tx
   * @param {(c: {fn: string, strong: boolean, estimate: bigint, to: string}) => bigint} [o.gasPolicy] per-call gas limit
   *   (default: defaultGasPolicy)
   */
  constructor(o) {
    if (!o?.manifest || !o.provider || !o.wallet) throw new ClientError("BadConfig", "manifest, provider and wallet are required");
    this.manifest = o.manifest;
    this.provider = o.provider;
    this.wallet = o.wallet;
    this.address = getAddress(o.wallet.address);
    this.approver = o.approver ?? null;
    this.session = o.session ? assertSessionProvider(o.session) : null;
    this.rpcs = [o.provider, ...(o.extraRpcs ?? [])];
    this.accounts = getAddress(o.manifest.contracts.KeelAccounts);
    this.iface = new Interface(o.abi ?? ABI.IKeelAccounts);
    this.deadlineAhead = o.deadlineAhead ?? DEFAULT_DEADLINE_AHEAD;
    if (this.deadlineAhead < 1 || this.deadlineAhead > 2520) throw new ClientError("BadConfig", "deadlineAhead must be 1..2520");
    this.noncePoll = { pollMs: 1500, tries: 80, ...(o.noncePoll ?? {}) };
    this.gasPolicy = o.gasPolicy ?? defaultGasPolicy;
    this.desk = o.manifest.contracts.ClaimDesk ? getAddress(o.manifest.contracts.ClaimDesk) : null;
    this.policyAddr = o.manifest.contracts.KeelPolicy ? getAddress(o.manifest.contracts.KeelPolicy) : null;
    this.deskIface = new Interface(DESK_ABI);
    /** Called after every included tx: {hash, fn, strong, estimate, gasLimit, to}. */
    this.onSent = null;
    const assets = assetsOf(o.manifest);
    this._assets = assets;
    this._pk = null;
  }

  // ------------------------------------------------------------------ reads
  /** The account's registered ML-DSA-87 key (pqcKeyStatus), cached. */
  async registeredKey() {
    if (this._pk) return this._pk;
    const raw = await this.provider.call({ to: PQC_KEY_STATUS_ADDRESS, data: KEY_STATUS.encodeFunctionData("pqcKeyStatus", [this.address]) });
    const [registered, alg, pk, proven] = KEY_STATUS.decodeFunctionResult("pqcKeyStatus", raw);
    if (!registered || Number(alg) !== pqkey.ALG_ML_DSA_87 || !proven) throw new ClientError("NoPqKey", "no usable ML-DSA-87 key is registered for this account");
    const b = getBytes(pk);
    if (b.length !== pqkey.PK_LEN) throw new ClientError("NoPqKey", "registered key has the wrong length");
    this._pk = b;
    return b;
  }

  _ctx(pk, poolAsset = () => null) {
    const assets = this._assets;
    return {
      chainId: this.manifest.chainId,
      assetInfo: (id) => { const a = assets.get(Number(id)); if (!a) throw new rj.RenderError("UnknownAsset", `asset ${id}`); return a; },
      keyHashOf: (a) => { if (getAddress(a) !== this.address || !pk) throw new rj.RenderError("NoPqKey", a); return pqkey.pkHash(pk); },
      // R2 (M2): the X asset of pool p, read from KeelPools (manifest) on every endpoint for this one call
      poolAsset,
    };
  }

  /**
   * The signing text of `calldata`: the contract's render by eth_call on every endpoint, compared byte for byte with
   * the local encoder. Throws ClientError("RenderMismatch") on any difference.
   * @returns {Promise<Uint8Array>}
   */
  async checkedRender(calldata, { app = this.accounts, pk } = {}) {
    const data = this.iface.encodeFunctionData("render", [this.address, calldata]);
    const texts = [];
    for (const rpc of this.rpcs) texts.push(getBytes(this.iface.decodeFunctionResult("render", await rpc.call({ to: app, data }))[0]));
    let local;
    try {
      const poolAsset = await pools.poolAssetFor(calldata, this.manifest.contracts.KeelPools, this.rpcs);
      local = rj.render(this._ctx(pk, poolAsset), app, this.address, calldata);
    } catch (e) { throw new ClientError(e.code === "RenderMismatch" ? "RenderMismatch" : "CannotRender", e.message); }
    for (const t of texts) if (!equal(t, local)) throw new ClientError("RenderMismatch", "the contract's text and the local encoder disagree; nothing was signed");
    return local;
  }

  /** Lowest nonce not used yet (word 0, then word 1, ...; A7.5). */
  async pickNonce() {
    for (let n = 0n; n < BigInt(MAX_NONCE_SCAN); n++) {
      const used = await this.provider.call({ to: this.accounts, data: this.iface.encodeFunctionData("nonceUsed", [this.address, n]) });
      if (!this.iface.decodeFunctionResult("nonceUsed", used)[0]) return n;
    }
    throw new ClientError("NoNonce", `no free nonce below ${MAX_NONCE_SCAN}`);
  }

  // ------------------------------------------------------------------ building blocks
  /**
   * Calldata for a strong-key (EQ/QR) call: encode with an empty signature, checked render, ask the Approver,
   * verify the returned signature under the registered key, re-encode with it.
   * @returns {Promise<{data: string, text: Uint8Array}>}
   */
  async strongCall(fn, args, { auth } = {}) {
    const { data0, text, pk } = await this.prepareStrong(fn, args, { auth });
    if (!this.approver) throw new ClientError("NoApprover", "no Approver transport configured");
    const [sig] = await this.approver.request({ kind: "evm-call", chainId: this.manifest.chainId, account: this.address, app: this.accounts, calldata: data0 });
    return { data: this.attach(fn, args, data0, text, sig, pk), text };
  }

  /** Encode with an empty signature and run the checked render. Returns what attach() needs. */
  async prepareStrong(fn, args, { auth } = {}) {
    const frag = this.iface.getFunction(fn);
    const idx = authIndex(frag);
    if (idx < 0) throw new ClientError("NotSigned", `${fn} takes no PQAuth`);
    const head = await this.provider.getBlockNumber();
    const a = { nonce: auth?.nonce ?? (await this.pickNonce()), deadlineBlock: auth?.deadlineBlock ?? BigInt(head + this.deadlineAhead), sig: "0x" };
    const full = [...args];
    full[idx] = a;
    const data0 = this.iface.encodeFunctionData(frag, full);
    const pk = await this.registeredKey();
    const text = await this.checkedRender(data0, { pk });
    return { data0, text, pk, fn, full, idx };
  }

  /** Verify `sig` over `text` under `pk` and put it into the call. */
  attach(fn, args, data0, text, sig, pk) {
    const s = unhex(sig);
    if (!pqkey.verify(s, text, pk)) throw new ClientError("BadApproverSignature", "the Approver's signature does not verify over the rendered text");
    const frag = this.iface.getFunction(fn);
    const decoded = this.iface.decodeFunctionData(frag, data0);
    const full = decoded.map((v) => v);
    const idx = authIndex(frag);
    full[idx] = { nonce: decoded[idx].nonce, deadlineBlock: decoded[idx].deadlineBlock, sig };
    return this.iface.encodeFunctionData(frag, full);
  }

  /** Encode a call with an empty PQAuth (E path) or without one. */
  encodeE(fn, args) {
    const frag = this.iface.getFunction(fn);
    const idx = authIndex(frag);
    const full = [...args];
    if (idx >= 0) full[idx] = EMPTY_AUTH();
    return this.iface.encodeFunctionData(frag, full);
  }

  /**
   * The `pending` transaction count, read fresh from the node every time (never a provider cache): a raw
   * eth_getTransactionCount through provider.send when the provider has it, else getTransactionCount.
   */
  async freshNonce() {
    const p = this.provider;
    if (typeof p.send === "function") {
      const n = await p.send("eth_getTransactionCount", [this.address, "pending"]);
      return Number(BigInt(n));
    }
    return Number(await p.getTransactionCount(this.address, "pending"));
  }

  /** Which KeelAccounts function `data` calls and whether it carries a strong-key signature. */
  describe(data, to = this.accounts) {
    if (getAddress(to) !== this.accounts) {
      try { const t = this.deskIface.parseTransaction({ data }); return { fn: t ? t.name : "?", strong: false }; } catch { return { fn: "?", strong: false }; }
    }
    try {
      const tx = this.iface.parseTransaction({ data });
      if (!tx) return { fn: "?", strong: false };
      const idx = authIndex(tx.fragment);
      return { fn: tx.name, strong: idx >= 0 && getBytes(tx.args[idx].sig).length > 0 };
    } catch { return { fn: "?", strong: false }; }
  }

  /**
   * Send an EVM tx from the wallet key: estimate, gas limit by the per-call policy (strong: estimate; everyday:
   * estimate x 1.15), fresh `pending` nonce. A receipt with status 0 throws ClientError("Reverted").
   */
  async sendTx(data, opts = {}) {
    try { return await this._sendTx(data, opts); } catch (e) {
      // which call was refused (errors.explainError words some refusals by the call: a zap's PriceProtection, a
      // strong-key swap's LimitExceeded(6))
      if (e && typeof e === "object" && !e.keelCall) { try { e.keelCall = this.describe(data, opts.to ?? this.accounts); } catch { /* frozen error */ } }
      throw e;
    }
  }

  async _sendTx(data, { to = this.accounts, value = 0n, gasLimit: fixedGas = null } = {}) {
    const { fn, strong } = this.describe(data, to);
    // `gasLimit` given: no estimate (and so no preview of the contract's answer). Only the Thief view uses it, to show
    // that with the chain login closed QoreChain refuses the tx at admission whatever the contract would say.
    const estimate = fixedGas === null ? BigInt(await this.provider.estimateGas({ from: this.address, to, data, value })) : null;
    const gasLimit = fixedGas === null ? BigInt(this.gasPolicy({ fn, strong, estimate, to })) : BigInt(fixedGas);
    const nonce = await this.freshNonce();
    const tx = await this.wallet.sendTransaction({ to, data, value, gasLimit, nonce });
    const receipt = typeof tx.wait === "function" ? await tx.wait() : tx;
    if (receipt && receipt.status === 0) throw new ClientError("Reverted", `transaction ${tx.hash} was included but failed`);
    const out = { hash: tx.hash, receipt, gasLimit, estimate, nonce, fn, strong };
    if (typeof this.onSent === "function") this.onSent({ hash: tx.hash, fn, strong, estimate, gasLimit, to });
    return out;
  }

  /**
   * Explain a refusal in plain words with a stable code (errors.explainError). For LimitExceeded(8) it reads the
   * pending held outflows to tell "daily total" from "8 items already waiting".
   */
  async explainError(e) {
    let pendingOutflows;
    const r = errors.decodeRevert(errors.revertData(e));
    if (r && r.name === "LimitExceeded" && Number(r.args[0]) === 8 && this.policyAddr) {
      try {
        const p = new Interface(PENDING_ABI);
        const raw = await this.provider.call({ to: this.policyAddr, data: p.encodeFunctionData("pendingOutflowsOf", [this.address]) });
        pendingOutflows = p.decodeFunctionResult("pendingOutflowsOf", raw)[0].length;
      } catch { pendingOutflows = undefined; }
    }
    return errors.explainError(e, { pendingOutflows, fn: e?.keelCall?.fn, strong: e?.keelCall?.strong });
  }

  async _strongSend(fn, args) { const { data } = await this.strongCall(fn, args); return this.sendTx(data); }
  async _eSend(fn, args) { return this.sendTx(this.encodeE(fn, args)); }

  /** Wait until the `pending` EVM nonce is greater than `before` (after a window tx). */
  async waitNonceAfter(before) {
    for (let i = 0; i < this.noncePoll.tries; i++) {
      const n = await this.freshNonce();
      if (n > before) return n;
      await new Promise((r) => setTimeout(r, this.noncePoll.pollMs));
    }
    throw new ClientError("NonceStuck", "the window transaction did not advance the nonce; not sending with a stale nonce");
  }

  _coSignFor(kind) {
    return async (signBytes) => {
      const [sig] = await this.approver.request({ kind, chainId: this.manifest.chainId, account: this.address, calldata: hex(signBytes) });
      return unhex(sig);
    };
  }

  async _windowTx(fnTx) {
    const advances = this.session.advancesEvmNonce !== false;
    const before = await this.freshNonce();
    const r = await fnTx();
    if (advances && r && r.txHash) await this.waitNonceAfter(before); // no tx (already registered): nothing consumed
    return r;
  }

  // ------------------------------------------------------------------ actions
  /** OPEN ACCOUNT (EQ by the key being pinned). */
  open({ sheetTip = ZeroHash, safeAccount = ZeroAddress } = {}) { return this._strongSend("open", [sheetTip, safeAccount, null]); }

  /**
   * Log in (A3.4): reuse a usable window for the manifest's targets, else ONE Approver approval covering the window
   * co-signature and START SESSION (untilBlock = head + blocks - 30, D38); open the window; read its real end and
   * re-sign if it is lower; wait for the nonce to move; send startSession.
   */
  async login({ blocks = WINDOW_DEFAULTS.blocks, maxTxs = WINDOW_DEFAULTS.maxTxs, maxValueUqor = WINDOW_DEFAULTS.maxValueUqor, minSessionBlocks = 600 } = {}) {
    if (!this.session || !this.approver) throw new ClientError("BadConfig", "login needs a session provider and an Approver");
    const targets = [...this.manifest.windowTargets];
    const head = await this.provider.getBlockNumber();
    const w = await this.session.queryWindow({ address: this.address });
    const sameTargets = w && w.targets.length === targets.length && w.targets.every((t, i) => t.toLowerCase() === targets[i]);
    if (w && sameTargets && w.txsLeft > 1 && Number(w.untilBlock) - SESSION_MARGIN_BLOCKS > head + minSessionBlocks) {
      const until = BigInt(w.untilBlock) - BigInt(SESSION_MARGIN_BLOCKS);
      const sent = await this._strongSend("startSession", [until, null]);
      return { reusedWindow: true, untilBlock: until, window: w, startSession: sent };
    }
    let until = BigInt(head + blocks - SESSION_MARGIN_BLOCKS);
    const prep = await this.prepareStrong("startSession", [until, null]);
    let sessionSig = null;
    const coSign = async (signBytes) => {
      const sigs = await this.approver.request({ kind: "bundle", chainId: this.manifest.chainId, account: this.address,
        items: [{ kind: "window-open", calldata: hex(signBytes) }, { kind: "evm-call", app: this.accounts, calldata: prep.data0 }] });
      sessionSig = sigs[1];
      return unhex(sigs[0]);
    };
    const win = await this._windowTx(() => this.session.openWindow({ address: this.address, blocks, maxTxs, maxValueUqor, allowedTargets: targets, coSign }));
    let data;
    if (BigInt(win.untilBlock) < until) {
      until = BigInt(win.untilBlock) - BigInt(SESSION_MARGIN_BLOCKS);
      ({ data } = await this.strongCall("startSession", [until, null]));
    } else {
      data = this.attach("startSession", [until, null], prep.data0, prep.text, sessionSig, prep.pk);
    }
    const sent = await this.sendTx(data);
    return { reusedWindow: false, untilBlock: until, window: win, startSession: sent };
  }

  /**
   * Onboarding in ONE Approver approval (A3.5 step 6): a bundle of three items, each checked by the Approver on its
   * own: the login window's co-signature, OPEN ACCOUNT (nonce n) and START SESSION (nonce n + 1, so the two signed
   * texts never collide). Then: open the window, wait for the nonce to move, send open(), send startSession() (re-signed
   * with a second approval only if the chain gave a shorter window than asked for).
   * @param {{sheetTip?: string, safeAccount?: string, blocks?: number, maxTxs?: number, maxValueUqor?: bigint}} [o]
   */
  async openAndLogin({ sheetTip = ZeroHash, safeAccount = ZeroAddress, blocks = WINDOW_DEFAULTS.blocks, maxTxs = WINDOW_DEFAULTS.maxTxs, maxValueUqor = WINDOW_DEFAULTS.maxValueUqor } = {}) {
    if (!this.session || !this.approver) throw new ClientError("BadConfig", "openAndLogin needs a session provider and an Approver");
    const head = await this.provider.getBlockNumber();
    const n0 = await this.pickNonce();
    let until = BigInt(head + blocks - SESSION_MARGIN_BLOCKS);
    const openArgs = [sheetTip, safeAccount, null];
    const openPrep = await this.prepareStrong("open", openArgs, { auth: { nonce: n0 } });
    const sessPrep = await this.prepareStrong("startSession", [until, null], { auth: { nonce: n0 + 1n } });
    let sigs = [];
    const coSign = async (signBytes) => {
      sigs = await this.approver.request({
        kind: "bundle", chainId: this.manifest.chainId, account: this.address,
        items: [
          { kind: "window-open", calldata: hex(signBytes) },
          { kind: "evm-call", app: this.accounts, calldata: openPrep.data0 },
          { kind: "evm-call", app: this.accounts, calldata: sessPrep.data0 },
        ],
      });
      return unhex(sigs[0]);
    };
    const targets = [...this.manifest.windowTargets];
    const win = await this._windowTx(() => this.session.openWindow({ address: this.address, blocks, maxTxs, maxValueUqor, allowedTargets: targets, coSign }));
    const opened = await this.sendTx(this.attach("open", openArgs, openPrep.data0, openPrep.text, sigs[1], openPrep.pk));
    let sessionData;
    if (BigInt(win.untilBlock) < until) {
      until = BigInt(win.untilBlock) - BigInt(SESSION_MARGIN_BLOCKS);
      ({ data: sessionData } = await this.strongCall("startSession", [until, null]));
    } else {
      sessionData = this.attach("startSession", [until, null], sessPrep.data0, sessPrep.text, sigs[2], sessPrep.pk);
    }
    const started = await this.sendTx(sessionData);
    return { untilBlock: until, window: win, open: opened, startSession: started };
  }

  /** Log out: endSession() (M, no signature), then close the window (co-signed by the Approver). */
  async logout() {
    const ended = await this._eSend("endSession", []);
    const closed = this.session ? await this._windowTx(() => this.session.closeWindow({ address: this.address, coSign: this._coSignFor("window-close") })) : null;
    return { endSession: ended, closeWindow: closed };
  }

  /** Freeze: freeze() (M), then close the window. */
  async freeze() {
    const frozen = await this._eSend("freeze", []);
    const closed = this.session ? await this._windowTx(() => this.session.closeWindow({ address: this.address, coSign: this._coSignFor("window-close") })) : null;
    return { freeze: frozen, closeWindow: closed };
  }

  /**
   * Register the Approver key on the chain (onboarding step 4; the address's first tx, classical-only). The possession
   * proof is signed by the Approver after it checked the text names its own account and key.
   */
  registerKey({ pqPublicKey }) {
    if (!this.session || !this.approver) throw new ClientError("BadConfig", "registerKey needs a session provider and an Approver");
    return this._windowTx(() => this.session.registerKey({ address: this.address, pqPublicKey, proveOwnership: this._coSignFor("register-key") }));
  }

  /** A usable window for the manifest's targets, opening one (one Approver approval) if there is none. */
  async ensureWindow({ blocks = WINDOW_DEFAULTS.blocks, maxTxs = WINDOW_DEFAULTS.maxTxs, maxValueUqor = WINDOW_DEFAULTS.maxValueUqor } = {}) {
    const targets = [...this.manifest.windowTargets];
    const w = await this.session.queryWindow({ address: this.address });
    if (w && w.txsLeft > 0 && w.targets.length === targets.length && w.targets.every((t, i) => t.toLowerCase() === targets[i])) return w;
    await this._windowTx(() => this.session.openWindow({ address: this.address, blocks, maxTxs, maxValueUqor, allowedTargets: targets, coSign: this._coSignFor("window-open") }));
    return this.session.queryWindow({ address: this.address });
  }

  /** UNFREEZE (EQ). Freezing closed the window, so one is opened first when needed (a second approval). */
  async unfreeze() {
    if (this.session) await this.ensureWindow();
    return this._strongSend("unfreeze", [null]);
  }

  /** Send: wallet key alone (E) by default, strong key when `strong` (EQ). dest: DEST.SAVED_PAYEE | DEST.NEW. */
  send({ to, asset = 0, amount, dest = DEST.NEW, memoHash = ZeroHash, strong = false }) {
    const args = [getAddress(to), asset, BigInt(amount), dest, memoHash, null];
    return strong ? this._strongSend("send", args) : this._eSend("send", args);
  }

  /** Withdraw to an outside address (E only to saved payees; EQ otherwise). */
  withdraw({ to, asset = 0, amount, dest = DEST.SAVED_PAYEE, strong = dest === DEST.NEW }) {
    const args = [getAddress(to), asset, BigInt(amount), dest, null];
    return strong ? this._strongSend("withdraw", args) : this._eSend("withdraw", args);
  }

  /** SAVE PAYEE (EQ). */
  savePayee({ payee, labelRef = ZeroHash }) { return this._strongSend("savePayee", [getAddress(payee), labelRef, null]); }
  /** Remove a payee (M, shrink-only). */
  removePayee(payee) { return this._eSend("removePayee", [getAddress(payee)]); }

  /** SET LIMITS: any raise needs `strong` (EQ, held 48 h); lowering only needs the wallet key (M). */
  setLimits(l, { strong = true } = {}) {
    const args = [[l.eNewPerDayUsd, l.ePayeePerDayUsd, l.eSwapPerDayUsd, l.eBorrowMaxUsd, l.dailyTotalUsd].map(BigInt), null];
    return strong ? this._strongSend("setLimits", args) : this._eSend("setLimits", args);
  }

  /** The account's limits now (KeelPolicy.limitsOf): the five fields setLimits takes, as bigint. */
  async limits() {
    const I = new Interface(ABI.IKeelPolicy);
    const r = I.decodeFunctionResult("limitsOf", await this.provider.call({ to: this.policyAddr, data: I.encodeFunctionData("limitsOf", [this.address]) }))[0];
    return { eNewPerDayUsd: BigInt(r.eNewPerDayUsd), ePayeePerDayUsd: BigInt(r.ePayeePerDayUsd), eSwapPerDayUsd: BigInt(r.eSwapPerDayUsd), eBorrowMaxUsd: BigInt(r.eBorrowMaxUsd), dailyTotalUsd: BigInt(r.dailyTotalUsd) };
  }

  /**
   * The borrowing limit and the room left under it (KeelPolicy: eBorrowMaxUsd, and eBorrowLeft = limit minus debt,
   * floored at zero). A new account's limit is 0: nothing can be borrowed until the limit is raised.
   * @returns {Promise<{limit: bigint, roomLeft: bigint, debtAtLeast: bigint}>} debtAtLeast is exact while roomLeft > 0
   */
  async borrowRoom() {
    const I = new Interface(ABI.IKeelPolicy);
    const [l, a] = await Promise.all([
      this.limits(),
      this.provider.call({ to: this.policyAddr, data: I.encodeFunctionData("allowancesOf", [this.address]) }).then((x) => I.decodeFunctionResult("allowancesOf", x)[0]),
    ]);
    const roomLeft = BigInt(a.eBorrowLeft);
    return { limit: l.eBorrowMaxUsd, roomLeft, debtAtLeast: l.eBorrowMaxUsd > roomLeft ? l.eBorrowMaxUsd - roomLeft : 0n };
  }

  /**
   * Change ONLY the borrowing limit (every other limit stays as it is now). Lowering is instant and needs only the
   * wallet key; raising needs the Approver and is held 48 hours, cancellable (use `cancel(heldId)` on the held item).
   * @returns {Promise<object>} the sent transaction's result, plus `raise` (true when the change is a raise)
   */
  async setBorrowLimit(newLimitUsd) {
    const next = BigInt(newLimitUsd);
    if (next < 0n) throw new ClientError("BadArgument", "the borrowing limit cannot be negative");
    const cur = await this.limits();
    if (next === cur.eBorrowMaxUsd) throw new ClientError("NoChange", "the borrowing limit is already that");
    const raise = next > cur.eBorrowMaxUsd;
    const r = await this.setLimits({ ...cur, eBorrowMaxUsd: next }, { strong: raise });
    return { ...r, raise };
  }

  /** CANCEL a held item: wallet key (E, at most 3 per 30 days) or strong key. */
  cancel(heldId, { strong = false } = {}) { const args = [BigInt(heldId), null]; return strong ? this._strongSend("cancel", args) : this._eSend("cancel", args); }

  /** Execute a matured held item (ANY). */
  execute(heldId, content) { return this._eSend("execute", [BigInt(heldId), content]); }

  /** SET SAFE ACCOUNT and sheet tip (EQ). */
  setSafeAccount({ safeAccount, sheetTip }) { return this._strongSend("setSafeAccount", [getAddress(safeAccount), sheetTip, null]); }

  /**
   * Sent FROM the would-be safe account (this client's wallet is the safe account): accept, or stop accepting,
   * `account` naming this address as its safe account. KeelAccounts refuses open/setSafeAccount (and later sheet
   * moves) into a safe account that has not accepted the account (SafeNotAccepted).
   */
  acceptAsSafe(account, on = true) { return this._eSend("acceptAsSafe", [getAddress(account), !!on]); }

  /** Whether `safeAccount` accepts `account` (view). */
  async acceptsAsSafe(safeAccount, account) {
    const r = await this.provider.call({ to: this.accounts, data: this.iface.encodeFunctionData("acceptsAsSafe", [getAddress(safeAccount), getAddress(account)]) });
    return this.iface.decodeFunctionResult("acceptsAsSafe", r)[0];
  }

  /** Recovery sheet move (W, anyone may submit): reveal the next preimage of `account`'s chain. Moves balances and pool units only; refused while the account has debt. */
  sheetMove(account, preimage) { return this._eSend("sheetMove", [getAddress(account), preimage]); }

  // ------------------------------------------------------------------ swaps and liquidity (M2, KeelAccountsExt)
  // The A2 functions are reached through KeelAccounts' fallback: calldata from the IKeelAccounts ABI, sent to
  // KeelAccounts; the signed text (SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL) is the contract's render.

  _needPools() { if (!this.manifest.contracts.KeelPools) throw new ClientError("BadConfig", "this deployment has no KeelPools"); }

  /** Pool state at one block tag (default "pending"), with this account's balances, LP units, allowances, session. */
  poolState(pool, { blockTag = "pending", account = this.address } = {}) {
    this._needPools();
    return pools.readPoolState({ manifest: this.manifest, provider: this.provider, pool, account, blockTag });
  }

  /** The pools of this deployment: [{pool, asset, symbol, decimals}] (KeelPools.poolCount / pool). */
  async listPools() {
    this._needPools();
    const I = pools.poolsIface;
    const n = Number(I.decodeFunctionResult("poolCount", await this.provider.call({ to: this.manifest.contracts.KeelPools, data: I.encodeFunctionData("poolCount", []) }))[0]);
    const out = [];
    for (let p = 0; p < n; p++) {
      const s = I.decodeFunctionResult("pool", await this.provider.call({ to: this.manifest.contracts.KeelPools, data: I.encodeFunctionData("pool", [p]) }))[0];
      const a = this._assets.get(Number(s.x));
      out.push({ pool: p, asset: Number(s.x), symbol: a?.symbol ?? `asset ${s.x}`, decimals: a?.decimals ?? 18, lpTotal: BigInt(s.lpTotal) });
    }
    return out;
  }

  /**
   * Predict a swap before sending it: the output, fee, prices and BOTH keys' verdicts with their reasons in plain
   * words (pools.quoteFromState). `walletKey.ok` false means the wallet key's swap would be refused and why (band,
   * fill, depth, daily notional, daily loss allowance, session); `approver.ok` false likewise for the Approver.
   * @param {{pool: number, buyX: boolean, amountIn: bigint, minOut?: bigint, slippageBps?: number, blockTag?: string}} o
   */
  async quoteSwap({ pool, buyX, amountIn, minOut, slippageBps, blockTag = "pending" }) {
    const st = await this.poolState(pool, { blockTag });
    return pools.quoteFromState(st, { buyX, amountIn: BigInt(amountIn), minOut: minOut === undefined ? 0n : BigInt(minOut), slippageBps });
  }

  /** Predict addLiquidity (Approver only). */
  async quoteAdd({ pool, maxX, maxU, minLP = 0n, blockTag = "pending" }) {
    const st = await this.poolState(pool, { blockTag });
    return { ...pools.addOutcome(st, { maxX, maxU, minLP, strong: true }), state: st };
  }

  /** Predict removeLiquidity (wallet key by default; `strong` for the Approver). */
  async quoteRemove({ pool, lp, minX = 0n, minU = 0n, strong = false, blockTag = "pending" }) {
    const st = await this.poolState(pool, { blockTag });
    const e = pools.removeOutcome(st, { lp, minX, minU, strong });
    const auth = pools.authReasons(st, strong);
    return { ...e, ok: e.ok && auth.length === 0, reasons: [...auth, ...e.reasons], refusal: auth[0] ?? e.refusal, state: st };
  }

  /** Predict zapIn (Approver only), and the largest zap that would pass right now. */
  async quoteZap({ pool, fromX, amountIn, minLP = 0n, blockTag = "pending" }) {
    const st = await this.poolState(pool, { blockTag });
    const z = pools.zapOutcome(st, { fromX, amountIn, minLP, strong: true });
    const have = fromX ? st.account.amountX : st.account.amountU;
    const maxIn = pools.largest((a) => pools.zapOutcome({ ...st, account: { ...st.account, address: null } }, { fromX, amountIn: a, strong: true }).ok, have > 0n ? have : (fromX ? st.x : st.y) / 10n);
    return { ...z, maxIn, state: st };
  }

  /** What the wallet key may still swap: notional and loss allowances (KeelPolicy.allowancesOf), today and in 30 days. */
  async swapAllowance() {
    const I = new Interface(ABI.IKeelPolicy);
    const a = I.decodeFunctionResult("allowancesOf", await this.provider.call({ to: this.policyAddr, data: I.encodeFunctionData("allowancesOf", [this.address]) }))[0];
    const n = (v) => BigInt(v);
    const notional = n(a.eSwapDay) < n(a.eSwapMonth) ? n(a.eSwapDay) : n(a.eSwapMonth);
    const loss = n(a.eLossDay) < n(a.eLossMonth) ? n(a.eLossDay) : n(a.eLossMonth);
    return { notionalDay: n(a.eSwapDay), notionalMonth: n(a.eSwapMonth), lossDay: n(a.eLossDay), lossMonth: n(a.eLossMonth), approverLossDay: n(a.qStrangerDay), notional, loss };
  }

  /** SWAP: wallet key inside a session (EVERYDAY guards, counted) by default; `strong` = the Approver (SWAP text). */
  swap({ pool, buyX, amountIn, minOut = 0n, strong = false }) {
    const args = [Number(pool), !!buyX, BigInt(amountIn), BigInt(minOut), null];
    return strong ? this._strongSend("swap", args) : this._eSend("swap", args);
  }

  /** ADD LIQUIDITY (Approver). With `strong: false` the call goes out with the wallet key alone, which the contract refuses (PhoneKeyRequired). */
  addLiquidity({ pool, maxX, maxU, minLP = 0n, strong = true }) {
    const args = [Number(pool), BigInt(maxX), BigInt(maxU), BigInt(minLP), null];
    return strong ? this._strongSend("addLiquidity", args) : this._eSend("addLiquidity", args);
  }

  /** REMOVE LIQUIDITY into this account's own balance: wallet key by default (an exit), or the Approver. */
  removeLiquidity({ pool, lp, minX = 0n, minU = 0n, strong = false }) {
    const args = [Number(pool), BigInt(lp), BigInt(minX), BigInt(minU), null];
    return strong ? this._strongSend("removeLiquidity", args) : this._eSend("removeLiquidity", args);
  }

  /** ZAP INTO POOL (Approver): half is swapped, then both legs are added. `strong: false` = wallet key alone (refused). */
  zapIn({ pool, fromX, amountIn, minLP = 0n, strong = true }) {
    const args = [Number(pool), !!fromX, BigInt(amountIn), BigInt(minLP), null];
    return strong ? this._strongSend("zapIn", args) : this._eSend("zapIn", args);
  }

  // ------------------------------------------------------------------ claims and pay links (ClaimDesk)
  /**
   * CREATE PAY LINK (E within the eNew allowance, or EQ within qStranger). Returns the send result plus the link id
   * read from ClaimDesk's LinkCreated event. The secret itself never leaves the caller.
   */
  async createLink({ asset = 0, amount, secretHash, strong = false }) {
    const args = [asset, BigInt(amount), secretHash, null];
    const r = strong ? await this._strongSend("createLink", args) : await this._eSend("createLink", args);
    const ev = this._deskEvents(r.receipt, "LinkCreated")[0];
    return { ...r, linkId: ev ? BigInt(ev.args.id) : null };
  }

  /** Cancel one of this account's own unclaimed claimables or links (M; works while frozen, no session needed). */
  cancelClaimable(claimId) { return this.sendTx(this.iface.encodeFunctionData("cancelClaimable", [BigInt(claimId)])); }

  _needDesk() { if (!this.desk) throw new ClientError("BadConfig", "this deployment has no ClaimDesk"); return this.desk; }

  /** Claim money sent to this address (ClaimDesk.claim; msg.sender must be the recipient). */
  claim(claimId) { return this.sendTx(this.deskIface.encodeFunctionData("claim", [BigInt(claimId)]), { to: this._needDesk() }); }

  /**
   * Claim a pay link to `claimer` (default this address): commit keccak256(abi.encode(id, secret, claimer)), wait for
   * the next block (a same-block reveal is refused by design), reveal. Delivery is fixed to `claimer` by the commitment.
   */
  async claimLink({ linkId, secret, claimer = this.address, pollMs = 1000, nudge = null }) {
    const desk = this._needDesk();
    const commitment = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "bytes32", "address"], [BigInt(linkId), secret, getAddress(claimer)]));
    const c = await this.sendTx(this.deskIface.encodeFunctionData("commit", [commitment]), { to: desk });
    const at = Number(c.receipt?.blockNumber ?? (await this.provider.getBlockNumber()));
    // `nudge` (optional): a local test chain that mines only on demand is asked for a block here.
    while (Number(await this.provider.getBlockNumber()) <= at) { if (nudge) await nudge(); else await new Promise((r) => setTimeout(r, pollMs)); }
    return this.sendTx(this.deskIface.encodeFunctionData("reveal", [BigInt(linkId), secret, getAddress(claimer)]), { to: desk });
  }

  _deskEvents(receipt, name) {
    const out = [];
    for (const l of receipt?.logs ?? []) {
      if (!this.desk || getAddress(l.address) !== this.desk) continue;
      try { const p = this.deskIface.parseLog(l); if (p && p.name === name) out.push(p); } catch { /* another event */ }
    }
    return out;
  }
}

module.exports = { KeelClient, ClientError, gasLimitFor, strongGasLimitFor, defaultGasPolicy, DEST, authIndex, toText: ct.toText, explainError: errors.explainError };
