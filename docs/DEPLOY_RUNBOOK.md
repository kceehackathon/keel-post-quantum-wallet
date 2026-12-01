# Deploying to QoreChain Diana (testnet): runbook

Status of sections 0 to 6 on 2026-11-28 (Diana head about block 10,920,200). Labels: **MEASURED** (run by us, read-only, block or output given), **DOCUMENTED** (URL), **ASSUMED**.
Update after the live gates (2026-11-28, heights 10,923,370–10,924,660): the dev account is funded and registered, and U1–U5 are now MEASURED. See `docs/LIVE_GATES.md` and section 6. Sections 1–5 below were written before any tx was sent; where a live gate changed a statement, the change is marked "(LIVE_GATES)".

## 0. Short version

```sh
node scripts/dev-account.mjs                    # once: creates .env.local (git-ignored) and prints qor1/0x
# fund qor16cjld0dve8x85xu555s6wtayj8z6fdvmadjsj5 at dashboard.qorechain.io/faucet (sign-in, 100 QOR / 24 h)
node scripts/diana-setup.mjs all                # register ML-DSA-87 key (classical, with proof of possession), open an unscoped window
node scripts/diana-deploy.mjs TestToken --args '["Keel Test","KEEL"]'   # or any artifact name; --dry-run works without funds
npx hardhat run scripts/<your-deploy>.js --network diana                # Hardhat works too, inside the same window
```

Dev account (Diana testnet only, created 2026-11-28, secrets in `.env.local` only):

| | |
|---|---|
| EVM | `0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b` |
| native | `qor16cjld0dve8x85xu555s6wtayj8z6fdvmadjsj5` |
| balance | 0 (MEASURED: bank `[]`, EVM 0 wei, auth account not on chain) |

## 1. Can third parties deploy on Diana? Yes.

`GET https://api-testnet.qore.host/cosmos/evm/vm/v1/params` returns `access_control.create.access_type = ACCESS_TYPE_PERMISSIONLESS` and the same for `call`, with empty allow-lists (MEASURED, 2026-11-28 ~16:24 UTC). Active static precompiles: `0x…0901`, `0x…0C01`, `0x…0a01`, `0x…0a02`.

Third-party contracts, checked with `eth_getCode` at latest and a binary search of `eth_getCode` over history for the creation block, then the creation tx and receipt (MEASURED, head 10,919,538):

| Contract (team) | Address | Runtime bytes | Created (block, UTC) | Creation tx | Deployer | gasUsed |
|---|---|---|---|---|---|---|
| PocketRouter (Pocket Drop) | 0xe0a2679ae760a843880489c8cf8da15c00559a88 | 2,162 | 10,761,520, 2026-11-26 01:51:30 | 0x10f37198…f655 | 0x392f50b1…f116 | 523,903 |
| PocketFactory (Pocket Drop) | 0x8aa57c26fb2ce4389c7732ab7876265dbb9e5278 | 1,380 | 10,761,513, 2026-11-26 01:51:20 | 0x075fa33c…92a8 | 0x392f50b1…f116 | 356,580 |
| PocketDrop (Pocket Drop) | 0xf0103854937897d6d117f947046d53fbc66a2639 | 9,947 | 10,761,515, 2026-11-26 01:51:23 | 0x906c1064…23aa | 0x392f50b1…f116 | 2,229,742 |
| DropPool (Pocket Drop) | 0xab3ac2fedb07c1e419ea86f41d49d417dd10dbf9 | 7,208 | 10,761,519, 2026-11-26 01:51:29 | 0x6abe2007…5dfe | 0x392f50b1…f116 | 1,636,598 |
| PQPermit (pq-permit) | 0x851a2704f0c9fc282ca1f2e28353f46e3c04a27a | 11,008 | 10,458,767, 2026-11-20 22:47:11 | 0x9f31c480…b518 | 0x1d715639…92c9 | 2,421,010 |
| RivetRegistry v1 (Rivet) | 0x2afd0bfb2cae5b1f3d0a96265f7b314cb514205c | 6,147 | 10,507,055, 2026-11-21 17:57:58 | 0x5789bbe1…ec3a | 0x5a3b5c03…403f | 1,382,412 |
| RivetRegistry v2 (Rivet) | 0xbff74b159e7b5988c8a0030c817363074322acd4 | 6,278 | 10,674,964, 2026-11-24 15:33:30 | 0xbc95d9e4…0d4e | 0x5a3b5c03…403f | 1,410,707 |

