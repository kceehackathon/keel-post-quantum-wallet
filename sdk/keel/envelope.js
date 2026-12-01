"use strict";
// Strong-key envelope (ARCHITECTURE 3.2, frozen): Argon2id (m = 64 MiB, t = 3, p = 1, 16-byte salt, 32-byte output)
// -> AES-256-GCM through WebCrypto with a 12-byte random IV and the AAD
//   "KEEL APPROVER KEY v1|" + chainId + "|" + account(lowercase) + "|" + keccak256(pk)
// so an envelope cannot be moved to another account or paired with another key unnoticed. The plaintext is the 32-byte
// ML-DSA-87 seed only. The same JSON is stored in IndexedDB and in the backup file.
//
// KDF implementation: hash-wasm's Argon2id (WASM). A3.2 names @noble/hashes/argon2 first and hash-wasm as the switch
// "if the pure-JS cost exceeds 4 s"; the package instructions fix hash-wasm. The parameters are those of A3.2 either way
// and are recorded in the envelope, so later envelopes can raise them; opening refuses anything below the minimum.
// Browser-safe: WebCrypto (globalThis.crypto.subtle) and hash-wasm only.
const { argon2id } = require("hash-wasm");
const { unhex, utf8, b64, unb64, zeroize, randomBytes, subtle, equal } = require("./bytes");
const pqkey = require("./pqkey");

const KIND = "keel-approver-key";
const AAD_PREFIX = "KEEL APPROVER KEY v1|";
const KDF = Object.freeze({ alg: "argon2id", m: 65536, t: 3, p: 1, saltLen: 16, outLen: 32 }); // m in KiB (64 MiB)
const KDF_MAX = Object.freeze({ m: 4 * 1024 * 1024, t: 64, p: 16 }); // refuse absurd values (a crafted file must not hang the Approver)
const IV_LEN = 12;
const TAG_LEN = 16;
const CHAIN_IDS = Object.freeze([9800, 31337]);
const TOP_KEYS = ["v", "kind", "chainId", "account", "pkHash", "kdf", "cipher", "ct", "created"];

class EnvelopeError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "EnvelopeError"; this.code = code; }
}

/** The AAD string of A3.2 for (chainId, account, pkHash). */
const aadOf = (chainId, account, pkHashHex) => utf8(AAD_PREFIX + String(chainId) + "|" + account.toLowerCase() + "|" + pkHashHex.toLowerCase());

/** Passphrase bytes: NFKC-normalised UTF-8, so the same words typed on two keyboards give the same key. */
const passBytes = (passphrase) => {
  if (typeof passphrase !== "string" || passphrase.length === 0) throw new EnvelopeError("BadPassphrase", "empty passphrase");
  return utf8(passphrase.normalize("NFKC"));
};

/**
 * The A3.2 passphrase rule for user-chosen passphrases: at least 14 characters and at least 3 words.
 * @returns {{ok: boolean, reason?: string}}
 */
function checkPassphrase(passphrase) {
  if (typeof passphrase !== "string") return { ok: false, reason: "not a string" };
  const p = passphrase.normalize("NFKC").trim();
  if ([...p].length < 14) return { ok: false, reason: "at least 14 characters" };
  if (p.split(/\s+/).filter(Boolean).length < 3) return { ok: false, reason: "at least 3 words" };
  return { ok: true };
}

/**
 * A generated passphrase of `words` words drawn uniformly (rejection sampling) from `wordlist`.
 * A3.2 asks for 6 words of the EFF long list (7,776 words, about 77.5 bits), which is not a dependency of this repo.
 * Pass the EFF list as `wordlist` to get exactly that. The default is the BIP-39 English list (2,048 words, 11 bits
 * each) with 7 words (77 bits), the same strength with a list already installed (@scure/bip39).
 */
function generatePassphrase({ wordlist, words } = {}) {
  const list = wordlist ?? require("@scure/bip39/wordlists/english.js").wordlist;
  const n = words ?? (wordlist ? 6 : 7);
  if (!Array.isArray(list) || list.length < 2 || list.length > 65536) throw new RangeError("wordlist size");
  const bits = Math.log2(list.length) * n;
  if (bits < 77) throw new RangeError(`passphrase strength ${bits.toFixed(1)} bits is below 77`);
  const limit = 65536 - (65536 % list.length);
  const out = [];
  while (out.length < n) {
    const r = randomBytes(2);
    const v = (r[0] << 8) | r[1];
    if (v < limit) out.push(list[v % list.length]);
  }
  return out.join(" ");
}

