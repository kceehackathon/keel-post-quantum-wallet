// Read-only check of an existing token before `KEEL_FUSD=<address>` lists it (Diana TESTNET; sends nothing).
//
//   node scripts/deploy/check-token.mjs 0x97143B771D34ddb9130b807b135Ae675A5a963CA [--units 1000] [--reserve 2000]
//
// Reads by RPC: code size, EIP-1967 proxy slots, name/symbol/decimals/totalSupply, permit (DOMAIN_SEPARATOR, nonces,
// eip712Domain), owner/paused-style switches; then runs the deploy script's fee-on-transfer check WITHOUT holding the
// token: an eth_call puts scripts/deploy/contracts/TokenProbe.sol at a scratch address, writes a balance for it into the
// token's own storage (the balances slot is found by trying the usual layouts and reading balanceOf back), and makes it
// transfer `units` to the ledger-like recipient. The deploy script requires: received == sent == debited.
// Prints JSON. Never prints or needs a key.
import { createRequire } from "node:module";
import { ethers } from "ethers";

const require = createRequire(import.meta.url);
const { compileDeployContracts } = require("./lib/compile.js");
const RPC = process.env.DIANA_RPC ?? "https://evm-testnet.qore.host";
const p = new ethers.JsonRpcProvider(RPC, 9800, { staticNetwork: ethers.Network.from(9800), batchMaxCount: 1 });
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const token = ethers.getAddress(args.find((a) => /^0x[0-9a-fA-F]{40}$/.test(a)) ?? "");
const units = BigInt(flag("units", "1000"));
const reserveWhole = BigInt(flag("reserve", "2000"));

const out = { token, rpc: RPC, chainId: Number((await p.getNetwork()).chainId) };
if (out.chainId !== 9800) throw new Error(`refusing: chain ${out.chainId}`);
const code = await p.getCode(token);
out.runtimeBytes = (code.length - 2) / 2;
const slot = async (s) => ethers.dataSlice(await p.getStorage(token, s), 12);
out.eip1967 = { implementation: await slot("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"), admin: await slot("0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103"), beacon: await slot("0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50") };
const tryCall = async (sig, a = []) => { const i = new ethers.Interface([`function ${sig}`]); const f = i.fragments[0]; try { const r = await p.call({ to: token, data: i.encodeFunctionData(f, a) }); return i.decodeFunctionResult(f, r).map(String).join(","); } catch (e) { return null; } };
out.metadata = { name: await tryCall("name() view returns (string)"), symbol: await tryCall("symbol() view returns (string)"), decimals: await tryCall("decimals() view returns (uint8)"), totalSupply: await tryCall("totalSupply() view returns (uint256)") };
out.permit = { DOMAIN_SEPARATOR: await tryCall("DOMAIN_SEPARATOR() view returns (bytes32)"), nonces: await tryCall("nonces(address) view returns (uint256)", [ethers.ZeroAddress]), eip712Domain: await tryCall("eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])") };
out.switches = { owner: await tryCall("owner() view returns (address)"), paused: await tryCall("paused() view returns (bool)"), fee: await tryCall("fee() view returns (uint256)"), taxFee: await tryCall("taxFee() view returns (uint256)"), cap: await tryCall("cap() view returns (uint256)") };
// selectors present in the runtime code (PUSH4 <selector>): a hint of hooks such as fees, blacklists, permit
const sels = { "transfer(address,uint256)": 0, "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)": 0, "mint(address,uint256)": 0, "burn(uint256)": 0, "blacklist(address)": 0, "isBlacklisted(address)": 0, "setFee(uint256)": 0, "pause()": 0, "transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)": 0 };
for (const s of Object.keys(sels)) sels[s] = code.toLowerCase().includes("63" + ethers.id(s).slice(2, 10));
out.selectorsInCode = sels;

// ---- fee-on-transfer check by eth_call (no tx, no balance needed)
const probeArt = compileDeployContracts().TokenProbe;
const probe = ethers.getAddress("0x00000000000000000000000000000000000b0be5");
const recipient = ethers.getAddress("0x00000000000000000000000000000000000ce11e");
const bal = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);
const amount = units + reserveWhole * 10n ** BigInt(out.metadata.decimals ?? 6);
const coder = ethers.AbiCoder.defaultAbiCoder();
const layouts = [];
for (let i = 0; i <= 12; i++) layouts.push({ name: `solidity mapping at slot ${i}`, key: (a) => ethers.keccak256(coder.encode(["address", "uint256"], [a, i])) });
const OZ5 = "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00"; // OpenZeppelin 5 ERC20Storage (ERC-7201)
layouts.push({ name: "OpenZeppelin 5 namespaced ERC20Storage._balances", key: (a) => ethers.keccak256(coder.encode(["address", "bytes32"], [a, OZ5])) });
let found = null;
for (const L of layouts) {
  const ov = { [token]: { stateDiff: { [L.key(probe)]: ethers.zeroPadValue(ethers.toBeHex(amount), 32) } } };
  try {
    const r = await p.send("eth_call", [{ to: token, data: bal.encodeFunctionData("balanceOf", [probe]) }, "latest", ov]);
    if (BigInt(r) === amount) { found = L; break; }
  } catch { /* next */ }
}
out.balancesLayout = found ? found.name : "not found (fee-on-transfer check not run by eth_call; the deploy script's own test transfer still runs before listing)";
if (found) {
  const pi = new ethers.Interface(probeArt.abi);
  const ov = { [token]: { stateDiff: { [found.key(probe)]: ethers.zeroPadValue(ethers.toBeHex(amount), 32) } }, [probe]: { code: probeArt.deployedBytecode } };
  for (const [what, n] of [["seed units", units], ["seed units + reserve seed", amount]]) {
    try {
      const r = await p.send("eth_call", [{ from: probe, to: probe, data: pi.encodeFunctionData("probe", [token, recipient, n]) }, "latest", ov]);
      const [ok, debited, received, gasUsed] = pi.decodeFunctionResult("probe", r);
      out[`transfer_${what.replace(/\W+/g, "_")}`] = { sent: String(n), ok, debited: String(debited), received: String(received), gasUsed: String(gasUsed), feeOnTransfer: !(ok && debited === n && received === n) };
    } catch (e) { out[`transfer_${what.replace(/\W+/g, "_")}`] = { error: e.shortMessage ?? String(e).slice(0, 200) }; }
  }
}
out.deploymentNeeds = { seedUnits: String(units), reserveSeedWhole: String(reserveWhole), totalBaseUnits: String(amount), note: "SEED_UNITS (1,000 base units) is a contract constant (KeelLedger.listMarket requires it); the reserve seed is a script constant (KEEL_RESERVE_SEED overrides it)" };
console.log(JSON.stringify(out, null, 2));