Addresses come from https://build.qorechain.io/p/pocket-drop, the pq-permit TESTNET_RUN.md and Rivet DEPLOYMENTS.md (DOCUMENTED). All creation receipts have `status 0x1`. Pocket Drop used legacy type-0 txs with EIP-155 chain id 9800; pq-permit and Rivet used type-2 txs (MEASURED).

Deploy inside a window: the pq-permit deployer's window was opened at block 10,457,530, unscoped (`allowed_targets: []`), 60 txs max, 19 used. PQPermit was created at 10,458,767, inside that window (MEASURED via `/qorechain/pqc/v1/evm_window/qor1r4c4…dqx`).

Limits and EVM features (MEASURED unless marked otherwise):

| Item | Value |
|---|---|
| Block gas limit | 500,000,000 (`eth_getBlockByNumber`) |
| Per-tx gas cap | 30,000,000 (`/qorechain/pqc/v1/evm_limits`; DOCUMENTED too) |
| `precompile_input_max_bytes` | 16,384 (same endpoint). Our earlier `eth_call`s with up to 48 KiB passed, so ASSUMED this applies to the tx path: keep pqcVerify input (7.2 KB key+sig plus the message) under 16 KiB |
| Contract code size | EIP-170 enforced: returning 24,576 B estimates fine (4,971,731 gas), 24,577 B gives `max code size exceeded` |
| Initcode size | 49,153 B initcode still estimates (EIP-3860 not enforced by `eth_estimateGas`; the tx path was not tested) |
| PUSH0, MCOPY, TSTORE/TLOAD | all work (init-code `eth_call` returned 0x2a for each); deployed contracts of others contain PUSH0 and MCOPY. `evmVersion: cancun` is fine |
| CHAINID / BASEFEE / GASLIMIT | 0x2648 / 100 gwei / 500,000,000 |
| PREVRANDAO | constant `0xff…ff`. Never use it for randomness |
| BLOBBASEFEE | known to crash the RPC (prior note); don't use |
| Gas price | `eth_gasPrice` 112.5 gwei, base fee 100 gwei; ethers `maxFeePerGas` 212.5 gwei |
| Block time | 1.433 s average over the last 1,000 blocks (so 17,280 blocks ≈ 6.9 h) |
| Billed gas | gasUsed/gasLimit was 0.833 on the three Pocket Drop deploys, 0.807 on PQPermit and 1.000 on Rivet (whose limits were the estimates). Set gasLimit ≈ estimate × 1.15 (the deploy script does this). **(LIVE_GATES W7) Billed = max(gasUsed, ⌊gasLimit/2⌋)**, measured exactly three times (e.g. 220,432 of 440,865; a revert billed 250,000 of 500,000). For calls through `QorePQC`, `eth_estimateGas` is about 1.6× the real use (its 260k `MIN_GAS` pre-check), so use gasLimit = estimate there. The EIP-7623 floor is not active |
| `eth_estimateGas` | works from an unfunded, unregistered address with no window (TestToken: 948,419). Window admission is not checked in estimation |

## 2. End-to-end procedure for a fresh account

### 2.1 Key type and addresses

The account key is **eth_secp256k1**: `0x = keccak256(uncompressed_pubkey[1:])[12:]` and `qor1… = bech32("qor", same 20 bytes)`. It is one account and one balance, and the **Cosmos sequence equals the EVM nonce**.

Proof (MEASURED): for 3 live accounts we read the on-chain pubkey from `/cosmos/auth/v1beta1/accounts/{qor1}`. Its type was `/cosmos.evm.crypto.v1.ethsecp256k1.PubKey`, and keccak of that pubkey reproduced the 0x address exactly. The Cosmos derivation `ripemd160(sha256(pubkey))` gave a different qor1 each time. The account sequence equalled `eth_getTransactionCount`.

