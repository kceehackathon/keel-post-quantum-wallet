"use strict";
// The known-answer vector KeelAccounts' constructor checks (D40). It is a REAL ML-DSA-87 signature: on Diana the
// constructor sends it to the real pqcVerify precompile (0x...0a01), which must accept it and must refuse the same
// vector with the lowest bit of the first message byte flipped. On local Hardhat the base mock is installed and the
// triple is registered with it (only after it verifies off chain), exactly as test/app/helpers/precompiles.js does.
const { keccak_256 } = require("@noble/hashes/sha3.js");
const sdk = require("../../../sdk");

const KAT_SEED_LABEL = "keel-deploy/kat/v1";
const KAT_MESSAGE = "KEEL KNOWN ANSWER TEST v1";

/** @returns {{katPk: string, katSig: string, katMsg: string, katMsgFlipped: string}} 0x hex, verified off chain */
function katVector() {
  const kp = sdk.keygen(keccak_256(sdk.utf8(KAT_SEED_LABEL)));
  const msg = sdk.utf8(KAT_MESSAGE);
  const sig = sdk.sign(msg, kp.secretKey, { deterministic: true });
  if (!sdk.verify(sig, msg, kp.publicKey)) throw new Error("kat: vector does not verify off chain");
  const bad = msg.slice();
  bad[0] ^= 1;
  if (sdk.verify(sig, bad, kp.publicKey)) throw new Error("kat: tampered vector verifies off chain");
  return { katPk: sdk.hex(kp.publicKey), katSig: sdk.hex(sig), katMsg: sdk.hex(msg), katMsgFlipped: sdk.hex(bad), _kp: kp, _sig: sig, _msg: msg };
}

/** Local only: install the base precompile mock at 0xa01/0xa02 and register the KAT triple (verified off chain first). */
async function installLocalKat(hre, kat, helper) {
  const mocks = await sdk.mock.installMocks(hre);
  // `helper`: another signer sends the registration txs, so a RESUMED run does not move the deployer's nonce
  if (helper) { mocks.verifyMock = mocks.verifyMock.connect(helper); mocks.statusMock = mocks.statusMock.connect(helper); }
  await sdk.mock.registerVerified(mocks.verifyMock, kat._kp.publicKey, kat._sig, kat._msg);
  return mocks;
}

module.exports = { katVector, installLocalKat, KAT_SEED_LABEL, KAT_MESSAGE };
