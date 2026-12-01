// Wiring of the app document: chain provider, wallet key, session provider, Approver transport, client and the data
// module. Everything security-relevant comes from the chain or from the Approver; this file only connects them.
import { JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, getAddress, getBytes, hexlify } from "ethers";
import sdk from "keel-sdk/app";
import { AppClient } from "./client";
import { createChainData, type ChainData } from "./data/chain";
import { createLocalBridge, type LocalBridge } from "./local/bridge";
import { PersistentModelProvider } from "./local/model";
import { MAX_FEE_PER_GAS_WEI, approverLocation, config } from "../shared/config";

const { deployments, walletkey, protocol, pqkey } = sdk;

/** Public facts the Approver hands the app (protocol "facts" message; never secrets). Re-checked against the chain. */
export type ApproverInfo = { account: string; publicKey: string; sheetTip: string | null; safeAccount: string | null; safePublicKey: string | null; sheetSkipped?: boolean };

export type AsyncStore = { get(k: string): Promise<any>; put(k: string, v: any): Promise<void>; del(k: string): Promise<void> };
export type SyncKV = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem?(k: string): void };

export type Transport = {
  request(fields: any): Promise<string[]>;
  close?(): void;
  facts?(o: { chainId: number }): Promise<any>;
  onFacts?(o: { chainId: number }, fn: (f: any) => void, onBad?: (e: any) => void): () => void;
  openPage?(route: string): Promise<void>;
};

export type ServiceOptions = {
  manifestJson?: any;
  evmRpc?: string;
  store?: AsyncStore;
  kv?: SyncKV;
  /** Approver transport factory; default: the browser's Same/CrossOriginTransport per config. */
  transport?: () => Transport;
  /** Use the SDK's MODEL session provider (local test chain). Default: true on chain 31337. */
  model?: boolean;
};

/** Facts as the app keeps them, after the protocol's own validation (protocol.validateFacts). */
export function validateApproverInfo(x: any, account: string): ApproverInfo {
  if (!x || typeof x !== "object") throw new Error("not an object");
  if (getAddress(x.account) !== getAddress(account)) throw new Error("the Approver key belongs to another wallet key");
  if (typeof x.publicKey !== "string" || getBytes(x.publicKey).length !== pqkey.PK_LEN) throw new Error("bad public key");
  if (x.sheetTip !== null && x.sheetTip !== undefined && !/^0x[0-9a-f]{64}$/.test(x.sheetTip)) throw new Error("bad sheet tip");
  if (x.safeAccount !== null && x.safeAccount !== undefined) getAddress(x.safeAccount);
  if (x.safePublicKey && getBytes(x.safePublicKey).length !== pqkey.PK_LEN) throw new Error("bad safe account key");
  return { account: getAddress(x.account), publicKey: hexlify(x.publicKey), sheetTip: x.sheetTip ?? null, safeAccount: x.safeAccount ? getAddress(x.safeAccount) : null, safePublicKey: x.safePublicKey ? hexlify(x.safePublicKey) : null, sheetSkipped: !!x.sheetSkipped };
}

/** The browser's Approver window: a popup, so it stays visible next to the app (a hidden tab locks itself). */
export function browserWindowShim() {
  return {
    location: window.location,
    addEventListener: window.addEventListener.bind(window),
    removeEventListener: window.removeEventListener.bind(window),
    open: (url: string, name: string) => window.open(url, name, "popup=yes,width=520,height=880"),
  };
}

export function browserTransport(): Transport {
  const loc = approverLocation(window.location.origin);
  const self = browserWindowShim();
  return loc.sameOrigin
    ? new protocol.SameOriginTransport({ self, approverUrl: "/approve.html" })
    : new protocol.CrossOriginTransport({ self, approverOrigin: loc.origin });
}

type Listener = () => void;

/** The Approver refuses here: a page asking the "thief's" client for a signature gets this. */
const NO_APPROVER: Transport = { request: async () => { throw Object.assign(new Error("NoApprover: the wallet key alone has no Approver"), { code: "NoApprover" }); } };

export class KeelApp {
  manifest: any;
  provider: JsonRpcProvider;
  data: ChainData;
  store: AsyncStore;
  kv: SyncKV;
  bridge: LocalBridge | null;
  isModel: boolean;
  walletKey: any = null;
  client: AppClient | null = null;
  session: any = null;
  approverInfo: ApproverInfo | null = null;
  factsError: string | null = null;
  approverBusy = false;
  lastSend: { gasLimit: bigint; strong: boolean } | null = null;
  private makeTransport: () => Transport;
  private birthKey: (account: string) => string;
  private remember: boolean;
  private transport: Transport | null = null;
  private offFacts: (() => void) | null = null;
  private listeners = new Set<Listener>();

