// LOCAL TEST CHAIN ONLY (Hardhat, chain 31337). Stand-ins for what QoreChain itself does on Diana:
//   - the faucet                   -> hardhat_setBalance
//   - the chain's key registry     -> pqcKeyStatus answers come from MockPqcPrecompile at 0x..0a02
//   - the chain's ML-DSA verifier  -> MockPqcPrecompile at 0x..0a01 accepts a (key, signature, text) triple only after
//                                     THIS file verified it with real ML-DSA-87 (noble). There is no accept-all path.
//   - the fUSD faucet and keeper   -> mint the TEST token to the account's deposit address, then KeelLedger.flush
//                                     (open to anyone) from the local deployer account
//   - the safe account registering its own key (D27) -> the key registry stand-in reports the safe account's key
//   - time                         -> evm_increaseTime (to show a 24-hour hold ending; a button says so)
// Every call refuses to run on any chain other than 31337, so a Diana build can never use it.
import { Contract, JsonRpcProvider, JsonRpcSigner, getAddress, getBytes, hexlify, AbiCoder, keccak256 } from "ethers";
import sdk from "keel-sdk/app";

const { pqkey } = sdk;
const A01 = "0x0000000000000000000000000000000000000a01";
const A02 = "0x0000000000000000000000000000000000000a02";
const MOCK_ABI = [
  "function allowTriple(bytes32 tripleHash)",
  "function registerKey(address account, uint8 algorithmId, bytes pubkey, bool possessionProven)",
];
const RENDER_ABI = ["function render(address account, bytes call) view returns (bytes)"];
const coder = AbiCoder.defaultAbiCoder();

export type LocalBridge = ReturnType<typeof createLocalBridge>;

export function createLocalBridge(rpcUrl: string) {
  const rpc = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true, pollingInterval: 250, cacheTimeout: -1 });
  let checked = false;
  const guard = async () => {
    if (checked) return;
    const net = await rpc.getNetwork();
    if (net.chainId !== 31337n) throw new Error("local bridge refused: not the local Hardhat chain");
    checked = true;
  };
  const deployer = async () => { await guard(); return rpc.getSigner(0); };
  const send = async (fn: (s: any) => Promise<any>) => { const s = await deployer(); const tx = await fn(s); await tx.wait(); };

  return {
    label: "Local test chain stand-ins (faucet, key registry and verifier)",
    /** The local faucet: 1,000 test ETH for fees. */
    async fund(address: string) {
      await guard();
      await rpc.send("hardhat_setBalance", [address, "0x" + (10n ** 21n).toString(16)]);
    },
    /**
     * "Get test fUSD": mint the TEST token to the account's own deposit address (KeelTestToken has a public mint), then
     * credit it as the keeper would (KeelLedger.flush is open to anyone; on Diana a keeper service runs it).
     */
    async testFusd(manifest: any, account: string, amount: bigint) {
      const box = await new Contract(manifest.contracts.DepositBoxFactory, ["function boxOf(address) view returns (address)"], rpc).boxOf(account);
      await send((s) => new Contract(manifest.tokens.fUSD.address, ["function mint(address to, uint256 amount)"], s).mint(box, amount));
      await this.flush(manifest, account);
      return box as string;
    },
    /** Stand-in for the keeper: credit whatever sits in the account's deposit address. */
    async flush(manifest: any, account: string, symbol = "fUSD") {
      await send((s) => new Contract(manifest.contracts.KeelLedger, ["function flush(address owner, uint8 asset) returns (uint256)"], s).flush(account, manifest.tokens[symbol].assetId ?? 0));
    },
    /** M2: "Get test fETH" (or fBTC): mint that TEST token to the account's deposit address and credit it. */
    async testToken(manifest: any, account: string, symbol: string, amount: bigint) {
      const t = manifest.tokens[symbol];
      if (!t || symbol === "WQOR") throw new Error(`no mintable test token ${symbol}`);
      const box = await new Contract(manifest.contracts.DepositBoxFactory, ["function boxOf(address) view returns (address)"], rpc).boxOf(account);
      await send((s) => new Contract(t.address, ["function mint(address to, uint256 amount)"], s).mint(box, amount));
      await this.flush(manifest, account, symbol);
    },
    /** Local test chain only: mine one block (Hardhat mines only on demand; a real chain makes a block every ~1.4 s). */
    async mine() { await guard(); await rpc.send("evm_mine", []); },
    /** Local test chain only: move the chain's clock forward (to show a 24-hour hold ending, without waiting a day). */
    async skipTime(seconds: number) {
      await guard();
      await rpc.send("evm_increaseTime", [seconds]);
      await rpc.send("evm_mine", []);
    },
    /** Stand-in for MsgRegisterPQCKeyV2 landing: the chain's key registry now reports this key. */
    async registerKeyStatus(address: string, publicKey: Uint8Array) {
      await send((s) => new Contract(A02, MOCK_ABI, s).registerKey(address, 1, hexlify(publicKey), true));
    },
    /**
     * Stand-in for the safe account's own acceptAsSafe transaction (on QoreChain the safe account sends it itself,
     * from the key on the recovery sheet): locally the chain lets us send as that address (impersonation).
     */
    async acceptAsSafe(manifest: any, safe: string, account: string, on = true) {
      await guard();
      await rpc.send("hardhat_impersonateAccount", [safe]);
      try {
        await rpc.send("hardhat_setBalance", [safe, "0x" + (10n ** 21n).toString(16)]);
        const s = new JsonRpcSigner(rpc, getAddress(safe)); // an impersonated address is not in eth_accounts, so rpc.getSigner(safe) would refuse it
        const tx = await new Contract(manifest.contracts.KeelAccounts, ["function acceptAsSafe(address account, bool on)"], s).acceptAsSafe(account, on);
        await tx.wait();
      } finally {
        await rpc.send("hardhat_stopImpersonatingAccount", [safe]);
      }
    },
    /** Stand-in for the chain's verifier: accept exactly this triple, after checking it with real ML-DSA-87. */
    async allowVerified(publicKey: Uint8Array, sig: Uint8Array, text: Uint8Array) {
      if (!pqkey.verify(sig, text, publicKey)) throw new Error("local bridge: signature does not verify off chain; not registered");
      const h = keccak256(coder.encode(["bytes", "bytes", "bytes"], [hexlify(publicKey), hexlify(sig), hexlify(text)]));
      await send((s) => new Contract(A01, MOCK_ABI, s).allowTriple(h));
    },
    /**
     * Wrap an Approver transport: for every signed contract call, fetch the contract's own text and register the
     * verified triple with the local verifier stand-in, so the contract's pqcVerify accepts it as Diana would.
     */
    wrapTransport(inner: { request: (f: any) => Promise<string[]>; close?: () => void }, account: () => string, publicKey: () => Uint8Array | null) {
      const self = this;
      return {
        async request(fields: any) {
          const sigs = await inner.request(fields);
          const items = fields.kind === "bundle" ? fields.items : [fields];
          const pk = publicKey();
          if (pk) {
            for (const [i, it] of items.entries()) {
              if (it.kind !== "evm-call") continue;
              const text = getBytes(await new Contract(it.app, RENDER_ABI, rpc).render(account(), it.calldata));
              await self.allowVerified(pk, getBytes(sigs[i]), text);
            }
          }
          return sigs;
        },
        close() { inner.close?.(); },
      };
    },
  };
}
