"use strict";
// APPROVER DOCUMENT ONLY (approve.html): the strong-key logic, the envelope and the recovery sheet.
module.exports = {
  bytes: require("../../../../sdk/keel/bytes.js"),
  cleartext: require("../../../../sdk/keel/cleartext.js"),
  deployments: require("../../../../sdk/keel/deployments.js"),
  abi: require("../../../../sdk/keel/abi.js"),
  pqkey: require("../../../../sdk/keel/pqkey.js"),
  render: require("../../../../sdk/keel/render.js"),
  walletkey: require("../../../../sdk/keel/walletkey.js"),
  safe: require("../../../../sdk/keel/safe.js"),
  provider: require("../../../../sdk/keel/session/provider.js"),
  approver: require("../../../../sdk/keel/approver/index.js"),
};