| 0x | qor1 (same 20 bytes) | keccak(pubkey) == 0x | ripemd(sha256) qor1 | sequence / EVM nonce |
|---|---|---|---|---|
| 0x392f…f116 | qor18yh4pvv4t2p8gk9ryqs9uxdv7lrxfugkaksdhq | yes | qor10ctm0had…8a3 (differs) | 410 / 410 |
| 0x1d71…92c9 | qor1r4c4vwg56wxjtveevtkr9k5lhrml9ykf6a2dqx | yes | qor109fr0v4r…ysy (differs) | 85 / 85 |
| 0x5a3b…403f | qor1tga4cqmqpnlkvpv8k8ry7cvsjareyspla69l6y | yes | qor155s427q2…gxv (differs) | 14 / 14 |

DOCUMENTED: "The EVM lane and the window work only with an eth_secp256k1 key (coin type 60)", and a coin-118 key "cannot sign for its EVM address" (https://docs.qorechain.io/developer-guide/evm-development).

The ML-DSA-87 key must come from an **independent** secret, not from the classical key (DOCUMENTED, @qorechain/sdk 0.14.0 README "PQC key of a seed-derived account"). `dev-account.mjs` stores two random 32-byte values: `DIANA_PRIVATE_KEY` and `DIANA_MLDSA_SEED` (the ML-DSA-87 keygen seed).

### 2.2 Fund

Faucet: "paste the qor1 address into the faucet", "Once every 24 hours per account" (DOCUMENTED, https://build.qorechain.io/faq). It lives at dashboard.qorechain.io/faucet, needs sign-in, and gives 100 QOR per 24 h (DOCUMENTED, https://github.com/qorechain/build-before-qday README). The faucet creates the auth account, which the next step needs as fee payer: simulating our registration before funding fails with `fee payer address … does not exist` (MEASURED).

### 2.3 Register the ML-DSA-87 key: the account's first tx, classical-only

- Message `/qorechain.pqc.v1.MsgRegisterPQCKeyV2` has fields `{1 sender: qor1, 2 public_key: 2592 B, 3 algorithm_id: 1, 4 ecdsa_pubkey: 33-byte compressed key (optional; must belong to sender), 5 key_type: "hybrid", 6 proof_of_possession}`. The proof is an ML-DSA-87 signature (deterministic, empty context) over the UTF-8 text `qorechain-pqc-pop-v1|qorechain-diana|1|<qor1>|<hex pubkey>`. Source: the @qorechain/sdk 0.14.0 encoder and `proofOfPossessionSignBytes`.
- Tx: SIGN_MODE_DIRECT. The signer info pubkey is `/cosmos.evm.crypto.v1.ethsecp256k1.PubKey` (33 B). The classical signature is secp256k1 over **keccak256(SignDoc)**, as 64-byte r‖s. There is no PQC extension: the first registration is bootstrap-exempt. Sources: @qorechain/wallet-adapter 0.6.0 `signClassicalEth`, and the docs: "this one transaction is exempt from the hybrid requirement".
- Fee: the docs give `--gas 600000 --fees 60000uqor` (0.1 uqor/gas; the chain `min_gas_price` is 0.1, MEASURED). Our script simulates, uses max(600k, 1.3 × simulated) and pays 0.15 uqor/gas, about 0.09 QOR.
- Our 7,542-byte registration tx decodes on the node: simulate got as far as the fee-payer check (98,859 gas). Random bytes fail at `tx parse error` (MEASURED).

### 2.4 Open the EVM window: hybrid-signed Cosmos tx

- Message `/qorechain.pqc.v1.MsgOpenEVMWindow` has fields `{1 sender, 2 blocks (1..17280), 3 max_txs (1..1000), 4 max_value (uqor decimal string), 5 native_only, 6 allowed_targets[] (lowercase 0x, ≤16), 7 validators[], 8 staking_validators[], 9 ibc_receivers[]}` (wallet-adapter 0.6.0 `openEvmWindowMsg`). `max_value` must cover **value + gasLimit × maxFeePerGas** of every admitted tx, with wei→uqor rounded up (DOCUMENTED, adapter README).
- Hybrid signature, v2 sign-bytes (Diana: `pqc-sign-bytes-v2` enabled, MEASURED via `/qorechain/pqc/v1/protocol_features`):
  `"qorechain-pqc-hybrid-v2" ‖ BE64(len chainId) ‖ "qorechain-diana" ‖ BE32(len B0) ‖ B0 ‖ BE32(len A) ‖ A`, where B0 = TxBody **without** the extension and A = AuthInfo bytes. The ML-DSA-87 signature (deterministic, empty context) goes in `TxBody.extension_options` (field 1023) as `Any{/qorechain.pqc.v1.PQCHybridSignature, {1: 1, 2: sig}}`. The eth_secp256k1 key then signs keccak256(SignDoc) over the body **with** the extension.
- Fee: the docs example uses `--gas 400000 --fees 40000uqor`; the script simulates.
- Opening advances the sequence, which is also the EVM nonce. Read the nonce after the window lands (DOCUMENTED; the deploy script uses `pending` after checking the window).
- Default in `diana-setup.mjs`: 2,400 blocks (~57 min), 10 txs, 10,000,000 uqor (10 QOR). One TestToken deploy consumes at most 233,895 uqor of window value (MEASURED dry-run).

Encoder check (MEASURED): `scripts/lib/qore-cosmos.mjs` is byte-identical to the official @qorechain/wallet-adapter 0.6.0 and @qorechain/sdk 0.14.0 for the address, both window messages (with and without targets), MsgRegisterPQCKeyV2, the proof of possession (which the SDK's verifier accepts), the full classical registration TxRaw, and the full hybrid window TxRaw. The official resolver picked `v2` for Diana. The check used a throwaway key, with the official packages installed in an isolated scratch folder; they are not in this repo.

### 2.5 Deploy

- `node scripts/diana-deploy.mjs <Name> [--args JSON]` uses ethers v6 directly. It refuses any chain id other than 9800, checks the key, checks that the window is live, unscoped and large enough, reads the nonce afterwards, and prints address, tx, gasUsed and fee.
- Hardhat: `networks.diana` (url, chainId 9800, key from `.env.local`) is in `hardhat.config.js`. MEASURED: `hre.ethers.getSigners()` returns the dev address on chain 9800, and `estimateGas` for TestToken = 948,419.
- **Contract creation and windows:** an unscoped window admits creation, and deploys count as window txs. A window with `allowed_targets` refuses contract creation, and `native_only` refuses it too (DOCUMENTED, docs EVM development). So: deploy in an unscoped window, then open a scoped one listing the Keel contracts for the demo.
- **Internal calls from an allowed target:** targets are matched on the **tx recipient**: "Only transactions whose recipient is one of the listed 20-byte addresses" and "a listed contract can move whatever its code and existing approvals allow" (DOCUMENTED). Nothing says internal calls are checked. A Pocket Drop claim tx `0xeb1c8529…0190` (to PocketRouter, which has no precompile reference, 4,868 B calldata carrying an ML-DSA signature, gasUsed 290,626, status 1, block 10,762,209) shows that a window-admitted tx reaches other contracts and the PQC verifier underneath (MEASURED tx; the internal call path is inferred, because `debug_traceTransaction` is not served). From v3.2.8 "standard precompile methods are refused through a window unless a list admits them" (DOCUMENTED, adapter README). We ASSUME that means staking, distribution and bank, not 0xa01/0xa02. **(LIVE_GATES W4, MEASURED) Settled.** With `allowed_targets = [A]`, a tx to A that internally calls an unlisted contract, the token, pqcKeyStatus and pqcVerify, CREATEs, or sends native value to an unlisted EOA is admitted and succeeds. Direct txs to B, to the token, to an EOA or to 0x…0a01, and contract creation, are refused. Only the tx recipient is checked.

## 3. Browser path

What the official stack can and cannot do (DOCUMENTED, from the package sources and READMEs):
- **QoreX** (`window.qorex.native.signAndBroadcast`) *refuses* `MsgRegisterPQCKey*`, `MsgOpenEVMWindow` and `MsgCloseEVMWindow` from a dApp: "the user manages them from QoreX" (@qorechain/wallet-adapter 0.6.0 `QOREX_REFUSED_TYPE_URLS`). QoreX's EIP-1193 provider answers only `eth_chainId`, `eth_accounts`, `eth_requestAccounts` and `wallet_switchEthereumChain`: "Signing methods are not supported yet" (@qorechain/qorex-types 0.1.0 README). QoreX cannot send our EVM txs today.
- **Keplr/Leap** via the adapter's `QoreChainSigner`: `qoreChainInfo()` declares `coinType: 118`, which gives a Cosmos-derived account that cannot act on the EVM lane. The page would also have to hold the ML-DSA key. Not useful for an EVM dApp.
- **MetaMask** can sign EVM txs inside a window, but not the Cosmos-lane messages, which need a raw secp256k1 signature over keccak256(SignDoc). ASSUMED (not tested): there is no EIP-712/amino route for these, and the ML-DSA half would still have to be computed in the page.
- **CORS (MEASURED, 2026-11-28):** `https://evm-testnet.qore.host` answers preflight with `access-control-allow-origin: *`. `https://api-testnet.qore.host` (LCD) returns **501 to OPTIONS and no ACAO header** on GET. `https://rpc-testnet.qore.host` (CometBFT) returns 200 to OPTIONS but **no ACAO header**. A page on another origin can therefore call the EVM RPC directly, but cannot read LCD or CometBFT responses.

**Simplest approach that works: an in-page Keel account.**
1. The page generates two independent secrets with `crypto.getRandomValues`: an eth_secp256k1 key and a 32-byte ML-DSA seed. It shows the ML-DSA secret once as a recovery code, and keeps both encrypted in IndexedDB.
2. The page imports `scripts/lib/qore-cosmos.mjs`, which is browser-safe (only ethers and @noble/post-quantum, no Node built-ins). It builds and signs register and window locally, and sets `REST` to a same-origin proxy path such as `/lcd`. That proxy is a Vite `server.proxy` in development or a Vercel/Netlify rewrite to `https://api-testnet.qore.host`, with no server code.
3. EVM txs are signed by an ethers `Wallet` from the same key and sent straight to `https://evm-testnet.qore.host`.
4. Funding is the only manual step: the user pastes the qor1 into the faucet.

**Fallback: relayer.** Users keep only an in-page ML-DSA-87 key and sign Keel actions off-chain. One app account (registered, with a window scoped by `allowed_targets` to the Keel contracts) submits them, and the contracts check the signature with `pqcVerify`. The user needs no QoreChain account, faucet or window, and the scoped window keeps the relayer's ECDSA key from touching anything else.

(A QoreX-based path, where the user opens the window in the QoreX UI and the dApp sends ordinary Cosmos messages, becomes viable only when QoreX gains EVM signing. Whether QoreX's own UI can open windows was not confirmed.)

## 4. Tooling

| Item | Fact | Label |
|---|---|---|
| npm | @qorechain/sdk 0.14.0, @qorechain/evm 0.14.0, @qorechain/pqc 0.2.3, @qorechain/wallet-adapter 0.6.0, @qorechain/qore-cli 0.1.1, @qorechain/mcp 0.1.1, @qorechain/qoreseal 0.1.0, @qorechain/qorescan 0.1.0, @qorechain/qorex-types 0.1.0, @qorechain/qorex-rainbowkit 0.1.0, create-qorechain-dapp 0.14.0 | MEASURED (`npm view`, 2026-11-28) |
| CLI | `qorechaind tx pqc register-key-v2`, `open-evm-window <blocks> <max-txs> <max-value> --generate-only`, then `qorechaind tx pqc cosign` | DOCUMENTED (docs EVM development) |
| Faucet | dashboard.qorechain.io/faucet, sign-in, 100 QOR per 24 h per account; fUSD/fETH/fBTC come with the same claim | DOCUMENTED (build-before-qday README; build.qorechain.io/faq) |
| Explorer | explore.qore.network, switched to Testnet. "The explorer has no source verification and no Etherscan-compatible API" | DOCUMENTED (FAQ) |
| "Verified" usage | "Kits: the package appears by name in a dependency file in your repo". "Features: proven by transactions from the qor1 addresses on your project". "Every qor1 address on your project page plus your linked QoreX address". Contracts: "reads the deployment receipt, fetches the contract's runtime code and looks for the address of a PQC precompile in it" | DOCUMENTED (https://build.qorechain.io/faq) |

What this means for "Verified":
- List `qor16cjld0dve8x85xu555s6wtayj8z6fdvmadjsj5` on the project page.
- Put at least one `@qorechain/*` package in `package.json`. This repo has none today.
- The register (with proof of possession) and window (scoped and unscoped) txs from that address should prove "PQC key registration with proof of possession", "EVM window (incl. scoped)" and "Hybrid ML-DSA-87 transactions" (ASSUMED until the check runs).

## 5. Risks

1. **The precompile-in-bytecode check may miss solc's short form.** Rivet, PQPermit, PocketDrop and DropPool embed the precompiles only as `PUSH2 0x0a01` / `PUSH2 0x0a02`, never the 20-byte form (MEASURED: our own artifacts look the same). Rivet's and Pocket Drop's pages still show "Solidity PQC signature check: Declared", not Verified (DOCUMENTED). Possible mitigation (ASSUMED): hold the address in an `immutable`, so the runtime code carries the zero-padded 32-byte word `…0000000a01`. Also make sure the deployer qor1 is on the project page.
2. **CORS** blocks LCD and CometBFT from a page: plan for a same-origin rewrite (section 3).
3. **The faucet needs a human sign-in.** Nothing can be done on chain until the user funds the account.
4. **Nonce trap:** opening a window advances the EVM nonce. Rotating or re-registering the key closes the window (DOCUMENTED).
5. **Scoped windows refuse creation.** Deploy first, then scope.
6. **Window value counts the maximum fee**, not the fee actually paid, so size `--value` from gasLimit × maxFeePerGas.
7. Public endpoints are rate-limited per IP (DOCUMENTED, SDK README). The gateway returned HTTP 403 above about 64 KB of calldata (prior probe).
8. `precompile_input_max_bytes = 16384` may cap pqcVerify messages in txs at about 9 KB (ASSUMED). (LIVE_GATES W7: 8,452-byte calldata with a 1,000-byte message verifies in a tx.)
9. Deadline: 2 Dec 2026 23:59 UTC, and the repo must be public by then (DOCUMENTED).
10. (LIVE_GATES W6) `pqc` code 27 ("window exhausted") is also returned for "recipient not listed", "creation in a scoped window" and "value over". Over EVM JSON-RPC there is only -32000 plus text, so read the text. `/simulate` does not check the hybrid signature: it passes txs that CheckTx refuses with 20/21.
11. (LIVE_GATES W5) A signed EVM tx is not bound to the window it was signed in: one signed before a close, with a later nonce, executed after the next open.
12. (LIVE_GATES W9) Opening a window always replaces the current one (fresh counters and scope).
13. (LIVE_GATES W1/W2) An unregistered account can do nothing except register (`pqc` 8, "classical fallback is disabled"), and registration is classical-only. Whoever holds a fresh account's classical key before registration lands can register their own ML-DSA key, so register first.
14. (LIVE_GATES W7) Risk 1 mitigation MEASURED: with `immutable` addresses, the on-chain runtime code contains both full 20-byte addresses. Whether the organiser then shows "Verified" is still U7.

## 6. Not yet confirmed (needs funds), with the command that confirms each

| # | Unconfirmed | Command |
|---|---|---|
| U1 | **MEASURED**: commits (dev: tx D55C84F0…F6733C, h 10,923,370, gas 299,314; victim: B0185FA8…A703, h 10,923,818, gas 299,281, fee 58,370 uqor) | `node scripts/diana-setup.mjs register`, then `status` (expect `possession_proven: true`, `pqcKeyMatchesLocal: true`) |
| U2 | **MEASURED**: accepted (ACE696FE…A4B52A, h 10,923,377); about 187–190k gas, about 0.037 QOR per open | `node scripts/diana-setup.mjs window` |
| U3 | **MEASURED**: TestToken 0x1B2D…0146, gasUsed 948,419 = the estimate | `node scripts/diana-deploy.mjs TestToken --args '["Keel Test","KEEL"]'` |
| U4 | **MEASURED** (LIVE_GATES W4): refused, `the window admits listed recipients only, not contract creation` | `node scripts/live/w4-scoped-window-internal-calls.mjs` |
| U5 | **MEASURED** (LIVE_GATES W4): yes, internal calls, both precompiles and internal CREATE all succeed | `node scripts/live/w4-scoped-window-internal-calls.mjs` |
| U6 | Hardhat `deploy` through the window | `npx hardhat console --network diana`, then `await ethers.deployContract("TestToken", ["Keel Test","KEEL"])` |
| U7 | Our deployment shows as Verified on build.qorechain.io | press "Check again" on the project page after listing the qor1 |

Probe scripts and raw outputs for this runbook are in the session scratchpad. None of them sent a transaction.

## 7. Full deployment (M4): one resumable run for the whole system

Status 2026-11-30. This procedure was run on Diana as `diana-m4`: 60 transactions, 41,308,167 gas, sealed (`deployments/diana-m4.json`, `deployments/diana-m4.journal.json`, `docs/LIVE_DEPLOYMENT.md` "Full deployment `diana-m4`"). It is also tested locally (`test/app/deploy/deploy.test.js`, `test/app/deploy/sealed.test.js`). The M1-only script is still available as `--m1`; its deployments `diana-m1` and `diana-m1b` are history.

### 7.1 Commands

```sh
# local, in process (no network, no QOR); writes deployments/local.json and local.journal.json; ends with the seal
KEEL_SEED_LIQUIDITY=1 npx hardhat run scripts/deploy/index.js          # or npm run deploy:local (without first liquidity)
# dry run for Diana: every step with its gas, total QOR at the live gas price, largest single tx; sends nothing.
# The seal is listed as the last line.
KEEL_ENV_FILE=<absolute path of the env file> node scripts/deploy/index.js --network diana --name diana-m4 --dry-run
# Diana (resumable: run the same command again after any failure). Each run ends with KeelLedger.seal().
KEEL_ENV_FILE=... node scripts/deploy/index.js --network diana --name diana-m4 --open-window --seed-liquidity   # then WAIT 30 minutes
```

There are no governance inputs: `KEEL_ADMIN_MEMBERS`, `KEEL_REPORTERS` and `--handover` were removed with AdminQuorum and PriceBrake, and the script refuses to start if one of them is given. `--seed-liquidity` may also be run later, on its own, after the seal: first liquidity needs no special power (the deployer acts as an ordinary Keel account). A fresh name per deployment (`diana-m4`, then `diana-m4b`...), as before (D52).

### 7.2 Step order (journal ids)

`deploy.fUSD`, `deploy.fETH` (18 decimals), `deploy.fBTC` (8) (test tokens, unless `KEEL_FUSD` / `KEEL_FETH` / `KEEL_FBTC`); `deploy.KeelParams`, `KeelLedger`, `KeelRender`, `KeelPolicy`, `WQOR`, `DepositBoxFactory`, `KeelPools`, `KeelCredit`; `deploy.ClaimDesk` at nonce n and `deploy.KeelAccounts` at n + 1 (its constructor creates `KeelAccountsExt`); `deploy.KeelLens`; `wire.ledger`, `wire.policy`, `wire.pools`, `wire.credit` (KeelParams has no wiring: every parameter is a constant in it); per asset `mint` / `seed` / `list` (fUSD, fETH, fBTC); `list.pool.fETH`, `list.pool.fBTC`; fUSD reserve seed and `reserve.sweep`; read-back; manifest. Then, only with the flag, the `seed.*` steps (`seed.open`, `seed.mint.*`, `seed.flush.*`, `seed.add.<asset>`, `seed.poke.<asset>`). LAST, always: `seal.ledger` and the on-chain seal checks.

### 7.3 Inputs (formats)

- First-liquidity depth in whole units: `KEEL_SEED_FETH="30:90000"` (default, the design depth of `fixture_m3.js`) and `KEEL_SEED_FBTC="1:90000"` (token units : fUSD units; `0:0` skips a pool). The test fUSD faucet is capped at 10,000 per call, so 180,000 fUSD is 18 mint txs.
- Nothing else: there is no admin member, no reporter and no handover to configure.

### 7.4 The seal, first liquidity and the warm-up

- `seal.ledger` is `KeelLedger.seal()`, a one-shot that only the deployer can call and only once every module is wired (`NotWired` otherwise). It is the last transaction of every run (on a resumed run it is found done on chain and not sent again). Right after it the script checks on chain, by `eth_call` from the deployer address, that `isSealed()` is true and that every entry point the deployer ever had reverts: `listMarket` and `listPool` with `Sealed`, a second `seal` with `Sealed`, and each of the four `wire` functions with `AlreadyWired`. The checks are recorded in the journal (`sealChecks`); a failure stops the run.
- After the seal no address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either (FORMAL_SAFETY C6, C10). The full deployment lists three markets (fUSD, fETH, fBTC) and two pools; the launch slots it leaves unused (WQOR's market, a third pool) can never be filled.
- `--seed-liquidity` uses the deployer's own Keel account: `open` and the first `addLiquidity` of each pool are signed with the deployer's registered ML-DSA key (the Approver's role), `KeelCredit.pokeCeiling` follows each first mint, and the script prints when swaps become usable (pool born + 30 minutes) and what the keepers must do: `KeelPools.poke` hourly, `pokeCeiling` at least daily; borrowing needs the ceiling ratchet, which builds over about a day (the local smoke flow warms 26 hours, as `fixture_m3.js` does).
- The manifest `deployments/<name>.json` carries every address, `constructorArgs`, `txHashes`, `gas` (per step, total, largest tx), `sealed` (whether the deployment is sealed, and the seal transaction), `stages` and `windowTargets`.
- `windowTargets` is `[KeelAccounts, ClaimDesk]`: every user action is a tx to one of the two, and only the tx recipient is checked (LIVE_GATES W4). Pools, credit and the extension are not targets.

### 7.5 Gas rules the script follows

- Limit = estimate x 1.10 (x 1.05 for strong-key paths, whose estimate the RPC inflates). Billing is max(gasUsed, gasLimit / 2).
- `eth_estimateGas` / `eth_call` stop at 5,000,000 gas on the Diana RPC. A step whose computed bound is above 4,500,000 is NOT estimated: its limit is `ceil(bound x 1.10)` with bound = 21,000 + 32,000 + calldata gas + 200 x runtime bytes (+ 32,000 + 200 x the runtime bytes of every contract its constructor creates, + an allowance for the constructor body). Locally (after the admin deletion, 2026-11-30): KeelPools 5.21M used, KeelCredit 4.90M, KeelAccounts 7.19M (it also creates KeelAccountsExt; M1's was 5.26M). The local test runs with the cap switched on and checks every limit is at least the use and below 1.2 x it.
- Runtime code limit 24,576: KeelPools 23,859 and KeelCredit 22,734 fit (before the admin deletion 24,287 and 23,241); the script refuses an artifact above it.

### 7.6 Local measurement (in-process, 2026-11-29)

Before the admin deletion: 65 txs with both stages, 52,140,669 gas. After it (2026-11-30, `deployments/local.journal.json`): 60 txs with first liquidity and the seal, 41,494,872 gas (the seal itself 50,547), largest tx KeelAccounts. At 112.5 gwei that is about 5.87 QOR; the window value cap is about 12.9 QOR (a cap, not spent). The dry run prints the live figure.