  constructor(o: ServiceOptions = {}) {
    this.manifest = deployments.parseManifest(o.manifestJson ?? config.manifestJson);
    const rpc = o.evmRpc ?? config.evmRpc;
    // cacheTimeout -1: ethers otherwise answers an identical request from a 250 ms cache (the SDK reads nonces raw
    // anyway; this keeps every screen read fresh too).
    this.provider = new JsonRpcProvider(rpc, Number(this.manifest.chainId), { staticNetwork: true, cacheTimeout: -1, pollingInterval: this.manifest.chainId === 31337 ? 200 : 2000 });
    this.store = o.store ?? walletkey.idbStore("keel-app");
    this.kv = o.kv ?? window.localStorage;
    // Remembered event reads and account birth blocks, per deployment. Not on the local chain: it restarts from block 0
    // with the same addresses, so anything remembered would be about another chain.
    const remember = Number(this.manifest.chainId) !== 31337;
    const scope = `${this.manifest.chainId}.${String(this.manifest.contracts.KeelAccounts).toLowerCase()}`;
    this.birthKey = (account: string) => `keel.birth.${scope}.${account.toLowerCase()}`;
    this.remember = remember;
    this.data = createChainData({
      manifest: this.manifest, provider: this.provider,
      logStore: remember ? { get: (k) => this.kv.getItem(`keel.logs.1.${scope}.${k}`), set: (k, v) => this.kv.setItem(`keel.logs.1.${scope}.${k}`, v) } : undefined,
      birthBlock: remember ? (account) => { const v = Number(this.kv.getItem(this.birthKey(account))); return Number.isInteger(v) && v > 0 ? v : undefined; } : undefined,
    });
    this.isModel = o.model ?? this.manifest.chainId === 31337;
    this.bridge = this.manifest.chainId === 31337 ? createLocalBridge(rpc) : null;
    this.makeTransport = o.transport ?? browserTransport;
  }

