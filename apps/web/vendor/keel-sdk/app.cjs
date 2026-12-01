"use strict";
// APP DOCUMENT ONLY (index.html). The Approver's key-handling modules (approver/core.js, envelope.js, sheet.js) are
// deliberately absent; the lint rule and the bundle check in apps/web/test enforce that they never reach the app bundle.
module.exports = {
  bytes: require("../../../../sdk/keel/bytes.js"),
  cleartext: require("../../../../sdk/keel/cleartext.js"),
  deployments: require("../../../../sdk/keel/deployments.js"),
  abi: require("../../../../sdk/keel/abi.js"),
  pqkey: require("../../../../sdk/keel/pqkey.js"),
  walletkey: require("../../../../sdk/keel/walletkey.js"),
  protocol: require("../../../../sdk/keel/approver/protocol.js"),
  provider: require("../../../../sdk/keel/session/provider.js"),
  model: require("../../../../sdk/keel/session/model.js"),
  cosmos: require("../../../../sdk/keel/session/cosmos.js"),
  client: require("../../../../sdk/keel/client.js"),
  errors: require("../../../../sdk/keel/errors.js"),
  logs: require("../../../../sdk/keel/logs.js"),
  pools: require("../../../../sdk/keel/pools.js"),
  safe: require("../../../../sdk/keel/safe.js"),
};
