"use strict";
// Read-only: call pqcVerify with the KAT vector from inside a contract CREATION (as KeelAccounts' constructor does),
// by eth_call and eth_estimateGas with no state override. On Diana a state override makes the PQC precompiles answer
// with empty data (MEASURED), so this is the only way to check the constructor's KAT path before deploying.
const solc = require("solc");
const { ethers } = require("ethers");

const SRC = `pragma solidity 0.8.28;
contract CtorProbe { constructor(bytes memory data) { (bool ok, bytes memory ret) = address(0xa01).staticcall(data); bytes memory out = abi.encode(ok, ret, gasleft()); assembly { return(add(out, 32), mload(out)) } } }
contract RtProbe { function probe(bytes calldata data) external view returns (bool ok, bytes memory ret, uint256 g) { (ok, ret) = address(0xa01).staticcall(data); g = gasleft(); } }`;
let memo = null;
function probes() {
  if (memo) return memo;
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "p.sol": { content: SRC } }, settings: { evmVersion: "cancun", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } } } })));
  if (out.errors?.some((e) => e.severity === "error")) throw new Error(out.errors.map((e) => e.formattedMessage).join("\n"));
  memo = out.contracts["p.sol"];
  return memo;
}
const verifyData = (kat, msg) => new ethers.Interface(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]).encodeFunctionData("pqcVerify", [kat.katPk, kat.katSig, msg]);
const coder = ethers.AbiCoder.defaultAbiCoder();

/** @returns {Promise<{ok: boolean, valid: string, tampered: string, estimateGas: bigint}>} */
async function katInCreation(provider, from, kat) {
  const C = probes();
  const run = async (msg) => {
    const data = "0x" + C.CtorProbe.evm.bytecode.object + coder.encode(["bytes"], [verifyData(kat, msg)]).slice(2);
    const r = await provider.call({ from, data });
    const [ok, ret] = coder.decode(["bool", "bytes", "uint256"], r);
    return { ok, ret, data };
  };
  const good = await run(kat.katMsg), bad = await run(kat.katMsgFlipped);
  const est = await provider.estimateGas({ from, data: good.data });
  const one = ethers.zeroPadValue("0x01", 32);
  return { ok: good.ok && good.ret === one && bad.ok && bad.ret === ethers.ZeroHash, valid: good.ret, tampered: bad.ret, estimateGas: est };
}

module.exports = { katInCreation, probes, verifyData };