function checkKdf(kdf) {
  if (!kdf || typeof kdf !== "object") throw new EnvelopeError("BadEnvelope", "kdf missing");
  const keys = Object.keys(kdf).sort().join(",");
  if (keys !== "alg,m,p,salt,t") throw new EnvelopeError("BadEnvelope", `kdf fields ${keys}`);
  if (kdf.alg !== "argon2id") throw new EnvelopeError("WeakParams", `kdf ${kdf.alg} is not argon2id`);
  for (const k of ["m", "t", "p"]) if (!Number.isSafeInteger(kdf[k])) throw new EnvelopeError("BadEnvelope", `kdf.${k}`);
  if (kdf.m < KDF.m) throw new EnvelopeError("WeakParams", `Argon2id memory ${kdf.m} KiB < ${KDF.m} KiB (64 MiB)`);
  if (kdf.t < KDF.t) throw new EnvelopeError("WeakParams", `Argon2id iterations ${kdf.t} < ${KDF.t}`);
  if (kdf.p < 1) throw new EnvelopeError("WeakParams", `Argon2id parallelism ${kdf.p} < 1`);
  if (kdf.m > KDF_MAX.m || kdf.t > KDF_MAX.t || kdf.p > KDF_MAX.p) throw new EnvelopeError("BadEnvelope", "kdf parameters above the sane maximum");
  if (kdf.m < 8 * kdf.p) throw new EnvelopeError("BadEnvelope", "kdf m < 8p");
  const salt = unb64Field(kdf.salt, "kdf.salt");
  if (salt.length !== KDF.saltLen) throw new EnvelopeError("WeakParams", `salt ${salt.length} bytes, need ${KDF.saltLen}`);
  return salt;
}

function unb64Field(v, what) {
  try { return unb64(v); } catch { throw new EnvelopeError("BadEnvelope", `${what} is not base64`); }
}

/**
 * Validate an envelope's structure and parameters without the passphrase. Refuses weak KDF parameters
 * (m < 64 MiB or t < 3), unknown algorithms, unknown fields, chain ids other than 9800/31337 and malformed values.
 * @param {object} env parsed envelope
 * @param {{chainId?: number, account?: string}} [expect] optional values the envelope must carry
 * @returns {object} the same envelope (frozen copy)
 */
function validate(env, expect = {}) {
  if (!env || typeof env !== "object" || Array.isArray(env)) throw new EnvelopeError("BadEnvelope", "not an object");
  const keys = Object.keys(env);
  for (const k of keys) if (!TOP_KEYS.includes(k)) throw new EnvelopeError("BadEnvelope", `unknown field ${k}`);
  for (const k of TOP_KEYS) if (!(k in env)) throw new EnvelopeError("BadEnvelope", `missing field ${k}`);
  if (env.v !== 1) throw new EnvelopeError("BadEnvelope", `version ${env.v}`);
  if (env.kind !== KIND) throw new EnvelopeError("BadEnvelope", `kind ${env.kind}`);
  if (!CHAIN_IDS.includes(env.chainId)) throw new EnvelopeError("BadEnvelope", `chainId ${env.chainId}`);
  if (typeof env.account !== "string" || !/^0x[0-9a-f]{40}$/.test(env.account)) throw new EnvelopeError("BadEnvelope", "account must be lowercase 0x address");
  if (typeof env.pkHash !== "string" || !/^0x[0-9a-f]{64}$/.test(env.pkHash)) throw new EnvelopeError("BadEnvelope", "pkHash");
  checkKdf(env.kdf);
  const c = env.cipher;
  if (!c || typeof c !== "object" || Object.keys(c).sort().join(",") !== "alg,iv") throw new EnvelopeError("BadEnvelope", "cipher fields");
  if (c.alg !== "AES-256-GCM") throw new EnvelopeError("WeakParams", `cipher ${c.alg}`);
  if (unb64Field(c.iv, "cipher.iv").length !== IV_LEN) throw new EnvelopeError("BadEnvelope", "iv must be 12 bytes");
  if (unb64Field(env.ct, "ct").length !== pqkey.SEED_LEN + TAG_LEN) throw new EnvelopeError("BadEnvelope", "ct must be 48 bytes");
  if (typeof env.created !== "string" || Number.isNaN(Date.parse(env.created))) throw new EnvelopeError("BadEnvelope", "created");
  if (expect.chainId !== undefined && env.chainId !== expect.chainId) throw new EnvelopeError("WrongAccount", `envelope is for chain ${env.chainId}`);
  if (expect.account !== undefined && env.account !== expect.account.toLowerCase()) throw new EnvelopeError("WrongAccount", "envelope is for another account");
  return Object.freeze({ ...env, kdf: Object.freeze({ ...env.kdf }), cipher: Object.freeze({ ...env.cipher }) });
}

