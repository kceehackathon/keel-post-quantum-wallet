"use strict";
// ML-DSA-87 (FIPS 204) key generation, signing and verification with @noble/post-quantum.
// Pure ML-DSA with the EMPTY context is what pqcVerify on Diana accepts (measured); contexts and pre-hash variants do not verify there.
const { ml_dsa87 } = require("@noble/post-quantum/ml-dsa.js");
const { randomBytes } = require("node:crypto");

const PK_LEN = 2592;
const SIG_LEN = 4627;
const SEED_LEN = 32;

/**
 * Generate an ML-DSA-87 key pair.
 * @param {Uint8Array} [seed] 32-byte seed for a reproducible key (tests only). Omit for a random key from the OS CSPRNG.
 * @returns {{publicKey: Uint8Array, secretKey: Uint8Array}}
 */
function keygen(seed) {
  if (seed !== undefined && seed.length !== SEED_LEN) throw new RangeError("seed must be 32 bytes");
  return ml_dsa87.keygen(seed ?? randomBytes(SEED_LEN));
}

/**
 * Sign a message (pure ML-DSA-87, empty context).
 * @param {Uint8Array} message bytes to sign (e.g. from encodeMessage).
 * @param {Uint8Array} secretKey signer's secret key.
 * @param {{deterministic?: boolean}} [opts] deterministic: true signs without fresh randomness (same input, same signature).
 *   Default is hedged (fresh 32 random bytes per signature, the FIPS 204 default; noble's sign() without options is also hedged).
 *   Signatures are NOT unique either way: never use a signature as an id or nullifier.
 * @returns {Uint8Array} 4,627-byte signature.
 */
function sign(message, secretKey, { deterministic = false } = {}) {
  return ml_dsa87.sign(message, secretKey, deterministic ? { extraEntropy: false } : { extraEntropy: randomBytes(32) });
}

/**
 * Verify off chain (the same check the real precompile performs; pure ML-DSA-87, empty context).
 * @param {Uint8Array} signature @param {Uint8Array} message @param {Uint8Array} publicKey
 * @returns {boolean}
 */
function verify(signature, message, publicKey) {
  try { return ml_dsa87.verify(signature, message, publicKey); } catch { return false; }
}

module.exports = { keygen, sign, verify, PK_LEN, SIG_LEN, SEED_LEN };
