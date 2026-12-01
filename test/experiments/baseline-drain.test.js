"use strict";
// FIRST EXPERIMENT: what a thief holding only the victim's ordinary private key does to a standard DeFi setup.
// No post-quantum code is involved. Plain ERC-20 + EIP-2612 permit, an ERC-4626 vault, a constant-product pool and a
// router that pulls tokens by allowance. Runs on the local Hardhat EVM. Writes docs/EXPERIMENT_BASELINE.md.
const { expect } = require("chai");
const fs = require("fs");
const nodePath = require("path");
const { ethers, rpc, det, sdk } = require("../helpers");

const UNIT = 10n ** 18n;
const WALLET = 1000n * UNIT; // victim's tokens in the wallet
const VAULTED = 5000n * UNIT; // victim's tokens deposited in the vault
const TOTAL = WALLET + VAULTED; // 6,000 units at risk
const SEED_USD = 100n * UNIT; // the thief's own seed liquidity in path (d); subtracted from his take
const units = (x) => Number(x / UNIT);

describe("EXPERIMENT baseline: a stolen ordinary key against a standard app", function () {
  let W; // world
  const results = [];

  before(async () => {
    const [deployer, relayer] = await ethers.getSigners();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const victim = new ethers.Wallet(sdk.hex(det("baseline/victim-key")), ethers.provider); // public test key
    const thief = new ethers.Wallet(sdk.hex(det("baseline/thief-key")), ethers.provider); // public test key, fixed so the report is reproducible // receives funds; also the pool owner in (d)
    for (const a of [victim.address, thief.address]) await rpc("hardhat_setBalance", [a, "0x56bc75e2d63100000"]);

    const F = (n) => ethers.getContractFactory(n);
    const usd = await (await F("TestToken")).deploy("Test USD", "tUSD");
    const vault = await (await F("Vault")).deploy(usd.target);
    const factory = await (await F("SwapFactory")).deploy();
    const router = await (await F("SwapRouter")).deploy(factory.target);

    // the victim's situation: 1,000 in the wallet, 5,000 in the vault, an unlimited standing allowance to the router
    await usd.mint(victim.address, TOTAL);
    await (await usd.connect(victim).approve(vault.target, VAULTED)).wait();
    await (await vault.connect(victim).deposit(VAULTED, victim.address)).wait();
    await (await usd.connect(victim).approve(router.target, ethers.MaxUint256)).wait();

    W = { deployer, relayer, victim, thief, chainId, usd, vault, factory, router };
    expect(await usd.balanceOf(victim.address)).to.equal(WALLET);
    expect(await vault.balanceOf(victim.address)).to.equal(VAULTED);
    expect(await vault.convertToAssets(VAULTED)).to.equal(VAULTED);
  });

  /** run `fn` from the common starting state, then roll the chain back */
  async function path(name, fn) {
    const snap = await rpc("evm_snapshot");
    const gas = { total: 0n, txs: 0 };
    const t = async (txPromise) => { const r = await (await txPromise).wait(); gas.total += r.gasUsed; gas.txs += 1; return r; };
    const info = await fn(t);
    const take = (await W.usd.balanceOf(W.thief.address)) - (info.seed ?? 0n);
    const victimLeft = (await W.usd.balanceOf(W.victim.address)) + (await W.vault.convertToAssets(await W.vault.balanceOf(W.victim.address)));
    const row = { name, stolen: take, victimLeft, txs: gas.txs, gas: gas.total, submittedBy: info.by, note: info.note ?? "" };
    await rpc("evm_revert", [snap]);
    return row;
  }

  const pathA = (t) => (async () => {
    await t(W.usd.connect(W.victim).transfer(W.thief.address, await W.usd.balanceOf(W.victim.address)));
    return { by: "thief, signing as the victim" };
  })();

  const pathB = (t) => (async () => {
    const shares = await W.vault.balanceOf(W.victim.address);
    await t(W.vault.connect(W.victim).redeem(shares, W.thief.address, W.victim.address));
    return { by: "thief, signing as the victim" };
  })();

  async function signPermit(token, owner, spender, value, deadline) {
    const domain = { name: await token.name(), version: "1", chainId: W.chainId, verifyingContract: await token.getAddress() };
    const types = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
    const nonce = await token.nonces(owner.address);
    const sig = ethers.Signature.from(await owner.signTypedData(domain, types, { owner: owner.address, spender, value, nonce, deadline }));
    return { v: sig.v, r: sig.r, s: sig.s, deadline };
  }

  const pathC = (t) => (async () => {
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
    // OFF CHAIN, no transaction from the victim's address: two EIP-712 permit signatures, spender = an unrelated relayer account
    const pUsd = await signPermit(W.usd, W.victim, W.relayer.address, WALLET, deadline);
    const pShares = await signPermit(W.vault, W.victim, W.relayer.address, VAULTED, deadline);
    // ON CHAIN, every transaction is sent by the relayer account, not by the victim's address
    await t(W.usd.connect(W.relayer).permit(W.victim.address, W.relayer.address, WALLET, pUsd.deadline, pUsd.v, pUsd.r, pUsd.s));
    await t(W.usd.connect(W.relayer).transferFrom(W.victim.address, W.thief.address, WALLET));
    await t(W.vault.connect(W.relayer).permit(W.victim.address, W.relayer.address, VAULTED, pShares.deadline, pShares.v, pShares.r, pShares.s));
    await t(W.vault.connect(W.relayer).redeem(VAULTED, W.thief.address, W.victim.address));
    return { by: "an unrelated relayer account (the victim's address sends nothing)", note: "two permits (wallet tokens, vault shares)" };
  })();

  const pathD = (t) => (async () => {
    const F = await ethers.getContractFactory("TestToken");
    const worthless = await F.connect(W.thief).deploy("Worthless", "JUNK");
    // prep (thief's own pool, permissionless): a pool USD/JUNK that the thief alone supplies
    await t(W.usd.connect(W.deployer).mint(W.thief.address, SEED_USD)); // the thief's own seed money
    await t(worthless.mint(W.thief.address, 1_000_000n * UNIT));
    await t(W.factory.connect(W.thief).createPool(W.usd.target, worthless.target));
    const pool = await ethers.getContractAt("SwapPool", await W.factory.getPool(...[W.usd.target, worthless.target].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))));
    await t(W.usd.connect(W.thief).approve(pool.target, SEED_USD));
    await t(worthless.connect(W.thief).approve(pool.target, 1_000_000n * UNIT));
    await t(pool.connect(W.thief).addLiquidity(...(BigInt(W.usd.target) < BigInt(worthless.target) ? [SEED_USD, 1_000_000n * UNIT] : [1_000_000n * UNIT, SEED_USD])));
    // THE THEFT: a transaction signed with the victim's key spends the victim's standing router allowance
    const bal = await W.usd.balanceOf(W.victim.address);
    await t(W.router.connect(W.victim).swapExactIn(W.usd.target, worthless.target, bal, 0n, W.victim.address));
    // cash out: the thief is the only LP, so he takes back the seed plus the victim's tokens
    await t(pool.connect(W.thief).removeLiquidity(await pool.lp(W.thief.address), W.thief.address));
    const junk = await worthless.balanceOf(W.victim.address);
    return { by: "thief, signing as the victim (swap) plus the thief's own pool transactions", seed: SEED_USD, note: `victim received ${units(junk)} JUNK; swap tx is the only one needing the key` };
  })();

  it("(a) direct transfer of the wallet balance", async () => {
    const r = await path("(a) transfer wallet balance", pathA);
    expect(r.stolen).to.equal(WALLET);
    results.push(r);
  });
  it("(b) redeem the vault shares to the thief", async () => {
    const r = await path("(b) redeem vault shares", pathB);
    expect(r.stolen).to.equal(VAULTED);
    results.push(r);
  });
  it("(c) off-chain permits, submitted by another account", async () => {
    const r = await path("(c) permit, submitted by another account", pathC);
    expect(r.stolen).to.equal(TOTAL);
    results.push(r);
  });
  it("(d) standing router allowance, swap into a worthless token in the thief's pool", async () => {
    const r = await path("(d) router allowance into thief's pool", pathD);
    expect(r.stolen).to.equal(WALLET);
    results.push(r);
  });

  it("combined: (a) then (b) on one starting state take everything the victim has", async () => {
    const snap = await rpc("evm_snapshot");
    const gas = { total: 0n, txs: 0 };
    const t = async (p) => { const r = await (await p).wait(); gas.total += r.gasUsed; gas.txs += 1; };
    await pathA(t); await pathB(t); // after these two the victim holds nothing, so (c) and (d) have nothing left to take
    const afterAB = await W.usd.balanceOf(W.thief.address);
    const left = (await W.usd.balanceOf(W.victim.address)) + (await W.vault.balanceOf(W.victim.address));
    await rpc("evm_revert", [snap]);
    expect(afterAB).to.equal(TOTAL);
    expect(left).to.equal(0n);
    results.combined = { stolen: afterAB, txs: gas.txs, gas: gas.total };
  });

  after(() => {
    if (results.length !== 4 || !results.combined) return; // a path failed; do not write a partial report
    const pct = (x) => (Number((x * 10000n) / TOTAL) / 100).toFixed(1) + "%";
    const rows = results.map((r) => ({
      Path: r.name, "Stolen (of 6,000)": `${units(r.stolen)}`, Share: pct(r.stolen), "Victim keeps": `${units(r.victimLeft)}`, Txs: `${r.txs}`, "Gas (local EVM)": r.gas.toString(),
    }));
    rows.push({ Path: "TOTAL: (a) then (b) on one state", "Stolen (of 6,000)": `${units(results.combined.stolen)}`, Share: pct(results.combined.stolen), "Victim keeps": "0", Txs: `${results.combined.txs}`, "Gas (local EVM)": results.combined.gas.toString() });
    const cols = Object.keys(rows[0]);
    const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c]).length)));
    const line = (r) => "| " + cols.map((c, i) => String(r[c]).padEnd(w[i])).join(" | ") + " |";
    const table = [line(Object.fromEntries(cols.map((c) => [c, c]))), "|" + w.map((x) => "-".repeat(x + 2)).join("|") + "|", ...rows.map(line)].join("\n");
    console.log("\n" + table + "\n");

    const md = `# Experiment 1: baseline attack, what a stolen ordinary key does to a normal app

Status: measured on the local Hardhat EVM (cancun). No post-quantum code is involved. This is the "before" picture.

## Setup

- Victim: one ordinary secp256k1 key. The thief has that private key and nothing else.
- Victim's holdings, in units of a standard test token (18 decimals): 1,000 in the wallet, 5,000 deposited in an ERC-4626 vault (5,000 shares), and an unlimited ERC-20 allowance to a swap router. Total at risk: 6,000.
- Contracts (\`contracts/baseline\`): \`TestToken\` (OpenZeppelin ERC-20 with EIP-2612 permit), \`Vault\` (OpenZeppelin ERC-4626; the share token also has permit), \`SwapFactory\` / \`SwapPool\` / \`SwapRouter\` (constant product x*y=k, 0.3% fee, permissionless pool creation, router pulls the input token with transferFrom).
- Each path starts from the same state and is rolled back afterwards. The last row runs (a) then (b) on one state, which already empties the victim, so (c) and (d) would find nothing left.

## Results

${table}

- "Stolen" is what the thief ends with in the token, in units, net of his own seed money in path (d).
- "Victim keeps" counts the wallet plus the vault shares at their redemption value.
- Gas is gasUsed summed over the transactions of the path on the local EVM. It is not a Diana measurement. Path (c) can differ by a few units between runs because its signatures depend on block time and so change the number of zero bytes in the calldata. Path (d) includes the thief's pool preparation and cash-out (8 transactions); only the swap needs the victim's key.

## Paths

- (a) The thief signs a plain \`transfer\` as the victim: 1,000.
- (b) The thief signs \`redeem(shares, thief, victim)\` as the victim: 5,000. The vault does not distinguish the owner's own key from the thief.
- (c) The thief signs two EIP-2612 permits off chain (wallet tokens, vault shares) naming an unrelated relayer account as spender. The relayer submits the permits, then \`transferFrom\` and \`redeem(.., owner = victim)\`. The victim's address sends no transaction: 6,000. The brief states that QoreChain transaction windows apply to transactions sent by the key; whether and how a window would see this path is not tested here, because windows are not modelled on the local EVM. The point measured is that nothing inside the token or vault contracts stops it.
- (d) Anyone can create a pool for any pair. The thief creates USD/JUNK, supplies it alone, then signs one router swap as the victim using the standing allowance. The victim's 1,000 go into the thief's pool and the victim receives JUNK; the thief removes his liquidity and takes the USD: 1,000 net. The vault shares are not reachable by this path without first redeeming them.

## Reading the result

For this victim, every path is bounded only by what the key's owner holds, and the paths together take everything: 6,000 of 6,000 ((a) then (b) in sequence, or (c) alone). Nothing in the baseline contracts limits the amount, the recipient or the time.

## Reproduce

\`\`\`
npm install --legacy-peer-deps
npm run experiment:baseline
\`\`\`

(equivalent: \`npx hardhat test test/experiments/baseline-drain.test.js\`). The command prints the table above and rewrites this file.
`;
    fs.writeFileSync(nodePath.join(__dirname, "..", "..", "docs", "EXPERIMENT_BASELINE.md"), md);
  });
});
