"use strict";
// ABIs exported from the Hardhat artifacts by `node scripts/export-abi.js --out sdk/keel/abi` (ARCHITECTURE 2.3).
// Static requires only, so bundlers include exactly these files. Contracts that are not built yet are addressed
// through their frozen interface (KeelAccounts -> IKeelAccounts, ...), which every implementation inherits.
// The two precompiles are described by hand (they have no artifact).
const pick = (j) => Object.freeze(j.abi);

const ABI = Object.freeze({
  IKeelAccounts: pick(require("./abi/IKeelAccounts.json")),
  IKeelRender: pick(require("./abi/IKeelRender.json")),
  IKeelLedger: pick(require("./abi/IKeelLedger.json")),
  IKeelPolicy: pick(require("./abi/IKeelPolicy.json")),
  IKeelLens: pick(require("./abi/IKeelLens.json")),
  IGuardians: pick(require("./abi/IGuardians.json")),
  IClaimDesk: pick(require("./abi/IClaimDesk.json")),
  IDepositBoxFactory: pick(require("./abi/IDepositBoxFactory.json")),
  IKeelParams: pick(require("./abi/IKeelParams.json")),
  PQC_KEY_STATUS: Object.freeze(["function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes publicKey, bool possessionProven)"]),
  PQC_VERIFY: Object.freeze(["function pqcVerify(bytes publicKey, bytes signature, bytes message) view returns (bool)"]),
});

/** ABI to use for a deployed contract name (the implementation's interface until the implementation exists). */
const FOR = Object.freeze({ KeelAccounts: ABI.IKeelAccounts, KeelRender: ABI.IKeelRender, KeelLedger: ABI.IKeelLedger, KeelPolicy: ABI.IKeelPolicy,
  KeelLens: ABI.IKeelLens, Guardians: ABI.IGuardians, ClaimDesk: ABI.IClaimDesk, DepositBoxFactory: ABI.IDepositBoxFactory, KeelParams: ABI.IKeelParams });

const PQC_KEY_STATUS_ADDRESS = "0x0000000000000000000000000000000000000a02";
const PQC_VERIFY_ADDRESS = "0x0000000000000000000000000000000000000a01";

module.exports = { ABI, FOR, PQC_KEY_STATUS_ADDRESS, PQC_VERIFY_ADDRESS };
