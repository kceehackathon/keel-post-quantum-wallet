// The SDK's MODEL session provider (a local simulation of QoreChain windows; NOT the chain), made to survive a page
// reload (it keeps its state in memory only) and wired to the local stand-in key registry. Labelled MODEL on screen.
import sdk from "keel-sdk/app";
import type { LocalBridge } from "./bridge";

const { ModelSessionProvider } = sdk.model;

type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

const ser = (x: any): any => (typeof x === "bigint" ? { $big: x.toString() } : x instanceof Uint8Array ? { $u8: Array.from(x) } : Array.isArray(x) ? x.map(ser) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, ser(v)])) : x);
const de = (x: any): any => (x && typeof x === "object" && "$big" in x ? BigInt(x.$big) : x && typeof x === "object" && "$u8" in x ? Uint8Array.from(x.$u8) : Array.isArray(x) ? x.map(de) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, de(v)])) : x);

export class PersistentModelProvider extends ModelSessionProvider {
  storageKey: string;
  kv: KV;
  bridge: LocalBridge;
  constructor(o: { getBlockNumber: () => Promise<number>; withPrivateKey: (a: string, fn: (h: string) => Promise<any>) => Promise<any>; bridge: LocalBridge; kv: KV; storageKey?: string }) {
    super({ getBlockNumber: o.getBlockNumber, withPrivateKey: o.withPrivateKey });
    this.bridge = o.bridge;
    this.kv = o.kv;
    this.storageKey = o.storageKey ?? "keel-app:model-session";
    const raw = this.kv.getItem(this.storageKey);
    if (raw) {
      const s = de(JSON.parse(raw));
      this.keys = new Map(s.keys);
      this.windows = new Map(s.windows);
      this.sequences = new Map(s.sequences);
      this.log = s.log ?? [];
    }
  }
  _save() {
    this.kv.setItem(this.storageKey, JSON.stringify(ser({ keys: [...this.keys], windows: [...this.windows], sequences: [...this.sequences], log: this.log.slice(-50) })));
  }
  async registerKey(a: any) {
    const r = await super.registerKey(a);
    await this.bridge.registerKeyStatus(a.address, a.pqPublicKey); // the chain's registry now answers with this key
    this._save();
    return r;
  }
  async openWindow(a: any) { const r = await super.openWindow(a); this._save(); return r; }
  async closeWindow(a: any) { const r = await super.closeWindow(a); this._save(); return r; }
  async admit(a: any) { const r = await super.admit(a); this._save(); return r; }
}
