"use strict";
// A Keel account driven from a script: builds KeelAccounts calldata that carries a strong-key (ML-DSA-87) signature.
// Same recipe as test/app/helpers/sign.js, with no Hardhat in it: encode with an empty signature, eth_call
// KeelAccounts.render(account, calldata) for the exact bytes the contract verifies, sign them, re-encode.
// Locally the precompile is the base mock, which only knows registered triples: `registerSig(pk, sig, text)` registers
// one (after the caller verified it off chain). On Diana nothing is needed: the real pqcVerify checks the signature.
const { ethers } = require("ethers");
const { randomBytes } = require("node:crypto");
const sdk = require("../../../sdk");

/** Index of the PQAuth tuple (a tuple with a `bytes sig` component) among a function's inputs; -1 if none. */
function authIndex(fragment) {
  return fragment.inputs.findIndex((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig" && c.type === "bytes"));
}

/** KeelAccounts' ABI plus the functions it forwards to KeelAccountsExt, plus every module's errors (so reverts decode). */
function mergedAccountsAbi(artifact) {
  const own = artifact("KeelAccounts").abi;
  const key = (f) => `${f.type}:${f.name}:${(f.inputs || []).map((i) => i.type).join()}`;
  const seen = new Set(own.map(key));
  const out = [...own];
  const add = (f) => { if (!seen.has(key(f))) { seen.add(key(f)); out.push(f); } };
  const iface = artifact("IKeelAccounts");
  for (const f of iface?.abi ?? []) if (f.type === "function" || f.type === "error") add(f);
  for (const f of artifact("KeelAccountsExt")?.abi ?? []) if (f.type === "error" || f.type === "function") add(f);
  for (const n of ["KeelCredit", "KeelPools", "KeelLedger", "KeelPolicy", "KeelParams"]) for (const f of artifact(n)?.abi ?? []) if (f.type === "error") add(f);
  return out;
}

/**
 * @param {{provider: object, accounts: string, abi: any[], account: string, key: {publicKey: Uint8Array, secretKey: Uint8Array},
 *          registerSig?: (pk: Uint8Array, sig: Uint8Array, text: Uint8Array) => Promise<void>, deadlineAhead?: number}} o
 */
function makeActor(o) {
  const reader = new ethers.Contract(o.accounts, o.abi, o.provider);
  const iface = reader.interface;
  /** Calldata for `fn` with a real signature in its PQAuth argument (a fresh random nonce: any unused one will do). */
  async function signed(fn, args, opts = {}) {
    const frag = iface.getFunction(fn);
    const idx = authIndex(frag);
    if (idx < 0) throw new Error(`actor: ${fn} has no PQAuth argument`);
    const callArgs = [...args];
    const nonce = opts.nonce ?? BigInt("0x" + randomBytes(8).toString("hex"));
    const deadlineBlock = opts.deadlineBlock ?? BigInt(await o.provider.getBlockNumber()) + BigInt(opts.deadlineAhead ?? o.deadlineAhead ?? 100);
    callArgs[idx] = { nonce, deadlineBlock, sig: "0x" };
    const text = ethers.getBytes(await reader.render(o.account, iface.encodeFunctionData(frag, callArgs)));
    const sig = sdk.sign(text, o.key.secretKey, { deterministic: true });
    if (!sdk.verify(sig, text, o.key.publicKey)) throw new Error("actor: own signature does not verify off chain");
    if (o.registerSig) await o.registerSig(o.key.publicKey, sig, text);
    callArgs[idx] = { nonce, deadlineBlock, sig: sdk.hex(sig) };
    return iface.encodeFunctionData(frag, callArgs);
  }
  return { signed, iface, reader, account: o.account };
}

module.exports = { makeActor, mergedAccountsAbi, authIndex };