/** Argon2id -> non-extractable AES-GCM CryptoKey. The raw KDF output and the passphrase bytes are wiped after import. */
async function deriveKey(passphrase, salt, kdf) {
  const pw = passBytes(passphrase);
  let raw;
  try {
    raw = await argon2id({ password: pw, salt, parallelism: kdf.p, iterations: kdf.t, memorySize: kdf.m, hashLength: KDF.outLen, outputType: "binary" });
    return await subtle().importKey("raw", raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally {
    zeroize(pw, raw);
  }
}

/**
 * Seal a seed under a passphrase.
 * @param {{seed: Uint8Array, passphrase: string, chainId: number, account: string, kdf?: {m?: number, t?: number, p?: number}, created?: string}} a
 *   `kdf` may only raise the A3.2 parameters.
 * @returns {Promise<object>} the envelope (JSON-serialisable)
 */
async function seal(a) {
  if (!(a.seed instanceof Uint8Array) || a.seed.length !== pqkey.SEED_LEN) throw new EnvelopeError("BadSeed", "seed must be 32 bytes");
  if (!CHAIN_IDS.includes(a.chainId)) throw new EnvelopeError("BadEnvelope", `chainId ${a.chainId}`);
  if (typeof a.account !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a.account)) throw new EnvelopeError("BadEnvelope", "account");
  const kdfIn = { m: KDF.m, t: KDF.t, p: KDF.p, ...(a.kdf ?? {}) };
  const salt = randomBytes(KDF.saltLen);
  const kdf = { alg: "argon2id", m: kdfIn.m, t: kdfIn.t, p: kdfIn.p, salt: b64(salt) };
  checkKdf(kdf); // sealing below the minimum is refused too
  const account = a.account.toLowerCase();
  const pkHashHex = pqkey.pkHash(pqkey.publicKeyOf(a.seed));
  const iv = randomBytes(IV_LEN);
  const key = await deriveKey(a.passphrase, salt, kdf);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: aadOf(a.chainId, account, pkHashHex), tagLength: 128 }, key, a.seed));
  return validate({
    v: 1, kind: KIND, chainId: a.chainId, account, pkHash: pkHashHex,
    kdf, cipher: { alg: "AES-256-GCM", iv: b64(iv) }, ct: b64(ct), created: a.created ?? new Date().toISOString(),
  });
}

/**
 * Open an envelope: validate (weak parameters refused), derive, decrypt with the AAD rebuilt from the envelope's own
 * fields, then check that the seed really yields the key named by pkHash. A wrong passphrase, a changed account,
 * chain or key hash, or a changed byte anywhere gives `WrongPassphraseOrTampered` (GCM cannot tell these apart).
 * @param {object} env @param {string} passphrase @param {{chainId?: number, account?: string}} [expect]
 * @returns {Promise<Uint8Array>} the 32-byte seed. The caller owns it and must wipe it (bytes.zeroize) when done.
 */
async function open(env, passphrase, expect = {}) {
  const e = validate(env, expect);
  const salt = unb64(e.kdf.salt);
  const key = await deriveKey(passphrase, salt, e.kdf);
  let seed;
  try {
    seed = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: unb64(e.cipher.iv), additionalData: aadOf(e.chainId, e.account, e.pkHash), tagLength: 128 }, key, unb64(e.ct)));
  } catch {
    throw new EnvelopeError("WrongPassphraseOrTampered", "the passphrase is wrong or the envelope was changed");
  }
  const pk = pqkey.publicKeyOf(seed);
  if (!equal(unhex(pqkey.pkHash(pk)), unhex(e.pkHash))) {
    zeroize(seed);
    throw new EnvelopeError("WrongPassphraseOrTampered", "decrypted seed does not match pkHash");
  }
  return seed;
}

/** Backup file text (`keel-approver-<addr4>.keelkey`): the envelope as pretty JSON. */
function exportBackup(env) {
  const e = validate(env);
  return { filename: `keel-approver-${e.account.slice(2, 6)}.keelkey`, text: JSON.stringify(e, null, 2) + "\n" };
}

/** Parse and validate a backup file (refuses weak parameters before any passphrase is asked for). */
function importBackup(text, expect = {}) {
  let obj;
  try { obj = JSON.parse(text); } catch { throw new EnvelopeError("BadEnvelope", "not JSON"); }
  return validate(obj, expect);
}

/**
 * Measure one Argon2id derivation at the A3.2 parameters (ms). Used by envelope.argon2_time_reported.
 * @returns {Promise<number>}
 */
async function measureKdfMs() {
  const t0 = (globalThis.performance ?? Date).now();
  const out = await argon2id({ password: utf8("measure only"), salt: randomBytes(KDF.saltLen), parallelism: KDF.p, iterations: KDF.t, memorySize: KDF.m, hashLength: KDF.outLen, outputType: "binary" });
  zeroize(out);
  return (globalThis.performance ?? Date).now() - t0;
}

module.exports = { KIND, KDF, AAD_PREFIX, EnvelopeError, aadOf, checkPassphrase, generatePassphrase, validate, seal, open, exportBackup, importBackup, measureKdfMs };
