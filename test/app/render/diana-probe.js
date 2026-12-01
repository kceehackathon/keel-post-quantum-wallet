"use strict";
// Read-only Diana probe for rendered texts: `node test/app/render/diana-probe.js` (not a mocha test; loading it
// under mocha does nothing). Renders R1 texts with sdk/keel/render.js for chain 9800 (byte-identical to KeelRender,
// test render.parity_100k), signs each with a fresh ML-DSA-87 key (deterministic, as Keel signs), and asks the live
// pqcVerify precompile by eth_call whether the signature verifies (expect true) and whether a one-bit-flipped
// signature does (expect false). Requests: eth_chainId, eth_blockNumber, eth_call. No transactions, no keys saved.
if (require.main === module) {
  const { Interface, Wallet, hexlify } = require("ethers");
  const sdk = require("../../../sdk");
  const rj = require("../../../sdk/keel/render");
  const ct = require("../../../sdk/keel/cleartext");

  const RPC = process.env.DIANA_RPC ?? "https://evm-testnet.qore.host";
  const A01 = "0x0000000000000000000000000000000000000a01";
  const iface = new Interface(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]);
  const accounts = new Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
  let id = 0;
  const rpc = async (method, params) => {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(30_000) });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };

  (async () => {
    const chainId = BigInt(await rpc("eth_chainId", []));
    if (chainId !== 9800n) throw new Error(`chain ${chainId}, expected 9800`);
    const block = BigInt(await rpc("eth_blockNumber", []));
    const tag = "0x" + block.toString(16);
    const app = Wallet.createRandom().address, account = Wallet.createRandom().address;
    const ctx = { chainId: 9800, assetInfo: (i) => [{ token: Wallet.createRandom().address, symbol: "fUSD", decimals: 6 }][i] };
    const dl = block + 2000n;
    const texts = {
      "SEND (typical)": rj.render(ctx, app, account, accounts.encodeFunctionData("send", [Wallet.createRandom().address, 0, 1_250_000_000n, 1, "0x" + "ab".repeat(32), [3n, dl, "0x"]])),
      "SET LIMITS (largest R1 amounts)": rj.render(ctx, app, account, accounts.encodeFunctionData("setLimits", [Array(5).fill((1n << 128n) - 1n), [(1n << 256n) - 1n, (1n << 64n) - 1n, "0x"]])),
    };
    // a 1,024-byte ClearText (the maximum) built with the same primitives
    const t = ct.begin("SEND", 9800, app, account);
    const pad = 1024 - t.s.length - "\nNonce 0\nValid until block 0".length - 1;
    texts["ClearText, exactly 1024 bytes"] = t.line("x".repeat(pad)).finish(0, 0);
    const kp = sdk.keygen();
    const rows = [];
    for (const [name, msg] of Object.entries(texts)) {
      const sig = sdk.sign(msg, kp.secretKey, { deterministic: true });
      if (!sdk.verify(sig, msg, kp.publicKey)) throw new Error("local self-check failed");
      const bad = sig.slice(); bad[100] ^= 1;
      const call = (s) => rpc("eth_call", [{ to: A01, data: iface.encodeFunctionData("pqcVerify", [hexlify(kp.publicKey), hexlify(s), hexlify(msg)]), gas: "0x1c9c380" }, tag]);
      const good = await call(sig), flipped = await call(bad);
      const data = iface.encodeFunctionData("pqcVerify", [hexlify(kp.publicKey), hexlify(sig), hexlify(msg)]);
      const est = BigInt(await rpc("eth_estimateGas", [{ to: A01, data }, tag]));
      rows.push(`| ${name} | ${msg.length} | ${BigInt(good) === 1n ? "true" : good} | ${BigInt(flipped) === 0n ? "false" : flipped} | ${est} (${(data.length - 2) / 2} B calldata) |`);
    }
    console.log(`Diana ${RPC}, chain ${chainId}, block ${block} (all eth_call / eth_estimateGas pinned), ${new Date().toISOString()}`);
    console.log("| text | bytes | valid sig | 1-bit-flipped sig | eth_estimateGas, direct call |\n|---|---|---|---|---|\n" + rows.join("\n"));
  })().catch((e) => { console.error("diana-probe:", e.message); process.exitCode = 2; });
}
