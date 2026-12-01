"use strict";
// Off-chain mirror of contracts/base/PqMessage.sol (library PqMessage, domain tag "QDAY/MSG/v1").
// A test proves byte-for-byte agreement with the Solidity encoder.
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { cat, be, unhex, utf8 } = require("./bytes");

const DOMAIN_TAG = "QDAY/MSG/v1";
const MESSAGE_LENGTH = 187;

const addr20 = (a) => {
  const b = unhex(a);
  if (b.length !== 20) throw new RangeError("address must be 20 bytes");
  return b;
};
const word32 = (h) => {
  const b = unhex(h);
  if (b.length !== 32) throw new RangeError("expected a 32-byte value");
  return b;
};

/**
 * Encode the signed message.
 * Layout (187 bytes): tag(11) | chainId(32) | verifyingContract(20) | account(20) | actionType(32) | payloadHash(32) | nonce(32) | deadlineBlock(8)
 * @param {{chainId: bigint|number, verifyingContract: string, account: string, actionType: string, payloadHash: string, nonce: bigint|number, deadlineBlock: bigint|number}} f
 *   addresses as 0x hex (case-insensitive); actionType and payloadHash as 0x 32-byte hex.
 * @returns {Uint8Array}
 */
function encodeMessage(f) {
  return cat(
    utf8(DOMAIN_TAG), be(f.chainId, 32), addr20(f.verifyingContract), addr20(f.account),
    word32(f.actionType), word32(f.payloadHash), be(f.nonce, 32), be(f.deadlineBlock, 8),
  );
}

/** keccak256 of an ASCII action name, as a 0x 32-byte hex string (a convention for actionType). @param {string} name @returns {string} */
const actionType = (name) => "0x" + Buffer.from(keccak_256(utf8(name))).toString("hex");

module.exports = { encodeMessage, actionType, DOMAIN_TAG, MESSAGE_LENGTH };