  on(fn: Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const l of [...this.listeners]) l(); }

  /** Load the wallet key and the Approver's public facts from this browser's storage. */
  async load() {
    try {
      this.walletKey = await walletkey.WalletKey.load({ store: this.store });
      const info = await this.store.get("approverInfo");
      if (info && this.walletKey) {
        try { this.approverInfo = validateApproverInfo(info, this.walletKey.address); } catch { this.approverInfo = null; }
      }
      if (this.walletKey) this.buildClient();
    } finally {
      // Until this browser's storage has been read, nobody knows whether this is a new user: the screens must not
      // decide (found on Diana: a returning user opening #/send was sent to onboarding, then to Home).
      this.loaded = true;
      this.emit();
    }
  }

  /** True once load() has read this browser's storage (wallet key, Approver facts). */
  loaded = false;

  get address(): string | null { return this.walletKey?.address ?? null; }
  get chainId(): number { return Number(this.manifest.chainId); }

  async createWalletKey() {
    if (this.walletKey) return this.walletKey;
    // The chain's head BEFORE the key exists: no event of the new address can be older (see createChainData).
    const head = this.remember ? await this.provider.getBlockNumber().catch(() => 0) : 0;
    this.walletKey = await walletkey.WalletKey.create({ store: this.store });
    if (head > 0) { try { this.kv.setItem(this.birthKey(this.walletKey.address), String(head)); } catch { /* reads start at the deployment instead */ } }
    this.buildClient();
    this.emit();
    return this.walletKey;
  }

  /** The Approver transport (created once): evm-call triples registered with the local verifier stand-in on 31337. */
  getTransport(): Transport {
    if (this.transport) return this.transport;
    const t = this.makeTransport();
    if (typeof t.onFacts === "function") {
      this.offFacts = t.onFacts({ chainId: this.chainId }, (f) => { void this.acceptFacts(f); }, (e) => { this.factsError = e?.message ?? String(e); this.emit(); });
    }
    const wk = this.walletKey;
    this.transport = this.bridge ? { ...t, ...this.bridge.wrapTransport(t, () => wk.address, () => (this.approverInfo ? getBytes(this.approverInfo.publicKey) : null)), facts: t.facts?.bind(t), openPage: t.openPage?.bind(t) } : t;
    return this.transport;
  }

  /** Open one of the Approver's pages (create, sheet, connect) in the window the transport pins. */
  async openApprover(route: string) {
    const t = this.getTransport();
    if (typeof t.openPage === "function") await t.openPage(route).catch((e: any) => { this.factsError = e?.message ?? String(e); this.emit(); });
  }

  /** Ask the Approver for its public facts (account, key, sheet) and keep them. */
  async askApproverFacts() {
    const t = this.getTransport();
    if (typeof t.facts !== "function") throw new Error("this Approver connection cannot answer");
    return this.acceptFacts(await t.facts({ chainId: this.chainId }));
  }

  /**
   * Keep the Approver's public facts (already validated by the protocol: origin- and window-pinned, chain-pinned).
   * A different key is accepted only while none is registered on chain for this account.
   */
  async acceptFacts(x: any) {
    if (!this.walletKey) throw new Error("no wallet key yet");
    const info = validateApproverInfo({ sheetSkipped: this.approverInfo?.sheetSkipped ?? false, ...x }, this.walletKey.address);
    if (this.approverInfo && this.approverInfo.publicKey !== info.publicKey) {
      const ks = await this.data.keyStatus(this.walletKey.address);
      if (ks.registered) { this.factsError = "A different Approver key is already registered for this account."; this.emit(); throw new Error(this.factsError); }
    }
    this.approverInfo = info;
    this.factsError = null;
    await this.store.put("approverInfo", info);
    this.emit();
    return info;
  }

  async skipSheet() {
    if (!this.approverInfo) throw new Error("create the Approver key first");
    this.approverInfo = { ...this.approverInfo, sheetSkipped: true };
    await this.store.put("approverInfo", this.approverInfo);
    this.emit();
  }

  private approverFacade(): Transport {
    const app = this;
    return {
      async request(fields: any) {
        app.approverBusy = true; app.emit();
        try { return await app.getTransport().request(fields); } finally { app.approverBusy = false; app.emit(); }
      },
    };
  }

  private buildClient() {
    const wk = this.walletKey;
    const withPrivateKey = (_a: string, fn: (h: string) => Promise<any>) => wk.withPrivateKey(fn);
    let wallet = wk.connect(this.provider);
    if (this.isModel) {
      this.session = new PersistentModelProvider({ getBlockNumber: () => this.provider.getBlockNumber(), withPrivateKey, bridge: this.bridge!, kv: this.kv, storageKey: `keel-app:model-session:${wk.address.toLowerCase()}` });
      // The model charges every admitted tx gasLimit x maxFeePerGas against the window, like Diana (212.5 gwei measured).
      wallet = this.session.wrapSigner(wallet, { maxFeePerGas: MAX_FEE_PER_GAS_WEI });
    } else {
      this.session = null; // set by ensureSession() (the inpage provider is an ES module, loaded on demand)
    }
    this.client = new AppClient({ manifest: this.manifest, provider: this.provider, wallet, approver: this.approverFacade(), session: this.session ?? undefined, noncePoll: this.isModel ? { pollMs: 200, tries: 5 } : undefined });
    this.client.onSent = (r: any) => { this.lastSend = { gasLimit: r.gasLimit, strong: r.strong }; this.emit(); };
  }

  /** On a real network: the in-page session provider (Cosmos lane through the /lcd rewrite). */
  async ensureSession() {
    if (this.session || !this.walletKey) return;
    const { createInpageProvider } = await import("keel-sdk/inpage");
    const wk = this.walletKey;
    this.session = createInpageProvider({ withPrivateKey: (_a: string, fn: any) => wk.withPrivateKey(fn), lcd: config.lcd });
    const keep = this.client!;
    this.client = new AppClient({ manifest: this.manifest, provider: this.provider, wallet: wk.connect(this.provider), approver: this.approverFacade(), session: this.session });
    this.client.onSent = keep.onSent;
  }

  /** Local test chain: the QOR faucet stand-in (fees). */
  async fundLocally() {
    if (!this.bridge || !this.address) throw new Error("the local faucet exists only on the local test chain");
    await this.bridge.fund(this.address);
    this.emit();
  }

  /**
   * Local test chain: "Get test fUSD" (mint the test token to this account's deposit address and credit it). Until a
   * recovery sheet is committed, Keel keeps the balance at 50 fUSD or less (D28, an app rule).
   */
  async getTestFusd(amount: bigint) {
    if (!this.bridge || !this.address) throw new Error("test fUSD can be minted only on the local test chain");
    const ov = await this.data.overview(this.address);
    const sheetSet = ov.available && !!(ov.value.sheetTip || (ov.value.safeAccount && ov.value.safeAccount !== ZeroAddress));
    if (!sheetSet) {
      const bal = ov.available ? ov.value.balanceUsd : 0n;
      const cap = 50n * 10n ** BigInt(this.data.fusdDecimals);
      if (bal + amount > cap) amount = cap > bal ? cap - bal : 0n;
      if (amount === 0n) throw Object.assign(new Error("SheetFirst: without a recovery sheet Keel keeps your balance at 50 fUSD or less"), { code: "SheetFirst" });
    }
    await this.bridge.testFusd(this.manifest, this.address, amount);
    this.emit();
    return amount;
  }

  /** Local test chain, M2: "Get test fETH" (1 fETH). Needs the recovery sheet like test fUSD (the 50 fUSD rule). */
  async getTestToken(symbol: string, amount: bigint) {
    if (!this.bridge || !this.address) throw new Error("test tokens can be minted only on the local test chain");
    const ov = await this.data.overview(this.address);
    const sheetSet = ov.available && !!(ov.value.sheetTip || (ov.value.safeAccount && ov.value.safeAccount !== ZeroAddress));
    if (!sheetSet) throw Object.assign(new Error("SheetFirst: without a recovery sheet Keel keeps your balance at 50 fUSD or less"), { code: "SheetFirst" });
    await this.bridge.testToken(this.manifest, this.address, symbol, amount);
    this.emit();
    return amount;
  }

  /** Credit whatever sits in the deposit address (on the local chain the stand-in keeper does it). */
  async creditDeposit() {
    if (!this.address) return;
    // On QoreChain the login window lists KeelAccounts and ClaimDesk only, not KeelLedger.flush: the keeper
    // (scripts/keeper/keeper.mjs, its own account and window) credits deposits. Never pretend to do it here.
    if (this.bridge) await this.bridge.flush(this.manifest, this.address);
    else throw Object.assign(new Error("KeeperCredits: on QoreChain the keeper credits deposits automatically, usually within about a minute"), { code: "KeeperCredits" });
    this.emit();
  }

  async registerApproverKey() {
    if (!this.client || !this.approverInfo) throw new Error("create the Approver key first");
    await this.ensureSession();
    const r = await this.client.registerKey({ pqPublicKey: getBytes(this.approverInfo.publicKey) });
    // A3.5 step 4: refuse to continue unless the chain now reports exactly the Approver's key, ML-DSA-87, proven.
    const ks = await this.data.keyStatus(this.address!);
    if (!ks.registered || ks.algorithmId !== 1 || !ks.possessionProven || ks.publicKey.toLowerCase() !== this.approverInfo.publicKey.toLowerCase()) {
      throw new Error("The chain does not report your Approver key for this account. Do not continue; start again.");
    }
    this.emit();
    return r;
  }

  /**
   * The safe account must have its own registered key before OPEN ACCOUNT can commit it (D27; KeelAccounts checks
   * QorePQC.registeredKey). Locally the key-registry stand-in reports it. On QoreChain the safe account registers
   * itself (its own first transaction); until it has, this says so.
   */
  async safeAccountReady(): Promise<{ ready: boolean; why?: string }> {
    const i = this.approverInfo;
    if (!i?.safeAccount) return { ready: true };
    const ks = await this.data.keyStatus(i.safeAccount);
    let registered = ks.registered && ks.possessionProven && ks.algorithmId === 1;
    if (!registered && this.bridge && i.safePublicKey) {
      await this.bridge.registerKeyStatus(i.safeAccount, getBytes(i.safePublicKey));
      registered = true;
    }
    if (!registered) return { ready: false, why: "Your safe account has not registered its own key on QoreChain yet, so Keel can't commit it. The Approver registers it once the safe account holds a little test QOR (make the sheet again there), or open now without the sheet and add it later on the Safety page (a new safe account waits 72 hours)." };
    // the safe account must also have accepted this account (KeelAccounts.acceptAsSafe, sent by the safe account)
    if (this.address && !(await this.data.acceptsAsSafe(i.safeAccount, this.address))) {
      if (this.bridge) { await this.bridge.acceptAsSafe(this.manifest, i.safeAccount, this.address); return { ready: true }; }
      return { ready: false, why: "Your safe address has not accepted this account yet, so Keel can't commit it. Send it the acceptance link shown on this page; the person or wallet that controls that address opens it and accepts. Or open now without the sheet and add it later on the Safety page (a new safe account waits 72 hours)." };
    }
    return { ready: true };
  }

  /** The page the controller of `safe` opens to accept `account` (hash route of this app). */
  acceptLink(safe: string | null, account: string): string {
    return sdk.safe.acceptLink(window.location.origin + window.location.pathname.replace(/[^/]*$/, ""), { account, safe: safe ?? undefined });
  }

  /** Whether `safe` currently accepts `account` (KeelAccounts.acceptsAsSafe). */
  hasAcceptedSafe(safe: string, account: string): Promise<boolean> {
    return sdk.safe.hasAcceptedSafe(this.provider, this.manifest, safe, account);
  }

  /** True when a browser wallet (an EIP-1193 provider such as window.ethereum) is present to send as the safe address. */
  get hasBrowserWallet(): boolean { return typeof (window as any).ethereum?.request === "function"; }

  /**
   * Accept (or stop accepting) `account` FROM the browser wallet's address, which must be `safe` when given. The
   * transaction is sent by that wallet, never by this app's wallet key. Returns the address that accepted.
   */
  async acceptWithBrowserWallet(account: string, safe: string | null, on = true): Promise<{ hash: string; safe: string }> {
    const eth = (window as any).ethereum;
    if (!eth?.request) throw Object.assign(new Error("NoBrowserWallet: no wallet found in this browser"), { code: "NoBrowserWallet" });
    const { BrowserProvider } = await import("ethers");
    const bp = new BrowserProvider(eth);
    await bp.send("eth_requestAccounts", []);
    const net = await bp.getNetwork();
    if (Number(net.chainId) !== this.chainId) throw Object.assign(new Error(`WrongNetwork: the wallet is on chain ${net.chainId}, this deployment is chain ${this.chainId}`), { code: "WrongNetwork" });
    const signer = await bp.getSigner();
    if (safe && getAddress(await signer.getAddress()) !== getAddress(safe)) throw Object.assign(new Error(`WrongAddress: the wallet is using ${await signer.getAddress()}, but this link is for ${safe}`), { code: "WrongAddress" });
    const r = await sdk.safe.acceptAsSafe({ signer, manifest: this.manifest, account, on });
    this.emit();
    return r;
  }

  /** Local test chain only: send the acceptance as the safe address (the node lets us act as any address). */
  async acceptLocally(safe: string, account: string, on = true) {
    if (!this.bridge) throw new Error("this shortcut exists only on the local test chain");
    await this.bridge.acceptAsSafe(this.manifest, safe, account, on);
    this.emit();
  }

  /** Onboarding step 6: one approval for login window + OPEN ACCOUNT + START SESSION. */
  async openAndLogin({ withSheet = true }: { withSheet?: boolean } = {}) {
    if (!this.client) throw new Error("no wallet key");
    await this.ensureSession();
    const i = this.approverInfo;
    let sheetTip = ZeroHash, safeAccount = ZeroAddress;
    if (withSheet && i?.sheetTip && i.safeAccount) {
      const s = await this.safeAccountReady();
      if (!s.ready) throw Object.assign(new Error("SafeKeyMissing: " + s.why), { code: "SafeKeyMissing" });
      sheetTip = i.sheetTip; safeAccount = i.safeAccount;
    }
    const r = await this.client.openAndLogin({ sheetTip, safeAccount });
    this.emit();
    return r;
  }

  /** The login window right now (null = logged out on the chain). */
  async windowNow(): Promise<null | { untilBlock: bigint; txsLeft: number; valueLeftUqor: bigint; targets: string[] }> {
    if (!this.address) return null;
    await this.ensureSession();
    if (!this.session) return null;
    try { return await this.session.queryWindow({ address: this.address }); } catch { return null; }
  }

  /**
   * A client that holds ONLY the wallet key (no Approver at all): the Thief view. By default it is this browser's own
   * wallet key (the leak simulated); a pasted private key works too. It sends through the same chain login (a window
   * belongs to the address, not to a device), so it can do exactly what a thief with the key could.
   */
  thiefClient(privateKey?: string): AppClient {
    if (!this.walletKey) throw new Error("no wallet key yet");
    let wallet: any;
    if (privateKey) {
      const w = new Wallet(privateKey, this.provider);
      if (getAddress(w.address) !== getAddress(this.walletKey.address)) throw new Error("that key belongs to another account");
      wallet = this.isModel ? this.session.wrapSigner(w, { maxFeePerGas: MAX_FEE_PER_GAS_WEI }) : w;
    } else {
      wallet = this.client!.wallet;
    }
    return new AppClient({ manifest: this.manifest, provider: this.provider, wallet, approver: NO_APPROVER });
  }

  closeTransport() { this.offFacts?.(); this.offFacts = null; this.transport?.close?.(); this.transport = null; }
}
