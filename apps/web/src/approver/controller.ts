// The Approver document's logic around the SDK's Approver core (sdk/keel/approver/core.js):
//   - its own storage (IndexedDB "keel-approver"): the encrypted key envelope, the public key, the recovery-sheet
//     record (tip and safe account only, never the words), addresses it has approved before, its RPC endpoints;
//   - unlock with the passphrase; the seed lives in the SDK's SeedHolder for at most 5 minutes idle or until the tab
//     hides, then it is overwritten;
//   - the request screen: the core checks the request against the Approver's OWN bundled manifest and renders the
//     calldata by eth_call AND with its own encoder; the screen shows only that text. A page-supplied `hint` is never
//     shown (the core drops it, and nothing here reads it);
//   - the "not part of what you sign" facts, fetched by the Approver itself (context.ts).
import { JsonRpcProvider, getAddress, hexlify } from "ethers";
import sdk from "keel-sdk/approver";
import { fetchContext, type RequestContext, type SheetRecord } from "./context";

const { approver: A, provider: P } = sdk;
const { createApprover, SeedHolder, MISMATCH } = A.core;
const { envelope, pqkey, protocol } = A;

export const APPROVER_DOCUMENT_MARKER = "KEEL-APPROVER-DOCUMENT";
export const IDLE_MS = 5 * 60_000;

export type Store = { get(k: string): Promise<any>; put(k: string, v: any): Promise<void>; del(k: string): Promise<void> };
export type Pending = { id: string; screen: any; context: RequestContext | null; origin: string; resolve: (ok: boolean) => void };
export type Refusal = { code: string; message: string };
export type State = "loading" | "no-key" | "locked" | "unlocked";

export class ApproverController {
  manifest: any;
  store: Store;
  rpcUrls: string[];
  state: State = "loading";
  account: string | null = null;
  publicKey: Uint8Array | null = null;
  env: any = null;
  sheet: SheetRecord = null;
  known: string[] = [];
  pending: Pending | null = null;
  refusal: Refusal | null = null;
  lastApproved: string | null = null;
  seeds: any;
  core: any = null;
  private listeners = new Set<() => void>();
  endpoint: any = null;
  private origin = "";

  constructor(o: { manifest: any; store: Store; rpcUrls: string[]; idleMs?: number }) {
    this.manifest = o.manifest;
    this.store = o.store;
    this.rpcUrls = o.rpcUrls;
    this.seeds = new SeedHolder({ idleMs: o.idleMs ?? IDLE_MS });
    const lock = this.seeds.lock.bind(this.seeds);
    this.seeds.lock = () => { lock(); if (this.state === "unlocked") { this.state = "locked"; this.emit(); } };
  }

  on(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  emit() { for (const l of [...this.listeners]) l(); }

  get providers() { return this.rpcUrls.map((u) => new JsonRpcProvider(u, Number(this.manifest.chainId), { staticNetwork: true, cacheTimeout: -1 })); }
  get pkHash(): string | null { return this.publicKey ? pqkey.pkHash(this.publicKey) : null; }

  async load() {
    const settings = await this.store.get("settings");
    if (settings?.rpcUrls?.length) this.rpcUrls = settings.rpcUrls;
    this.env = (await this.store.get("envelope")) ?? null;
    this.sheet = (await this.store.get("sheet")) ?? null;
    this.known = (await this.store.get("known")) ?? [];
    if (this.env) {
      const e = envelope.validate(this.env);
      const pk = (await this.store.get("publicKey")) as Uint8Array | undefined;
      if (!pk || pqkey.pkHash(pk) !== e.pkHash) throw new Error("the stored public key does not match the key envelope");
      if (e.chainId !== this.manifest.chainId) throw new Error(`this Approver's key is for chain ${e.chainId}, the build is for ${this.manifest.chainId}`);
      this.account = getAddress(e.account);
      this.publicKey = pk;
      this.state = "locked";
      this.buildCore();
    } else {
      this.state = "no-key";
    }
    this.emit();
  }

  /** Create the Approver key for `account`, sealed under `passphrase` (Argon2id 64 MiB, AES-256-GCM). Unlocks it. */
  async create(account: string, passphrase: string) {
    if (this.env) throw new Error("this Approver already holds a key");
    const seed = pqkey.randomSeed();
    const env = await envelope.seal({ seed, passphrase, chainId: this.manifest.chainId, account: getAddress(account) });
    const pk = pqkey.publicKeyOf(seed);
    await this.store.put("envelope", env);
    await this.store.put("publicKey", pk);
    this.env = env;
    this.account = getAddress(account);
    this.publicKey = pk;
    this.buildCore();
    this.seeds.set(seed);
    this.state = "unlocked";
    this.emit();
  }

  exportBackup(): { filename: string; text: string } { return envelope.exportBackup(this.env); }

  /** Re-import a backup file and decrypt it once (A3.2: onboarding waits for this or an explicit opt-out). */
  async testBackup(text: string, passphrase: string) {
    const env = envelope.importBackup(text, { chainId: this.manifest.chainId, account: this.account! });
    if (env.pkHash !== this.env.pkHash) throw new Error("this backup file holds a different key");
    const seed = await envelope.open(env, passphrase, { chainId: this.manifest.chainId, account: this.account! });
    sdk.bytes.zeroize(seed);
    await this.store.put("backupChecked", new Date().toISOString());
  }

  async unlock(passphrase: string) {
    const seed = await envelope.open(this.env, passphrase, { chainId: this.manifest.chainId, account: this.account! });
    this.seeds.set(seed);
    this.state = "unlocked";
    this.emit();
  }

  lock() { this.seeds.lock(); }

  private buildCore() {
    this.core = createApprover({
      manifest: this.manifest,
      account: this.account,
      publicKey: this.publicKey,
      rpcs: this.providers,
      seeds: this.seeds,
      // The SDK core refuses OPEN ACCOUNT / SET SAFE ACCOUNT with any sheet but this one (SheetNotOwn), before the screen.
      sheet: () => (this.sheet ? { sheetTip: this.sheet.sheetTip, safeAccount: this.sheet.safeAccount, safePublicKey: this.sheet.safePublicKey ?? null } : null),
      context: (screen: any) => fetchContext(screen, { manifest: this.manifest, provider: this.providers[0], known: this.known, sheet: this.sheet, ownPkHash: this.pkHash! }),
      confirm: (screen: any) => new Promise<boolean>((resolve) => {
        this.refusal = null;
        this.pending = { id: screen.id, screen, context: screen.context ?? null, origin: this.origin, resolve };
        this.emit();
      }),
      unlock: async () => { throw Object.assign(new Error("Locked: the Approver is locked"), { code: "Locked" }); },
    });
  }

  /** The person pressed Approve. Unlocks first when needed; refuses if the context blocked this request. */
  async approve(passphrase?: string) {
    const p = this.pending;
    if (!p) return;
    if (p.context?.items.some((i) => i.block)) throw new Error("approving is disabled for this request");
    if (!this.seeds.unlocked) {
      if (!passphrase) throw new Error("type your passphrase to approve");
      await this.unlock(passphrase);
    }
    this.pending = null;
    p.resolve(true);
    this.emit();
  }

  decline() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    p.resolve(false);
    this.emit();
  }

