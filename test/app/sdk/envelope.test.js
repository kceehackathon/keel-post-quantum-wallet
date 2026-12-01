"use strict";
// P15 S1: strong-key envelope (A3.2), ML-DSA-87 key handling, recovery sheet derivation (A3.1).
const { expect } = require("chai");
const { ethers } = require("../../helpers");
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { ml_dsa87 } = require("@noble/post-quantum/ml-dsa.js");
const baseSdk = require("../../../sdk");
const env = require("../../../sdk/keel/envelope");
const pqkey = require("../../../sdk/keel/pqkey");
const sheet = require("../../../sdk/keel/sheet");
const { b64, unb64, utf8, hex } = require("../../../sdk/keel/bytes");

const ACCOUNT = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const OTHER = "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb";
const PASS = "harbor velvet cactus orbit lantern";
const seedOf = (label) => keccak_256(utf8("qday-app-test/p15/envelope/" + label));

const rejects = async (p, code) => {
  try { await p; } catch (e) { expect(e.code, e.message).to.equal(code); return e; }
  throw new Error(`expected rejection ${code}`);
};

describe("P15 envelope, pqkey, sheet", function () {
  let sealed; // one A3.2 envelope reused by the tests (each seal costs one Argon2id run)
  const seed = seedOf("main");

  before(async () => { sealed = await env.seal({ seed, passphrase: PASS, chainId: 9800, account: ACCOUNT }); });

  it("envelope.roundtrip", async () => {
    // format exactly as A3.2
    expect(Object.keys(sealed)).to.deep.equal(["v", "kind", "chainId", "account", "pkHash", "kdf", "cipher", "ct", "created"]);
    expect(sealed).to.include({ v: 1, kind: "keel-approver-key", chainId: 9800, account: ACCOUNT.toLowerCase() });
    expect(sealed.kdf).to.include({ alg: "argon2id", m: 65536, t: 3, p: 1 });
    expect(unb64(sealed.kdf.salt)).to.have.length(16);
    expect(sealed.cipher.alg).to.equal("AES-256-GCM");
    expect(unb64(sealed.cipher.iv)).to.have.length(12);
    expect(unb64(sealed.ct)).to.have.length(48); // 32-byte seed + 16-byte tag
    expect(sealed.pkHash).to.equal(ethers.keccak256(pqkey.publicKeyOf(seed)));
    expect(Date.parse(sealed.created)).to.be.a("number");
    // through the backup file and back
    const file = env.exportBackup(sealed);
    expect(file.filename).to.equal(`keel-approver-${ACCOUNT.toLowerCase().slice(2, 6)}.keelkey`);
    const imported = env.importBackup(file.text, { chainId: 9800, account: ACCOUNT });
    const out = await env.open(imported, PASS, { account: ACCOUNT });
    expect(hex(out)).to.equal(hex(seed));
    // the NFKC rule: the same passphrase in a different Unicode form opens it too
    const e2 = await env.seal({ seed, passphrase: "café au lait tonight", chainId: 31337, account: OTHER });
    expect(hex(await env.open(e2, "café au lait tonight"))).to.equal(hex(seed));
    // fresh salt and IV each time
    expect(e2.kdf.salt).to.not.equal(sealed.kdf.salt);
    expect(e2.cipher.iv).to.not.equal(sealed.cipher.iv);
    // passphrase rules (A3.2)
    expect(env.checkPassphrase("too short ok").ok).to.equal(false);
    expect(env.checkPassphrase("onlytwowords averylongsecond").ok).to.equal(false);
    expect(env.checkPassphrase(PASS).ok).to.equal(true);
    const g = env.generatePassphrase();
    expect(g.split(" ")).to.have.length(7);
    expect(env.checkPassphrase(g).ok).to.equal(true);
    expect(() => env.generatePassphrase({ wordlist: ["a", "b"], words: 6 })).to.throw(/below 77/);
  });

  it("envelope.wrong_passphrase_fails (ADV)", async () => {
    await rejects(env.open(sealed, PASS + " "), "WrongPassphraseOrTampered");
    await rejects(env.open(sealed, "harbor velvet cactus orbit lanterns"), "WrongPassphraseOrTampered");
    // a flipped ciphertext bit, a flipped IV bit, a flipped salt bit: all refused, nothing returned
    const flip = (s) => { const b = unb64(s); b[0] ^= 1; return b64(b); };
    await rejects(env.open({ ...sealed, ct: flip(sealed.ct) }, PASS), "WrongPassphraseOrTampered");
    await rejects(env.open({ ...sealed, cipher: { ...sealed.cipher, iv: flip(sealed.cipher.iv) } }, PASS), "WrongPassphraseOrTampered");
    await rejects(env.open({ ...sealed, kdf: { ...sealed.kdf, salt: flip(sealed.kdf.salt) } }, PASS), "WrongPassphraseOrTampered");
    await rejects(env.open(sealed, ""), "BadPassphrase");
  });

  it("envelope.aad_binds_account_and_key (ADV)", async () => {
    // the AAD string is exactly A3.2's
    expect(new TextDecoder().decode(env.aadOf(9800, ACCOUNT, sealed.pkHash))).to.equal(`KEEL APPROVER KEY v1|9800|${ACCOUNT.toLowerCase()}|${sealed.pkHash}`);
    // moved to another account, another chain or paired with another key hash: GCM refuses with the right passphrase
    await rejects(env.open({ ...sealed, account: OTHER.toLowerCase() }, PASS), "WrongPassphraseOrTampered");
    await rejects(env.open({ ...sealed, chainId: 31337 }, PASS), "WrongPassphraseOrTampered");
    const otherHash = ethers.keccak256(pqkey.publicKeyOf(seedOf("other")));
    await rejects(env.open({ ...sealed, pkHash: otherHash }, PASS), "WrongPassphraseOrTampered");
    // splice: ciphertext of account A's envelope into account B's envelope (same passphrase): refused
    const b = await env.seal({ seed: seedOf("other"), passphrase: PASS, chainId: 9800, account: OTHER });
    await rejects(env.open({ ...b, kdf: sealed.kdf, cipher: sealed.cipher, ct: sealed.ct }, PASS), "WrongPassphraseOrTampered");
    // the Approver also checks which account it expects before deriving anything
    await rejects(env.open(sealed, PASS, { account: OTHER }), "WrongAccount");
    expect(() => env.importBackup(env.exportBackup(sealed).text, { account: OTHER })).to.throw(/WrongAccount/);
  });

  it("envelope.weak_params_refused_on_import (ADV, m < 64 MiB or t < 3)", async () => {
    const text = (patch) => JSON.stringify({ ...sealed, ...patch });
    const kdf = (k) => ({ kdf: { ...sealed.kdf, ...k } });
    for (const [patch, why] of [
      [kdf({ m: 65535 }), /memory/], [kdf({ m: 1024 }), /memory/], [kdf({ t: 2 }), /iterations/], [kdf({ t: 1 }), /iterations/],
      [kdf({ p: 0 }), /parallelism/], [kdf({ alg: "argon2i" }), /argon2id/], [kdf({ alg: "pbkdf2" }), /argon2id/],
      [kdf({ salt: b64(new Uint8Array(8)) }), /salt/], [{ cipher: { alg: "AES-128-GCM", iv: sealed.cipher.iv } }, /cipher/],
    ]) {
      let err;
      try { env.importBackup(text(patch)); } catch (e) { err = e; }
      expect(err, JSON.stringify(patch)).to.be.instanceOf(env.EnvelopeError);
      expect(err.code, JSON.stringify(patch)).to.equal("WeakParams");
      expect(err.message).to.match(why);
      // open() refuses the same, BEFORE running any KDF (so a weak file never yields a key)
      await rejects(env.open(JSON.parse(text(patch)), PASS), "WeakParams");
    }
    // absurd values that would hang the Approver, unknown fields, malformed values
    expect(() => env.importBackup(text(kdf({ m: 1 << 30 })))).to.throw(/BadEnvelope/);
    expect(() => env.importBackup(text({ extra: 1 }))).to.throw(/unknown field extra/);
    expect(() => env.importBackup(text({ account: ACCOUNT }))).to.throw(/lowercase/);
    expect(() => env.importBackup(text({ chainId: 9801 }))).to.throw(/chainId/);
    expect(() => env.importBackup("{not json")).to.throw(/not JSON/);
    // sealing below the minimum is refused too; raising is allowed and recorded
    await rejects(env.seal({ seed, passphrase: PASS, chainId: 9800, account: ACCOUNT, kdf: { t: 2 } }), "WeakParams");
    const strong = await env.seal({ seed, passphrase: PASS, chainId: 9800, account: ACCOUNT, kdf: { t: 4 } });
    expect(strong.kdf.t).to.equal(4);
    expect(hex(await env.open(strong, PASS))).to.equal(hex(seed));
  });

  it("envelope.argon2_time_reported", async () => {
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await env.measureKdfMs());
    runs.sort((a, b) => a - b);
    const median = runs[1];
    console.log(`      Argon2id (hash-wasm, m = 64 MiB, t = 3, p = 1) on this machine: median ${median.toFixed(0)} ms (runs ${runs.map((r) => r.toFixed(0)).join(", ")} ms)`);
    expect(env.KDF).to.include({ m: 65536, t: 3, p: 1, saltLen: 16, outLen: 32 });
    expect(median).to.be.below(4000); // A3.2: the switch criterion is 4 s on the reference laptop
  });

  it("pqkey.deterministic_reproducible", () => {
    const s = seedOf("pq");
    const a = pqkey.keygen(s), b = pqkey.keygen(s.slice());
    expect(hex(a.publicKey)).to.equal(hex(b.publicKey));
    expect(a.publicKey).to.have.length(2592);
    expect(a.secretKey).to.have.length(4896);
    const msg = utf8("KEEL v1 FREEZE\nChain 31337 (Local test chain)");
    const s1 = pqkey.signWithSeed(s, msg).sig, s2 = pqkey.signWithSeed(s, msg).sig;
    expect(s1).to.have.length(4627);
    expect(hex(s1)).to.equal(hex(s2)); // deterministic: same input, same signature
    expect(pqkey.verify(s1, msg, a.publicKey)).to.equal(true);
    expect(pqkey.verify(s1, utf8("other"), a.publicKey)).to.equal(false);
    expect(hex(pqkey.signWithSeed(s, utf8("other")).sig)).to.not.equal(hex(s1));
    // equal to the base SDK's deterministic mode and to noble with extraEntropy: false (what Diana's Cosmos lane uses)
    expect(hex(baseSdk.sign(msg, a.secretKey, { deterministic: true }))).to.equal(hex(s1));
    expect(hex(ml_dsa87.sign(msg, a.secretKey, { extraEntropy: false }))).to.equal(hex(s1));
    expect(pqkey.pkHash(a.publicKey)).to.equal(ethers.keccak256(a.publicKey));
    // seed length is enforced; random seeds are 32 bytes and differ
    expect(() => pqkey.keygen(new Uint8Array(31))).to.throw(/32 bytes/);
    expect(hex(pqkey.randomSeed())).to.not.equal(hex(pqkey.randomSeed()));
  });

  it("sheet.derivation_vectors", async () => {
    // Vector 1: the all-zero-entropy sheet ("abandon" x 23 + "art"), for the fixed account below.
    const words = Array(23).fill("abandon").concat("art").join(" ");
    const d = sheet.deriveSheet(words, ACCOUNT);
    // independent re-derivation: BIP-39 seed by WebCrypto PBKDF2-HMAC-SHA512, HKDF by WebCrypto, links by
    // ethers.solidityPackedKeccak256 (= Solidity keccak256(abi.encodePacked("KEEL/SHEET/v1", account, x)))
    const subtle = globalThis.crypto.subtle;
    const pw = await subtle.importKey("raw", utf8(words), "PBKDF2", false, ["deriveBits"]);
    const bip39 = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt: utf8("mnemonic"), iterations: 2048 }, pw, 512));
    const ikm = await subtle.importKey("raw", bip39, "HKDF", false, ["deriveBits"]);
    const hk = async (label) => new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(label) }, ikm, 256));
    let x = ethers.hexlify(await hk("KEEL/SHEET/CHAIN/v1"));
    const chain = [x];
    for (let i = 0; i < 8; i++) { x = ethers.solidityPackedKeccak256(["string", "address", "bytes32"], ["KEEL/SHEET/v1", ACCOUNT, x]); chain.unshift(x); }
    expect(d.tip).to.equal(chain[0]);
    expect(d.preimages).to.deep.equal(chain.slice(1)); // preimages[k-1] = x_k, revealed by the k-th sheetMove
    for (let k = 1; k <= 8; k++) expect(hex(sheet.link(ACCOUNT, ethers.getBytes(d.preimages[k - 1])))).to.equal(chain[k - 1]);
    const secp = ethers.hexlify(await hk("KEEL/SAFE/SECP/v1"));
    expect(d.safe.privateKey).to.equal(secp);
    expect(d.safe.address).to.equal(new ethers.Wallet(secp).address);
    const mlSeed = await hk("KEEL/SAFE/MLDSA/v1");
    expect(hex(d.safe.mldsaSeed)).to.equal(hex(mlSeed));
    expect(d.safe.pkHash).to.equal(ethers.keccak256(ml_dsa87.keygen(mlSeed).publicKey));
    // frozen vectors (any change to the derivation must change these on purpose)
    const V1 = {
      tip: "0x6bd937d66d1d4ece229c8e19b669175c65ba4d004c1f59eaf4fec412ac05adf7",
      x8: "0x5b74681fd23fea46d1d9fe24494f1848b6619fa99f5db6b865033e03ed29aeb0",
      safe: "0xe53DAda739913067d75212C1514b8Bad902A7C7e",
      pkHash: "0xd8764adc2ea9436b01b436fe614ebaf226f0ed768292e28b205d911523564c54",
    };
    console.log(`      sheet vector 1: tip ${d.tip} x8 ${d.preimages[7]} safe ${d.safe.address} pkHash ${d.safe.pkHash}`);
    expect({ tip: d.tip, x8: d.preimages[7], safe: d.safe.address, pkHash: d.safe.pkHash }).to.deep.equal(V1);
    // the chain depends on the account: another account gets another tip from the same words
    expect(sheet.deriveSheet(words, OTHER).tip).to.not.equal(d.tip);
    expect(sheet.deriveSheet(words, OTHER).safe.address).to.equal(d.safe.address);
    // generated sheets: 24 valid words; invalid sheets refused
    const w = sheet.generateWords();
    expect(w.split(" ")).to.have.length(24);
    expect(() => sheet.deriveSheet(w.split(" ").slice(0, 12).join(" "), ACCOUNT)).to.throw(/24-word/);
    expect(() => sheet.deriveSheet(words.replace(/art$/, "abandon"), ACCOUNT)).to.throw(/valid/);
    const pos = sheet.confirmPositions(3);
    expect(pos).to.have.length(3);
    expect(new Set(pos).size).to.equal(3);
    expect(pos.every((p) => p >= 1 && p <= 24)).to.equal(true);
  });
});
