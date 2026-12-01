// LOCAL TEST CHAIN ONLY (Hardhat 31337): a "market maker" Keel account for the local M2 system, and time-travel helpers.
//
//   - It is a real Keel account (wallet key + ML-DSA-87 Approver key registered with the precompile stand-in), opened
//     with a strong-key OPEN ACCOUNT, funded through its own deposit box (minted test tokens, credited by flush).
//   - It provides the pools' FIRST liquidity, which must be a strong-key add (KeelPools refuses an everyday first mint),
//     and then trades with strong-key swaps (SWAP texts rendered by KeelAccounts and signed with real ML-DSA-87; the
//     stand-in verifier accepts a triple only after it verified off chain) so the pools have price history and fees.
//   - Time travel: warmUp() (the 30 minutes after the first liquidity before everyday use), advance() with pool pokes
//     (oracle history: TWAP, the 24-hour and 7-day anchors).
//
//   node scripts/market-maker.mjs [--rounds 12] [--step 600] [--drift 0]   trade against a running local node (:8545)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AbiCoder, Contract, Interface, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, getAddress, getBytes, hexlify, keccak256, toUtf8Bytes } from "ethers";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, "..");
const ROOT = resolve(WEB, "../..");
const require = createRequire(import.meta.url);
const pqkey = require(resolve(ROOT, "sdk/keel/pqkey.js"));
const { ABI } = require(resolve(ROOT, "sdk/keel/abi.js"));
const pools = require(resolve(ROOT, "sdk/keel/pools.js"));

const A01 = "0x0000000000000000000000000000000000000a01";
const A02 = "0x0000000000000000000000000000000000000a02";
const MOCK_ABI = ["function allowTriple(bytes32 tripleHash)", "function registerKey(address account, uint8 algorithmId, bytes pubkey, bool possessionProven)"];
const ERC20 = ["function mint(address to, uint256 amount)", "function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"];
const WQOR_ABI = [...ERC20, "function deposit() payable"];
const coder = AbiCoder.defaultAbiCoder();
const accountsIface = new Interface(ABI.IKeelAccounts);
const det = (label) => keccak256(toUtf8Bytes("keel-web-local/" + label));

/** Design depths of the local launch pools (fUSD per X at listing): fETH 3,000; fBTC 60,000; WQOR 0.10. */
export const SEED = Object.freeze({ fETH: { x: "30", u: "90000" }, fBTC: { x: "1.5", u: "90000" }, WQOR: { x: "300000", u: "30000" } });

