"use strict";
// READ-ONLY diagnosis of KeelAccounts' constructor on Diana against the journalled M1 contracts (eth_call and
// eth_estimateGas of the exact creation tx, raw JSON-RPC answers printed). Sends nothing.
//   node scripts/deploy/probe-accounts-ctor.cjs [journal]
const path = require("node:path");
const { ethers } = require("ethers");
const { katVector } = require("./lib/kat");
const repo = path.join(__dirname, "..", "..");
const J = require(process.argv[2] ? path.resolve(process.argv[2]) : path.join(repo, "deployments", "diana-m1.journal.json"));
const art = require(path.join(repo, "artifacts/contracts/app/KeelAccounts.sol/KeelAccounts.json"));
const RPC = process.env.DIANA_RPC ?? "https://evm-testnet.qore.host";
const rpc = async (m, p) => { const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json", "user-agent": "generic-client/1.0" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }); const t = await r.text(); try { return JSON.parse(t); } catch (_) { return { http: r.status, text: t.slice(0, 300) }; } };
(async () => {
  const S = J.steps, a = (n) => S[`deploy.${n}`].address, k = katVector(), Z = ethers.ZeroAddress;
  const from = J.deployer;
  const nonce = BigInt((await rpc("eth_getTransactionCount", [from, "pending"])).result);
  const desk = new ethers.Interface(["function accounts() view returns (address)"]);
  const named = desk.decodeFunctionResult("accounts", (await rpc("eth_call", [{ to: a("ClaimDesk"), data: desk.encodeFunctionData("accounts") }, "latest"])).result)[0];
  console.log("pending nonce", nonce, "-> CREATE address", ethers.getCreateAddress({ from, nonce }), "; ClaimDesk.accounts()", named);
  const f = new ethers.ContractFactory(art.abi, art.bytecode);
  const { data } = await f.getDeployTransaction(a("KeelLedger"), a("KeelPolicy"), a("KeelRender"), Z, Z, a("ClaimDesk"), Z, a("KeelParams"), k.katPk, k.katSig, k.katMsg);
  console.log("initcode+args bytes", (data.length - 2) / 2);
  for (const gas of [undefined, 8_000_000, 15_000_000, 30_000_000]) {
    const tx = { from, data, ...(gas ? { gas: "0x" + gas.toString(16) } : {}) };
    const c = await rpc("eth_call", [tx, "pending"]);
    console.log(`eth_call gas=${gas ?? "default"}:`, c.result ? `OK ${(c.result.length - 2) / 2} runtime bytes` : JSON.stringify(c).slice(0, 400));
  }
  console.log("eth_estimateGas:", JSON.stringify(await rpc("eth_estimateGas", [{ from, data }])).slice(0, 400));
  console.log("eth_estimateGas pending:", JSON.stringify(await rpc("eth_estimateGas", [{ from, data }, "pending"])).slice(0, 400));
})();