  /** Handle one protocol message (the endpoint calls this; tests call it directly). */
  async handle(msg: any, meta: { origin: string } = { origin: "" }) {
    this.origin = meta.origin;
    if (!this.core) return protocol.errResponse(typeof msg?.id === "string" ? msg.id : "", "NoKey", "this Approver has no key yet");
    const resp = await this.core.handle(msg);
    if (!resp.ok) {
      if (resp.error.code !== "Declined") this.refusal = { code: resp.error.code, message: resp.error.code === "RenderMismatch" ? MISMATCH : resp.error.message };
      this.pending = null;
    } else {
      this.refusal = null;
      await this.rememberRecipients(msg);
    }
    this.emit();
    return resp;
  }

  private async rememberRecipients(msg: any) {
    // Remember addresses from the texts this Approver itself rendered (for later look-alike checks).
    try {
      const req = protocol.validateRequest(msg);
      for (const it of req.items) {
        if (it.kind !== "evm-call") continue;
        const text = sdk.cleartext.toText(sdk.render.render({ chainId: this.manifest.chainId, assetInfo: (id: number) => this.assetInfo(id), keyHashOf: () => this.pkHash }, getAddress(it.app), this.account, it.calldata));
        const m = /\n(?:To|Payee) (0x[0-9a-fA-F]{40})\n/.exec(text);
        if (m && !this.known.some((k) => k.toLowerCase() === m[1].toLowerCase())) this.known = [...this.known, getAddress(m[1])];
        this.lastApproved = text.split("\n")[0];
      }
      await this.store.put("known", this.known);
    } catch { /* a failure here never affects signing */ }
  }

  private assetInfo(id: number) {
    const a = sdk.deployments.assetsOf(this.manifest).get(Number(id));
    if (!a) throw new Error("unknown asset");
    return a;
  }

  /** Listen for requests from the pinned app origin(s) (postMessage). */
  listen(self: any, allowedOrigins: string[]) {
    this.endpoint?.close();
    this.endpoint = new protocol.ApproverEndpoint({ self, allowedOrigins, handle: (m: any, meta: any) => this.handle(m, meta), facts: () => (this.core ? this.core.facts() : Promise.resolve(null)) });
    return () => this.endpoint?.close();
  }

  async saveSheet(rec: { sheetTip: string; safeAccount: string; safePublicKey?: string }) {
    this.sheet = { sheetTip: rec.sheetTip.toLowerCase(), safeAccount: getAddress(rec.safeAccount), safePublicKey: rec.safePublicKey ? hexlify(rec.safePublicKey).toLowerCase() : undefined, createdAt: new Date().toISOString() };
    await this.store.put("sheet", this.sheet);
    this.emit();
  }

  async setRpcUrls(urls: string[]) {
    this.rpcUrls = urls;
    await this.store.put("settings", { rpcUrls: urls });
    if (this.account) this.buildCore();
    this.emit();
  }

  /** The PUBLIC facts the app needs (the protocol's "facts" message; never a secret). */
  async factsMessage() {
    if (!this.core) throw new Error("this Approver has no key yet");
    return this.core.facts();
  }

  /** Window bounds the core enforces (D71), for display. */
  static bounds = P.WINDOW_BOUNDS;
}
