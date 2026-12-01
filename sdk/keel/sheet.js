"use strict";
// Recovery sheet (ARCHITECTURE 3.1, D27): 24 BIP-39 English words (256-bit entropy, @scure/bip39). Derivations,
// domain-separated HKDF-SHA-256 over the BIP-39 seed (empty BIP-39 passphrase):
//   chainSeed = HKDF(seed, "KEEL/SHEET/CHAIN/v1"),  x_8 = chainSeed,
//   x_{i-1}   = keccak256("KEEL/SHEET/v1" || account(20 bytes) || x_i),  tip = x_0 (committed on chain),
//   sheetMove number k (k = 1..8) reveals x_k, which hashes to the tip in force at that time;
//   safe account secp256k1 key = HKDF(seed, "KEEL/SAFE/SECP/v1"), safe account ML-DSA-87 seed = HKDF(seed, "KEEL/SAFE/MLDSA/v1").
// HKDF reading taken (A3.1 writes only "HKDF(seed, label)"): IKM = the 64-byte BIP-39 seed, salt = empty (RFC 5869:
// HashLen zero bytes), info = the ASCII label, L = 32.
// Anyone who holds the words holds the safe account: the sheet is as powerful as a seed phrase (THREAT_MODEL, D27).
const { generateMnemonic, mnemonicToSeedSync, validateMnemonic } = require("@scure/bip39");
const { wordlist } = require("@scure/bip39/wordlists/english.js");
const { hkdf } = require("@noble/hashes/hkdf.js");
const { sha256 } = require("@noble/hashes/sha2.js");
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { SigningKey, computeAddress } = require("ethers");
const { hex, unhex, cat, utf8, zeroize } = require("./bytes");
const pqkey = require("./pqkey");

const USES = 8;
const LABELS = Object.freeze({ chain: "KEEL/SHEET/CHAIN/v1", link: "KEEL/SHEET/v1", secp: "KEEL/SAFE/SECP/v1", mldsa: "KEEL/SAFE/MLDSA/v1" });
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** 24 fresh words. */
const generateWords = () => generateMnemonic(wordlist, 256);

function seedOf(words) {
  const w = typeof words === "string" ? words.trim().split(/\s+/).join(" ") : words;
  if (!validateMnemonic(w, wordlist) || w.split(" ").length !== 24) throw new RangeError("not a valid 24-word BIP-39 English sheet");
  return mnemonicToSeedSync(w, "");
}

const derive = (seed, label) => hkdf(sha256, seed, undefined, utf8(label), 32);

/** keccak256("KEEL/SHEET/v1" || account || x): one link of the chain (the contract's W check). */
function link(account, x) {
  const a = unhex(account);
  if (a.length !== 20 || x.length !== 32) throw new RangeError("link: account 20 bytes, preimage 32 bytes");
  return keccak_256(cat(utf8(LABELS.link), a, x));
}

/**
 * Everything the sheet derives for `account` (the Keel account whose tip is committed).
 * @param {string|string[]} words 24 words
 * @param {string} account 0x address of the account opening with this tip
 * @returns {{tip: string, preimages: string[], safe: {address: string, privateKey: string, mldsaSeed: Uint8Array, pqPublicKey: Uint8Array, pkHash: string}}}
 *   preimages[k-1] = x_k is revealed by the k-th sheetMove; tip = x_0.
 *   The returned privateKey (hex string) and mldsaSeed are secrets: strings cannot be wiped in JS; wipe mldsaSeed after use.
 */
function deriveSheet(words, account) {
  const seed = seedOf(words);
  try {
    const xs = new Array(USES + 1);
    xs[USES] = derive(seed, LABELS.chain);
    for (let i = USES; i > 0; i--) xs[i - 1] = link(account, xs[i]);
    const secp = derive(seed, LABELS.secp);
    const k = BigInt(hex(secp));
    if (k === 0n || k >= SECP_N) throw new Error("derived secp256k1 key out of range (probability ~2^-128)");
    const privateKey = hex(secp);
    zeroize(secp);
    const mldsaSeed = derive(seed, LABELS.mldsa);
    const pqPublicKey = pqkey.publicKeyOf(mldsaSeed);
    return {
      tip: hex(xs[0]),
      preimages: xs.slice(1).map(hex),
      safe: { address: computeAddress(new SigningKey(privateKey).publicKey), privateKey, mldsaSeed, pqPublicKey, pkHash: pqkey.pkHash(pqPublicKey) },
    };
  } finally {
    zeroize(seed);
  }
}

/** Pick `n` distinct word positions (1-based) for the "confirm 3 words" step. */
function confirmPositions(n = 3) {
  const { randomBytes } = require("./bytes");
  const out = new Set();
  while (out.size < n) { const r = randomBytes(1)[0]; if (r < 240) out.add((r % 24) + 1); }
  return [...out].sort((a, b) => a - b);
}

module.exports = { USES, LABELS, generateWords, deriveSheet, link, confirmPositions };
