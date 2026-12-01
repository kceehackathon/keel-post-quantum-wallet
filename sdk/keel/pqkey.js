"use strict";
// ML-DSA-87 strong key (the "Approver key", ARCHITECTURE 2.3, 3.1, D42). Only the 32-byte seed is ever stored; the
// secret key is re-derived from it for each signature and wiped afterwards. Signing is always deterministic
// (`extraEntropy: false`): the Cosmos lane requires it and pqcVerify accepts it. Pure ML-DSA, empty context.
// Browser-safe: @noble/post-quantum and @noble/hashes only.
const { ml_dsa87 } = require("@noble/post-quantum/ml-dsa.js");
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { hex, randomBytes, zeroize } = require("./bytes");

const SEED_LEN = 32;
const PK_LEN = 2592;
const SK_LEN = 4896;
const SIG_LEN = 4627;
const ALG_ML_DSA_87 = 1;

function checkSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== SEED_LEN) throw new RangeError("ML-DSA-87 seed must be 32 bytes");
}

/** A fresh seed from crypto.getRandomValues. */
const randomSeed = () => randomBytes(SEED_LEN);

/** Key pair from a seed (FIPS 204 ML-DSA.KeyGen_internal with xi = seed). Caller owns secretKey and should wipe it. */
function keygen(seed) {
  checkSeed(seed);
  return ml_dsa87.keygen(seed);
}

/** The public key of a seed (the secret key is wiped before returning). */
function publicKeyOf(seed) {
  const kp = keygen(seed);
  zeroize(kp.secretKey);
  return kp.publicKey;
}

/** keccak256(pk) as 0x hex: the hash KeelAccounts pins and the envelope AAD names. */
const pkHash = (pk) => hex(keccak_256(pk));

/** Deterministic signature with a secret key. */
function signWithSecret(message, secretKey) {
  if (!(message instanceof Uint8Array)) throw new TypeError("message must be a Uint8Array");
  return ml_dsa87.sign(message, secretKey, { extraEntropy: false });
}

/**
 * Sign `message` with the key of `seed`: derive, sign deterministically, verify the signature, wipe the secret key.
 * @returns {{sig: Uint8Array, publicKey: Uint8Array}}
 */
function signWithSeed(seed, message) {
  const kp = keygen(seed);
  try {
    const sig = signWithSecret(message, kp.secretKey);
    if (!verify(sig, message, kp.publicKey)) throw new Error("ML-DSA-87 self-check failed: signature does not verify");
    return { sig, publicKey: kp.publicKey };
  } finally {
    zeroize(kp.secretKey);
  }
}

/** Verify (never throws). */
function verify(sig, message, publicKey) {
  try { return ml_dsa87.verify(sig, message, publicKey); } catch { return false; }
}

module.exports = { SEED_LEN, PK_LEN, SK_LEN, SIG_LEN, ALG_ML_DSA_87, randomSeed, keygen, publicKeyOf, pkHash, signWithSecret, signWithSeed, verify };