const units = (s, d) => { const [w, f = ""] = String(s).split("."); return BigInt(w) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0"); };

/** Raw RPC helpers that refuse anything but the local chain. */
export function localRpc(url) {
  const provider = new JsonRpcProvider(url, undefined, { staticNetwork: true, polling: true, pollingInterval: 100, cacheTimeout: -1 });
  let ok = false;
  const guard = async () => { if (ok) return; const n = await provider.getNetwork(); if (n.chainId !== 31337n) throw new Error("market maker refused: not the local chain 31337"); ok = true; };
  return {
    provider, guard,
    async send(m, p = []) { await guard(); return provider.send(m, p); },
    async now() { const b = await provider.getBlock("latest"); return Number(b.timestamp); },
  };
}

/**
 * The market maker for a deployed local system.
 * @param {{rpc: string, manifest: object, label?: string}} o
 */
export function createMaker({ rpc, manifest, label = "maker" }) {
  const r = localRpc(rpc);
  const provider = r.provider;
  const seed = getBytes(det(`${label}/mldsa`));
  const publicKey = pqkey.publicKeyOf(seed);
  const wallet = new Wallet(det(`${label}/wallet`), provider);
  const C = manifest.contracts;
  const accounts = new Contract(C.KeelAccounts, [...ABI.IKeelAccounts], provider);
  let nonceN = 0n;
  let address = null;
  const deployerP = provider.getSigner(0); // the node assigns its nonces (other local stand-ins send from it too)

  async function deployerSend(to, abi, fn, args, value = 0n) {
    const d = await deployerP;
    const tx = await new Contract(to, abi, d)[fn](...args, { value });
    return tx.wait();
  }

  /** A strong-key call: render by eth_call, sign with real ML-DSA-87, register the verified triple, send. */
  async function strong(fn, args) {
    const frag = accountsIface.getFunction(fn);
    const idx = frag.inputs.findIndex((i) => i.baseType === "tuple" && i.components.some((c) => c.name === "sig"));
    for (;;) { const used = await accounts.nonceUsed(address, nonceN); if (!used) break; nonceN++; }
    const head = await provider.getBlockNumber();
    const full = [...args];
    full[idx] = { nonce: nonceN++, deadlineBlock: BigInt(head + 200), sig: "0x" };
    const data0 = accountsIface.encodeFunctionData(frag, full);
    const text = getBytes(await accounts.render(address, data0));
    const sig = pqkey.signWithSeed(seed, text).sig;
    if (!pqkey.verify(sig, text, publicKey)) throw new Error("maker: signature does not verify");
    await deployerSend(A01, MOCK_ABI, "allowTriple", [keccak256(coder.encode(["bytes", "bytes", "bytes"], [hexlify(publicKey), hexlify(sig), hexlify(text)]))]);
    full[idx] = { ...full[idx], sig: hexlify(sig) };
    const tx = await wallet.sendTransaction({ to: C.KeelAccounts, data: accountsIface.encodeFunctionData(frag, full), gasLimit: 8_000_000n });
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error(`maker: ${fn} failed`);
    return rc;
  }

  const tokenOf = (sym) => { const t = manifest.tokens[sym]; if (!t) throw new Error(`no token ${sym}`); return t; };

  const maker = {
    get address() { return address; },
    publicKey,
    /** Register the key, fund fees, OPEN ACCOUNT (strong key). Idempotent. */
    async setup() {
      await r.guard();
      address = getAddress(await wallet.getAddress());
      await r.send("hardhat_setBalance", [address, "0x" + (10n ** 24n).toString(16)]);
      if (await accounts.isOpen(address)) return maker;
      await deployerSend(A02, MOCK_ABI, "registerKey", [address, 1, hexlify(publicKey), true]);
      await strong("open", [ZeroHash, ZeroAddress, null]);
      return maker;
    },
    /** Credit `amount` of token `sym` to the maker's Keel balance (mint to its deposit box, then flush). */
    async fund(sym, amount) {
      const t = tokenOf(sym);
      const box = await new Contract(C.DepositBoxFactory, ["function boxOf(address) view returns (address)"], provider).boxOf(address);
      if (sym === "WQOR") {
        // WQOR wraps the local chain's native coin: top the deployer up first (local test chain only)
        const d = await (await deployerP).getAddress();
        const bal = await provider.getBalance(d);
        await r.send("hardhat_setBalance", [d, "0x" + (bal + amount + 10n ** 21n).toString(16)]);
        await deployerSend(t.address, WQOR_ABI, "deposit", [], amount);
        await deployerSend(t.address, WQOR_ABI, "transfer", [box, amount]);
      } else {
        await deployerSend(t.address, ERC20, "mint", [box, amount]);
      }
      await deployerSend(C.KeelLedger, ["function flush(address owner, uint8 asset) returns (uint256)"], "flush", [address, t.assetId]);
    },
    /** First liquidity of every listed pool at the design depths (strong-key adds). */
    async seedPools(depths = SEED) {
      const out = [];
      for (const [sym, d] of Object.entries(depths)) {
        const t = manifest.tokens[sym];
        if (!t) continue;
        const pid = await maker.poolOf(t.assetId);
        if (pid === null) continue;
        const x = units(d.x, t.decimals), u = units(d.u, manifest.tokens.fUSD.decimals);
        await maker.fund(sym, x);
        await maker.fund("fUSD", u);
        await strong("addLiquidity", [pid, x, u, 0n, null]);
        out.push({ sym, pool: pid, x, u });
      }
      return out;
    },
    async poolOf(assetId) {
      try { return Number(await new Contract(C.KeelPools, pools.POOLS_ABI, provider).poolOf(assetId)); } catch { return null; }
    },
    async poolIds() {
      const n = Number(await new Contract(C.KeelPools, pools.POOLS_ABI, provider).poolCount());
      return [...Array(n).keys()];
    },
    /** A strong-key swap (no minimum: the maker accepts any price). */
    swap: (pool, buyX, amountIn) => strong("swap", [pool, buyX, amountIn, 0n, null]),
    /**
     * Trade around the current price: `rounds` pairs of a buy and a sell (each `sizeBps` of the pool's fUSD depth, or the
     * X equivalent), `step` seconds apart with pokes, drifting the price by `driftBps` per round. Gives the pools fees
     * and price history. Returns the number of swaps.
     */
    async makeMarket({ pool = null, rounds = 6, sizeBps = 20, step = 600, driftBps = 0 } = {}) {
      const ids = pool === null ? await maker.poolIds() : [pool];
      const P = new Contract(C.KeelPools, pools.POOLS_ABI, provider);
      let n = 0;
      for (let i = 0; i < rounds; i++) {
        for (const id of ids) {
          const s = await P.pool(id);
          if (BigInt(s.lpTotal) === 0n) continue;
          const asset = Number(s.x);
          const sym = Object.entries(manifest.tokens).find(([, t]) => t.assetId === asset)?.[0];
          const u = (BigInt(s.curveU) * BigInt(sizeBps)) / 10_000n;
          const xAmt = (BigInt(s.curveX) * BigInt(Math.max(1, sizeBps - driftBps))) / 10_000n;
          const uAmt = (u * BigInt(10_000 + driftBps)) / 10_000n;
          await maker.ensureBalance("fUSD", uAmt * 4n);
          await maker.ensureBalance(sym, xAmt * 4n);
          await maker.swap(id, true, uAmt); n++;
          await maker.swap(id, false, xAmt); n++;
        }
        await maker.advance(step);
      }
      return n;
    },
    /** Top up the maker's Keel balance of `sym` to at least `min`. */
    async ensureBalance(sym, min) {
      const t = tokenOf(sym);
      const [, amount] = await new Contract(C.KeelLedger, ABI.IKeelLedger, provider).supplyOf(t.assetId, address);
      if (BigInt(amount) < min) await maker.fund(sym, min * 2n - BigInt(amount));
    },
    /** Move the chain's clock and poke every pool (oracle history). */
    async advance(seconds) { await advance(r, manifest, seconds); },
    /** The 30 minutes after the first liquidity during which the wallet key may not use a pool. */
    async warmUp() { await advance(r, manifest, 1801); },
  };
  return maker;
}

/** Local chain only: move the clock by `seconds` (in steps of at most 30 minutes, poking every pool after each). */
export async function advance(r, manifest, seconds) {
  const P = new Contract(manifest.contracts.KeelPools, pools.POOLS_ABI, r.provider);
  const d = await r.provider.getSigner(0);
  let left = Number(seconds);
  while (left > 0) {
    const s = Math.min(left, 1800);
    await r.send("evm_increaseTime", [s]);
    await r.send("evm_mine", []);
    left -= s;
    const n = Number(await P.poolCount());
    for (let i = 0; i < n; i++) {
      const st = await P.pool(i);
      if (BigInt(st.lpTotal) > 0n) await (await P.connect(d).poke(i)).wait();
    }
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? Number(process.argv[i + 1]) : d; };
  const rpcUrl = process.env.KEEL_LOCAL_RPC ?? "http://127.0.0.1:8545";
  const manifest = JSON.parse(readFileSync(resolve(WEB, "config/local.json"), "utf8"));
  if (!manifest.contracts.KeelPools) throw new Error("config/local.json has no KeelPools: start the local chain in M2 mode (npm run local:chain)");
  const m = await createMaker({ rpc: rpcUrl, manifest }).setup();
  const n = await m.makeMarket({ rounds: arg("--rounds", 12), step: arg("--step", 600), driftBps: arg("--drift", 0) });
  console.log(`market maker ${m.address}: ${n} strong-key swaps across the local pools`);
  process.exit(0);
}
