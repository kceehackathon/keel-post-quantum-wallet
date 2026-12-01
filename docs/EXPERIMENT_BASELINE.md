# Experiment 1: baseline attack, what a stolen ordinary key does to a normal app

Status: measured on the local Hardhat EVM (cancun). No post-quantum code is involved. This is the "before" picture.

## Setup

- Victim: one ordinary secp256k1 key. The thief has that private key and nothing else.
- Victim's holdings, in units of a standard test token (18 decimals): 1,000 in the wallet, 5,000 deposited in an ERC-4626 vault (5,000 shares), and an unlimited ERC-20 allowance to a swap router. Total at risk: 6,000.
- Contracts (`contracts/baseline`): `TestToken` (OpenZeppelin ERC-20 with EIP-2612 permit), `Vault` (OpenZeppelin ERC-4626; the share token also has permit), `SwapFactory` / `SwapPool` / `SwapRouter` (constant product x*y=k, 0.3% fee, permissionless pool creation, router pulls the input token with transferFrom).
- Each path starts from the same state and is rolled back afterwards. The last row runs (a) then (b) on one state, which already empties the victim, so (c) and (d) would find nothing left.

## Results

| Path                                     | Stolen (of 6,000) | Share  | Victim keeps | Txs | Gas (local EVM) |
|------------------------------------------|-------------------|--------|--------------|-----|-----------------|
| (a) transfer wallet balance              | 1000              | 16.7%  | 5000         | 1   | 46803           |
| (b) redeem vault shares                  | 5000              | 83.3%  | 1000         | 1   | 58354           |
| (c) permit, submitted by another account | 6000              | 100.0% | 0            | 4   | 246610          |
| (d) router allowance into thief's pool   | 1000              | 16.7%  | 5000         | 8   | 1175586         |
| TOTAL: (a) then (b) on one state         | 6000              | 100.0% | 0            | 2   | 91327           |

- "Stolen" is what the thief ends with in the token, in units, net of his own seed money in path (d).
- "Victim keeps" counts the wallet plus the vault shares at their redemption value.
- Gas is gasUsed summed over the transactions of the path on the local EVM. It is not a Diana measurement. Path (c) can differ by a few units between runs because its signatures depend on block time and so change the number of zero bytes in the calldata. Path (d) includes the thief's pool preparation and cash-out (8 transactions); only the swap needs the victim's key.

## Paths

- (a) The thief signs a plain `transfer` as the victim: 1,000.
- (b) The thief signs `redeem(shares, thief, victim)` as the victim: 5,000. The vault does not distinguish the owner's own key from the thief.
- (c) The thief signs two EIP-2612 permits off chain (wallet tokens, vault shares) naming an unrelated relayer account as spender. The relayer submits the permits, then `transferFrom` and `redeem(.., owner = victim)`. The victim's address sends no transaction: 6,000. The brief states that QoreChain transaction windows apply to transactions sent by the key; whether and how a window would see this path is not tested here, because windows are not modelled on the local EVM. The point measured is that nothing inside the token or vault contracts stops it.
- (d) Anyone can create a pool for any pair. The thief creates USD/JUNK, supplies it alone, then signs one router swap as the victim using the standing allowance. The victim's 1,000 go into the thief's pool and the victim receives JUNK; the thief removes his liquidity and takes the USD: 1,000 net. The vault shares are not reachable by this path without first redeeming them.

## Reading the result

For this victim, every path is bounded only by what the key's owner holds, and the paths together take everything: 6,000 of 6,000 ((a) then (b) in sequence, or (c) alone). Nothing in the baseline contracts limits the amount, the recipient or the time.

## Reproduce

```
npm install --legacy-peer-deps
npm run experiment:baseline
```

(equivalent: `npx hardhat test test/experiments/baseline-drain.test.js`). The command prints the table above and rewrites this file.
