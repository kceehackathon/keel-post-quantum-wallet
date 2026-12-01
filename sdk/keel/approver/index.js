"use strict";
// Entry point for the APPROVER document only (approve.html). Never import this from the app bundle.
module.exports = {
  core: require("./core"),
  protocol: require("./protocol"),
  envelope: require("../envelope"),
  pqkey: require("../pqkey"),
  sheet: require("../sheet"),
  cosmos: require("../session/cosmos"),
};
