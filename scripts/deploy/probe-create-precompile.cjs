"use strict";
// READ-ONLY probe (eth_call / eth_estimateGas, no tx): does Diana's pqcVerify precompile answer inside a contract
// CREATION context, and inside eth_call with a state override? KeelAccounts' constructor calls it (the KAT).
//   node scripts/deploy/probe-create-precompile.cjs
const path = require("node:path");
const repo = path.join(__dirname, "..", "..");
const solc = require("solc");
const { ethers } = require("ethers");
const { katVector } = require("./lib/kat");

const src = `pragma solidity 0.8.28;
contract CtorProbe { constructor(bytes memory data) { (bool ok, bytes memory ret) = address(0xa01).staticcall(data); bytes memory out = abi.encode(ok, ret, gasleft()); assembly { return(add(out, 32), mload(out)) } } }
contract RtProbe { function probe(bytes calldata data) external view returns (bool ok, bytes memory ret, uint256 g) { (ok, ret) = address(0xa01).staticcall(data); g = gasleft(); } }`;
const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "p.sol": { content: src } }, settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } } })));
if (out.errors?.some((e) => e.severity === "error")) { console.log(out.errors); process.exit(1); }
const C = out.contracts["p.sol"];
const RPC = process.env.DIANA_RPC ?? "https://evm-testnet.qore.host";
const rpc = async (m, p) => (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json", "user-agent": "generic-client/1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) })).json();
const k = katVector();
const data = new ethers.Interface(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]).encodeFunctionData("pqcVerify", [k.katPk, k.katSig, k.katMsg]);
const coder = ethers.AbiCoder.defaultAbiCoder();
const dec = (r) => { if (!r.result) return JSON.stringify(r.error); try { const [ok, ret, g] = coder.decode(["bool", "bytes", "uint256"], r.result); return `ok=${ok} ret=${ret} gasleft=${g}`; } catch (_) { return "raw " + r.result.slice(0, 200); } };
(async () => {
  const from = process.env.PROBE_FROM ?? "0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b";
  const ctor = "0x" + C.CtorProbe.evm.bytecode.object + coder.encode(["bytes"], [data]).slice(2);
  const gas = "0x" + (25_000_000).toString(16);
  const dummy = { "0x1111111111111111111111111111111111111111": { code: "0x00" } };
  const rt = "0x2222222222222222222222222222222222222222";
  const call = new ethers.Interface(C.RtProbe.abi).encodeFunctionData("probe", [data]);
  const res = {
    A_create_no_override: dec(await rpc("eth_call", [{ from, data: ctor, gas }, "latest"])),
    B_create_dummy_override: dec(await rpc("eth_call", [{ from, data: ctor, gas }, "latest", dummy])),
    C_call_into_overridden_code: dec(await rpc("eth_call", [{ from, to: rt, data: call, gas }, "latest", { [rt]: { code: "0x" + C.RtProbe.evm.deployedBytecode.object } }])),
    D_direct_precompile: JSON.stringify(await rpc("eth_call", [{ from, to: "0x0000000000000000000000000000000000000a01", data }, "latest"])),
    E_direct_precompile_dummy_override: JSON.stringify(await rpc("eth_call", [{ from, to: "0x0000000000000000000000000000000000000a01", data }, "latest", dummy])),
    F_estimateGas_create: JSON.stringify(await rpc("eth_estimateGas", [{ from, data: ctor }])),
  };
  for (const [kk, v] of Object.entries(res)) console.log(kk.padEnd(36), v);
})();
