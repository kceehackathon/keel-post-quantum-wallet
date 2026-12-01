"use strict";
// P00 test kit entry point: const kit = require("./helpers") from any test under test/app/.
// signAction needs the contract's `render(address, bytes)`; deploySystem tolerates any subset of Keel artifacts.
const base = require("../../helpers");
const fixture = require("./fixture");
const sign = require("./sign");
const accounts = require("./accounts");
const time = require("./time");
const tokens = require("./tokens");
const precompiles = require("./precompiles");

module.exports = { ...base, ...fixture, ...sign, ...accounts, ...time, ...tokens, ...precompiles };
