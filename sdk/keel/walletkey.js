"use strict";
// Device-bound wallet key (ARCHITECTURE 3.1, D41): a fresh secp256k1 key, stored encrypted under a NON-EXTRACTABLE
// WebCrypto AES-GCM-256 key that is generated in, and only usable by, this browser profile (IndexedDB stores the
// CryptoKey object by structured clone; its raw bytes can never be read by script). No passphrase: Keel assumes this
// key can leak, and the contracts bound what it can do. AAD "KEEL WALLET KEY v1|" + address binds the record to its address.
// Browser-safe: WebCrypto and ethers only. IndexedDB is used only by idbStore(); tests use memoryStore().
const { Wallet, SigningKey, computeAddress } = require("ethers");
const { hex, utf8, randomBytes, zeroize, subtle } = require("./bytes");

const RECORD = "walletkey";
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const aad = (address) => utf8("KEEL WALLET KEY v1|" + address.toLowerCase());

/** In-memory store with the same interface as idbStore (tests, Node scripts). */
function memoryStore() {
  const m = new Map();
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, del: async (k) => { m.delete(k); } };
}

/** IndexedDB store (browser): database `dbName` (default "keel-app", A2.4), object store "kv". */
function idbStore(dbName = "keel-app") {
  const idb = globalThis.indexedDB;
  if (!idb) throw new Error("IndexedDB is not available here");
  const db = new Promise((resolve, reject) => {
    const r = idb.open(dbName, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const tx = async (mode, fn) => {
    const d = await db;
    return new Promise((resolve, reject) => {
      const t = d.transaction("kv", mode);
      const req = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  return { get: (k) => tx("readonly", (s) => s.get(k)), put: (k, v) => tx("readwrite", (s) => s.put(v, k)), del: (k) => tx("readwrite", (s) => s.delete(k)) };
}

class WalletKey {
  constructor(record, store) { this._r = record; this._store = store; this.address = record.address; }

  /** Create and store a fresh key (refuses to overwrite an existing one). */
  static async create({ store }) {
    if (await store.get(RECORD)) throw new Error("a wallet key already exists in this store");
    let sk;
    do { sk = randomBytes(32); } while (BigInt(hex(sk)) === 0n || BigInt(hex(sk)) >= SECP_N);
    const address = computeAddress(new SigningKey(hex(sk)).publicKey);
    const wrapKey = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = randomBytes(12);
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: aad(address) }, wrapKey, sk));
    zeroize(sk);
    const record = { v: 1, address, wrapKey, iv, ct };
    await store.put(RECORD, record);
    return new WalletKey(record, store);
  }

  /** Load the stored key, or null. */
  static async load({ store }) {
    const r = await store.get(RECORD);
    return r ? new WalletKey(r, store) : null;
  }

  /**
   * Run `fn(privateKeyHex)` with the unwrapped key. The byte buffer is wiped afterwards; the hex string handed to `fn`
   * (and anything ethers derives from it) cannot be wiped in JavaScript and lives until garbage collection.
   */
  async withPrivateKey(fn) {
    const sk = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: this._r.iv, additionalData: aad(this.address) }, this._r.wrapKey, this._r.ct));
    try {
      const h = hex(sk);
      if (computeAddress(new SigningKey(h).publicKey) !== this.address) throw new Error("wallet key record does not match its address");
      return await fn(h);
    } finally {
      zeroize(sk);
    }
  }

  /** A minimal ethers-compatible signer bound to `provider` that unwraps the key for each signature. */
  connect(provider) {
    const self = this;
    return {
      address: self.address,
      provider,
      getAddress: async () => self.address,
      signTransaction: (tx) => self.withPrivateKey((h) => new Wallet(h, provider).signTransaction(tx)),
      sendTransaction: (tx) => self.withPrivateKey((h) => new Wallet(h, provider).sendTransaction(tx)),
      signMessage: (m) => self.withPrivateKey((h) => new Wallet(h).signMessage(m)),
    };
  }

  /** Delete the key from the store. */
  async destroy() { await this._store.del(RECORD); }
}

module.exports = { WalletKey, memoryStore, idbStore };
