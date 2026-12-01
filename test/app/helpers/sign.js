"use strict";
// signAction: the test kit's way to produce calldata that Keel's strong-key paths accept.
// Signatures are real ML-DSA-87 (noble). A triple is registered with the mock only after it verifies off chain.
const hre = require("hardhat");
const { getBytes } = require("ethers");
const sdk = require("../../../sdk");
const { currentMocks } = require("./precompiles");
const { blockNumber } = require("./time");

/** address (lower case) -> {publicKey, secretKey}: strong keys known to the kit (filled by freshAccount / useKey). */
const keyRegistry = new Map();
/** `${contract}:${account}` -> next nonce handed out by the kit. */
const nonceCounters = new Map();

/** Remember the strong key of `address` so signAction can find it. */
const useKey = (address, kp) => { keyRegistry.set(address.toLowerCase(), kp); };
/** The strong key the kit holds for `address` (undefined if none). */
const keyOf = (address) => keyRegistry.get(address.toLowerCase());

/** Index of the PQAuth tuple (a tuple with a `bytes sig` component) among a function's inputs; -1 if none. */
function authIndex(fragment) {
  return fragment.inputs.findIndex((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig" && c.type === "bytes"));
}

function nextNonce(contractAddr, account) {
  const k = `${contractAddr}:${account}`.toLowerCase();
  const n = (nonceCounters.get(k) ?? 0) + 1;
  nonceCounters.set(k, n);
  return n;
}

/**
 * Build calldata for `fnName` carrying a real strong-key signature.
 *
 * 1. encode the call with an EMPTY signature in the PQAuth argument;
 * 2. `eth_call` `contract.render(account, calldata)` to get the exact bytes the contract will verify;
 * 3. sign them with deterministic ML-DSA-87;
 * 4. verify off chain and only then register the triple with the precompile mock (a bad signature throws and nothing is registered);
 * 5. re-encode the call with the signature.
 *
 * @param {import("ethers").Signer|{address: string}|string} signer the account (a Signer, an object with `address`, or an address).
 * @param {import("ethers").Contract} contract contract exposing `render(address account, bytes call)` and `fnName`.
 * @param {string} fnName function to call.
 * @param {Array} args arguments. The PQAuth slot may be `undefined`/`null` (nonce and deadline are filled in), or an
 *   object `{nonce?, deadlineBlock?}`; any `sig` in it is replaced.
 * @param {object} [opts]
 * @param {{publicKey: Uint8Array, secretKey: Uint8Array}} [opts.key] strong key (default: the one the kit holds for `account`).
 * @param {string} [opts.account] account named in render (default the signer's address; use it for QR calls).
 * @param {number} [opts.deadlineAhead] blocks ahead for a default deadline (default 100).
 * @param {(sig: Uint8Array) => Uint8Array} [opts.mutateSig] TEST HOOK applied before registration, to prove a tampered signature is never registered.
 * @returns {Promise<string>} 0x calldata with the signature.
 */
async function signAction(signer, contract, fnName, args, opts = {}) {
  const account = opts.account ?? (typeof signer === "string" ? signer : signer.address ?? (await signer.getAddress()));
  const kp = opts.key ?? keyOf(account);
  if (!kp) throw new Error(`signAction: no strong key for ${account}; pass {key} or create the account with freshAccount`);

  const frag = contract.interface.getFunction(fnName);
  const idx = authIndex(frag);
  if (idx < 0) throw new Error(`signAction: ${fnName} has no PQAuth argument`);

  const callArgs = [...args];
  const given = callArgs[idx] ?? {};
  const auth = {
    nonce: given.nonce ?? nextNonce(await contract.getAddress(), account),
    deadlineBlock: given.deadlineBlock ?? (await blockNumber()) + (opts.deadlineAhead ?? 100),
    sig: "0x",
  };
  callArgs[idx] = auth;
  const emptySigCall = contract.interface.encodeFunctionData(frag, callArgs);

  const text = getBytes(await contract.render(account, emptySigCall));
  let sig = sdk.sign(text, kp.secretKey, { deterministic: true });
  if (opts.mutateSig) sig = opts.mutateSig(sig);
  const { verifyMock } = await currentMocks();
  await sdk.mock.registerVerified(verifyMock, kp.publicKey, sig, text); // throws, registering nothing, if sig does not verify off chain

  callArgs[idx] = { ...auth, sig: sdk.hex(sig) };
  return contract.interface.encodeFunctionData(frag, callArgs);
}

module.exports = { signAction, useKey, keyOf, authIndex };
