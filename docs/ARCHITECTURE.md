# Keel architecture

## Current state

What exists today, in short. Everything after this section is the original design text.

- **Deployed:** `diana-m4` on the QoreChain Diana testnet, sealed on 2026-11-30 ([LIVE_DEPLOYMENT.md](LIVE_DEPLOYMENT.md)). Contracts: `KeelAccounts` (with `KeelAccountsExt`), `KeelPolicy`, `KeelLedger`, `KeelRender`, `KeelParams`, `KeelPools`, `KeelCredit`, `ClaimDesk`, `DepositBox` and its factory, `KeelLens`, `WQOR` and the test tokens.
- **No admin and no pause.** `KeelParams` holds constants only. `KeelLedger.seal()` ran as the last deployment step; after it no address, the deployer included, can list assets, wire modules or change a parameter.
- **Deleted after this text was written** ([FORMAL_SAFETY.md](FORMAL_SAFETY.md) section 0.0): `AdminQuorum` and the price brake (`PriceBrake`, `BrakeBudget`; C6, C10), the `Tripwire` and `sheetExit` (C3), liquidator mode A (C2). Where the text below still describes them, it is marked struck or as history.
- **Designed, not built:** guardians, key adoption, sealed memos, requests, the auto-protect agent, `KeelMover7702`, the off-chain services other than the keeper and faucet scripts in `scripts/keeper/`. Interfaces for some of them exist in `contracts/app/interfaces/`.
- **Test names** in the tables below (for example `thief.both.first24h_le_1110`) are the names the design planned. The tests that exist are under `test/`; [AUDIT.md](AUDIT.md) and [FORMAL_SAFETY.md](FORMAL_SAFETY.md) quote their real names.
- Where this file and the contracts differ, the contracts win.

## About the rest of this document

Written on 28 Nov 2026, before the contracts were built, and amended since (see "Amendments" at the end). It turns the product design notes, which are not part of this repository, into something buildable, for an engineer who has not read them. Section numbers in those notes are cited as "the design" or "d6.9". Where this document and the design notes differ, this document wins, and each difference is listed with its reason in [DECISIONS.md](DECISIONS.md) (D-numbers below refer to it).

Keel in one sentence: one balance that earns, swaps, borrows and sends on a single ledger. The ordinary (ECDSA) wallet key works only inside a session and under caps. Anything that could empty the account needs an ML-DSA-87 signature, checked on chain by `pqcVerify` (`0x…0a01`) against the key registered on chain (`pqcKeyStatus`, `0x…0a02`).

**Browser-first (D1).** Wherever the design says "phone", Keel uses the **Approver**: a separate screen and route of the same web app, in its own document, that holds the ML-DSA-87 **strong key**. The key is generated in the browser and stored encrypted under a passphrase. The Approver shows the text the *contract* renders and signs exactly that text. The code is structured so the Approver can later move to a separate origin or to a phone PWA without any contract change (section 3). User-facing words: "wallet key" (ECDSA, in the browser) and "Approver key" (ML-DSA-87). The design's "phone key" is the Approver key throughout.

Contents
1. System on one page
2. Component map
3. Browser-first keys, the Approver, sessions, onboarding, threat model
4. Frozen interfaces and shared types
5. Ledger and accounting, with numbered invariants
6. Authority model
7. Signing text (frozen)
8. Pricing, exit value, borrowing, liquidation (the brake was deleted)
9. Parameters (fixed in code; no admin)
10. Gas budget
11. Contract size plan
12. Failure behaviour
13. The thief bounds: rule and proving test
14. Open risks and the test that settles each

---

## 1. System on one page

```
 Browser (one web app, two documents)                                   Diana (EVM chain 9800 + Cosmos lane)
 ┌───────────────────────────────┐   approve(calldata)   ┌─────────────────────────┐
 │ App  (index.html)             │ ────────────────────► │ Approver (approve.html) │
 │  wallet key (secp256k1,       │ ◄──────────────────── │  strong key ML-DSA-87   │
 │  device-bound, no passphrase) │      signature        │  (Argon2id + AES-GCM)   │
 │  builds calldata, sends txs   │                       │  eth_call render() ─────┼──► KeelAccounts.render
 └──────────────┬────────────────┘                       │  own TS encoder, compare│
                │ SessionProvider (register key, open/close window: Cosmos lane, hybrid-signed)
                ▼
  scoped EVM window: allowed_targets = [KeelAccounts] (+ internal list if W4 says so)
                │ EVM txs from the account address
                ▼
 ┌────────────── KeelAccounts (authority, sessions, freeze, nonces, pinned key) ─────────────┐
 │   │            │             │             │             │             │                  │
 │ KeelRender  KeelPolicy    KeelLedger    KeelPools     KeelCredit    ClaimDesk   Guardians │
 │ (text)      (limits,      (all tokens,  (curves, LP,  (borrow,      (claimables,(sets,    │
 │             payees,       shares, debt, oracle,       health,       links,      recovery, │
 │             holds,        cash, reserve,anchor)       liquidation)  requests)   freeze)   │
 │             sheet)        loss factor)                                                    │
 │                                  ▲ flush            ▲            KeelParams (constants,    │
 │                          DepositBox (per account)   │            views only)               │
 └────────────────────────────────────────────────────────────────────────────────────────────┘
   (no AdminQuorum, no PriceBrake: deleted, FORMAL_SAFETY C6; the deployer seals the system with KeelLedger.seal())
   KeelLens (views)     KeelMover7702 (M5)
   Off chain: keeper, market maker (Diana, labelled), indexer, notifier, faucet helper
```

---

## 2. Component map

### 2.1 Contracts

All contracts use Solidity 0.8.28 with the existing config (cancun, optimizer 200, solc-js from `node_modules`). They use custom errors only (`contracts/app/interfaces/KeelErrors.sol`), NatSpec on every external function, and no proxies, upgrades or `selfdestruct`. Contracts live in `contracts/app/`, libraries in `contracts/app/lib/`, interfaces in `contracts/app/interfaces/`.

| Contract | Single responsibility | Storage it owns | Who may call mutators |
|---|---|---|---|
| `KeelAccounts` | Entry point and authority: decides whether the presented authority (E, EQ, QR, ANY, AGENT) may do this action, then delegates | `pinnedKeyHash[account]`, `opened/closed`, `sessionUntil[account]` (block), `frozenUntil[account]` (time), bitmap nonces (`PqNonces` logic), `retiredKeyHash[account][hash]`, agent of each account | Users (own address), relayers (QR paths), Guardians (`guardianFreeze`), anyone (`execute`, `sheetMove`, `liquidate` (pool sale), `noteKeyChange`); a would-be safe account itself (`acceptAsSafe`) |
| `KeelRender` | Renders the ClearText of every signed call | none (immutables: chain id, KeelLedger) | view only |
| `KeelPolicy` | Per-account policy: limits and rolling buckets, payees and ramp, held queue and escrow records, sheet tip and safe account, wallet-key cancel quota, flags (auto-repay, agent), wallet-key debt stock | everything listed | KeelAccounts; Guardians (`queue`, `cancel`); KeelCredit (`adjustEDebt`) |
| `KeelLedger` | Holds every token and every balance; markets, shares, indices, cash, reserve, loss factor | per market `MarketState`; per holder supply shares, debt shares, collateral bits; asset registry (append-only); module addresses (wired once) | Modules only: KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk. `flush` and `sweepToReserve` are open to anyone |
| `KeelPools` | Constant-product curves over pool-owned supply shares; LP units; oracle (TWAP, speed-limited `pO`, 24-hour anchor, depth) | `PoolState` per pool, `lp[pool][account]`, observation ring, hourly anchor buckets | KeelAccounts (swap, liquidity, moveLP); KeelCredit (liquidation sale/unwind/transferLP); KeelLedger (`onLoss`); anyone (`poke`, `fold`) |
| `KeelCredit` | Borrowing checks, health, ceilings, liquidation (pool sale only; mode A deleted, FORMAL_SAFETY C2), bad debt | ceiling usage per asset, per-account attribution snapshot, `notedAt[account]` | KeelAccounts (borrow, setCollateral, requireHealthAfter, liquidate, repayFor); anyone (`noteUnhealthy`, `socialise`) |
| `KeelParams` | Every parameter as a constant in code (launch values, section 9); no setter, no pause, no brake, no wiring (FORMAL_SAFETY C6; the tripwire latch was deleted earlier, C3, C9) | none (the fUSD unit is an immutable) | nobody: views only |
| `ClaimDesk` | Claimables to non-Keel addresses, pay links (commit-reveal), money requests | claims, commits, requests; value waits as its own supply shares in the ledger | KeelAccounts (create, cancel, requests); recipients (`claim`); anyone (`commit`, `reveal`, `expire`) |
| `DepositBoxFactory` / `DepositBox` | One CREATE2 box per account, so no approvals are needed (I12) | box: immutable owner and ledger | box `sweep` by KeelLedger only; factory `deploy` and box `wrapNative` by anyone |
| `Guardians` | Guardian sets and every guardian-signed path; the lost-key path | sets plus pinned guardian key hashes, approval bitmaps per (account, round), guardian nonces, freeze cooldowns, recovery rounds | Guardians themselves (relayable signatures); KeelAccounts (`applySet`, `bumpRound`) |
| ~~`AdminQuorum`~~ | Deleted (FORMAL_SAFETY C6). It was a 3-of-5 ML-DSA quorum that could change parameters within bounds, list assets and pause; it could cut a collateral factor to 0 and block borrowers' exits | — | — |
| ~~`PriceBrake`~~ | Deleted (FORMAL_SAFETY C6, AUDIT S1-4). It was a 2-of-3 reporter set that could delay everyday swaps and liquidations by up to 12 h per 48 h | — | — |
| ~~`Tripwire`~~ | Deleted (FORMAL_SAFETY C3, C9). It was a NUMS-key canary that latched a global kill of ML-DSA paths; it could not detect key-recovery breaks, and after it fired accounts without a safe account had no exit | — | — |
| `KeelLens` | Views for the app and indexer | none | view only |
| `KeelMover7702` (M5) | Delegation target for "move in everything" | none | the delegating wallet itself |

Libraries (internal, compiled into their users; no linking, so they add no window targets):
- `PQGate` (`lib/PQGate.sol`): `verifyAccount(account, pinnedHash, text, sig)`. It reads the key with `QorePQC.registeredKey`, requires `keccak256(pk) == pinnedHash` (else `KeyChanged`), and runs `QorePQC.verifyMemory`. `verifyWithKey(pk, pinnedHash, text, sig)` covers the paths that supply the pinned key in calldata. It reuses `contracts/base/QorePQC.sol` verbatim: fail-closed, 260,000 gas floor, exact-length and 0/1 checks. Every contract that uses PQGate implements `IPQCRefs` with both precompile addresses as `immutable` values (bytecode detection; design 5.3).
- `ClearText` (`lib/ClearText.sol`): line builder, decimal amount formatting, EIP-55 formatting, hex32, uint formatting, bounded length (section 7).
- `RiskLib` (`lib/RiskLib.sol`): exit value, buy-back cost, health, liquidation sizing (section 8).
- `FixedPointMath` (`lib/FixedPointMath.sol`): `lnWad`, `expWad` (ported from Solady, MIT, credited), `sqrt` and `mulDiv` wrappers (OpenZeppelin `Math`).
- `Buckets` (`lib/Buckets.sol`): rolling hourly and daily buckets (section 6.3).
- Base reuse: `QorePQC` verbatim. `PqNonces` bit layout (KeelAccounts and Guardians reimplement it keyed by account/guardian; same selector `NonceUsed()`). `Tickets` and `Quorum` are no longer used by Keel (their only user, AdminQuorum, was deleted; they stay in `contracts/base/` with their own tests). `PqMessage` is **not** used by Keel (section 7.1). `SpendLimits` is replaced by `Buckets`. `SealedClock` is not used (BASE question 11).

### 2.2 Call graph and window targets

The user's window lists `KeelAccounts`. If W4 shows that internal calls are checked against `allowed_targets`, the window must list **every address a user-path transaction touches**. For the user path that set is, frozen (D37):

| # | Address | Touched when |
|---|---|---|
| 1 | KeelAccounts | every user tx |
| 2 | KeelPolicy | every E/EQ action |
| 3 | KeelRender | every EQ/QR action |
| 4 | KeelLedger | every value action |
| 5 | KeelPools | swaps, liquidity, oracle reads (M2+) |
| 6 | KeelCredit | borrow, collateral, health after value-reducing actions with debt (M3+) |
| 7 | KeelParams | param reads (constants) |
| 8 | ClaimDesk | sends to non-Keel addresses, links, requests |
| 9 | Guardians | `setGuardians` pre-validation (view) |
| 10–13 | fUSD, fETH, fBTC, WQOR | withdrawals (KeelLedger → token) |
| 14 | 0x…0a01 pqcVerify | every EQ/QR action |
| 15 | 0x…0a02 pqcKeyStatus | every EQ/QR action, `open`, payee/guardian validation |

That makes 15 of the 16 slots. The rule for size splits (section 11): if a split adds a contract to the user path, first take Guardians off it (validation then moves to execution time), so the count stays ≤ 16. A test tracing every user-path action against this list was planned and not written: W4 then showed that only the transaction recipient is checked, so the user's window lists only the entry contracts (Amendment 2). Held-item execution, the sheet, liquidation mode B, `flush`, `poke` and `fold` are ANY paths run by keepers from their own windows and are not counted.

### 2.3 SDK (`sdk/keel/`)

A CommonJS, browser-safe library: no `Buffer`, no `node:` imports, `globalThis.crypto` only. It is used by tests, scripts, services and the web app (through Vite's CommonJS interop, section 2.4). The existing `sdk/*.js` base files stay as they are for the base tests.

| Module | Responsibility |
|---|---|
| `bytes.js` | Uint8Array helpers (hex, concat, be, utf8) without Buffer |
| `abi.js` | ABIs exported from Hardhat artifacts by `scripts/export-abi.js` (`sdk/keel/abi/*.json`) |
| `deployments.js` | Loads `deployments/<network>.json` (addresses, chain id, window target list, build hash) |
| `cleartext.js` | ClearText primitives, byte-identical to `lib/ClearText.sol` |
| `render.js` | Full action grammar, byte-identical to `KeelRender` (parity test L6) |
| `pqkey.js` | ML-DSA-87 keygen from a 32-byte seed, deterministic signing (`extraEntropy: false`), verify (noble) |
| `envelope.js` | Strong-key envelope: Argon2id → AES-256-GCM, encrypt, decrypt, export, import (section 3.2) |
| `walletkey.js` | Device-bound wallet key (non-extractable AES-GCM key in IndexedDB wrapping a secp256k1 key) |
| `session/provider.js` | The `SessionProvider` interface (section 3.4) |
| `session/model.js` | Local window model for Hardhat tests (labelled a model) |
| `session/inpage.mjs` | Real provider (ESM, for the browser and Node scripts): wraps `scripts/lib/qore-cosmos.mjs` per DEPLOY_RUNBOOK §2–3; broadcasts via the `/lcd` rewrite |
| `approver/protocol.js` | Approver request/response types and `ApproverTransport` implementations |
| `client.js` | `KeelClient`: builds calldata, fetches `render` by `eth_call`, obtains signatures, sends, estimates gas tightly |
| `values.js` | Planned, not built: display formatting lives in the web app (`apps/web/src/shared/format.ts`) |
| `seal.js` | Planned, not built: ML-KEM-1024 seal/open for memos and labels (sealed memos are designed only) |

### 2.4 Web app (`apps/web/`)

- **Framework.** React 18 + TypeScript + Vite 5. Static build, no server code. It is hosted on a static host that supports one rewrite, `/lcd/*` → `https://api-testnet.qore.host/*` (Netlify or Vercel; Vite `server.proxy` in development). The LCD sends no CORS headers (DEPLOY_RUNBOOK §3); the EVM RPC does (`access-control-allow-origin: *`), so EVM calls go direct (D72). Chain reads go through ethers 6 `JsonRpcProvider` with TanStack Query for caching and refetch on new blocks. App state is a small Zustand store (account, session, unlocked flags). `apps/web` has its own `package.json`. It imports `sdk/keel` via `file:../../sdk/keel` with `optimizeDeps.include` and `build.commonjsOptions.include` set so CommonJS is converted.
- **Two documents** (Vite multi-page): `index.html` (app) and `approve.html` (Approver). They share no JS objects and talk only through `ApproverTransport` (section 3.3). Separate IndexedDB databases: `keel-app` (wallet key, UI cache) and `keel-approver` (strong-key envelope, Approver settings).
- **App routes**: `/` main screen (one balance, what each part is doing, today's earnings, the "without your Approver, today, your wallet key can" box, waiting items, activity); `/earn`; `/swap`; `/borrow`; `/send` (send, withdraw, pay link, request, pay request); `/safety` (limits, payees, guardians, recovery sheet, safe account, freeze, log out, agent); `/activity`; `/onboard`; `/claim/:id` and `/link/:id#secret`; `/settings` (RPC endpoints, export backup).
- **Approver routes** (`approve.html#/…`): `create`, `unlock`, `request/:id` (the approval screen), `backup`, `sheet` (24-word generation and confirmation), `settings` (RPC endpoints, build hash shown).
- **State rules.** Balances, health, limits and allowances always come from chain reads (`KeelLens`). Nothing security-relevant comes from the page's own state. In the Approver, the text shown and signed is the `render` result from `eth_call`, checked against the local encoder.
- **Words on screen.** "Logged in · 5 h 41 m left (approved 08:02)". The box reads "WITHOUT YOUR APPROVER, TODAY, YOUR WALLET KEY CAN: send 100.00 to new people · 500.00 to saved payees · swap 500.00 · borrow 250.00". Health is shown rounded down and "can borrow" rounded down. Earnings attribution comes from indexed events.

### 2.5 Off-chain services (planned)

No `services/` directory was built. The keeper (`flush`, `poke`, ceiling pokes) and the fee faucet helper exist as scripts in `scripts/keeper/`; a local market maker for development is `apps/web/scripts/market-maker.mjs`. The table is the original plan.

| Service | Does | Runs from | Trust |
|---|---|---|---|
| `keeper` | `poke`, `fold`, `noteUnhealthy`, liquidations (mode B, no capital), `execute` of matured held items, `flush` of boxes on deposit events | its own Keel account and its own scoped window (agent pattern, W18) | liveness only; anyone can run one |
| `mm` (Diana only, labelled) | Keeps pools near the reference with its own capital | its own account | none (a market participant) |
| `indexer` | Reads events and builds activity, earnings attribution, measured volume | read-only | display only |
| `notifier` | Pushes every wallet-key action and every held item to the user (browser notification, optional e-mail webhook) | read-only | liveness of alerts |
| `faucet-helper` | Funds fresh addresses with a hybrid `MsgSend` from the team's faucet account | team account | delay only |

### 2.6 Scripts (`scripts/`)

`deploy/` (deterministic full deployment per milestone, then writes `deployments/<net>.json`; on Diana it deploys inside an **unscoped** window because scoped windows refuse contract creation, then writes the scoped user target list, lowercase), `dev-account.mjs`, `diana-setup.mjs`, `diana-deploy.mjs` and `lib/qore-cosmos.mjs` (from the runbook research), `export-abi.js`, `thief-demo.js` (planned, NOT built: no script exists and its npm script was removed; the stolen-key claims are tested in `test/app/**/thief*.test.js`), `replay/` (planned, NOT built; its npm script was removed), `live/` (W gates), `flatten.js` (QCAI input: flattens all of `contracts/app` into `docs/audit/Keel-full-flattened.sol`, built and checked by compiling it standalone). The existing `probe-diana.mjs` is unchanged.

### 2.7 Tests and the reference model

- `test/base/`, `test/sdk/`, `test/experiments/`: unchanged base suite (98 tests must keep passing).
- `test/app/<area>/…`: Hardhat/mocha tests per area. They use real ML-DSA-87 through the base mock (`MockPqcPrecompile`, triples verified by noble), never an accept-all mock. Foundry is not installed, so invariant suites are stateful property tests in JS (`test/app/invariants/`) with seeded PRNG, 10,000 runs × depth 100 in CI mode `KEEL_FUZZ=long`, 500 × 50 by default.
- `model/`: the reference model and test oracle. It is a CommonJS BigInt integer model that mirrors every contract formula with the same rounding (ledger, curves, LP, limits, health, liquidation sizing). The oracle maths is mirrored within 1e-9 relative. It carries the design's [RUN] scenarios as regression scenarios (`model/scenarios/`). Differential tests drive contracts and model with the same action stream and compare state after every step.

### 2.8 Repository layout (as planned; `Guardians.sol`, `KeelMover7702.sol`, `services/`, `replay/`, `thief-demo.js` and `spec/` were not built)

```
contracts/app/            KeelAccounts.sol KeelRender.sol KeelPolicy.sol KeelLedger.sol KeelPools.sol KeelCredit.sol
                          KeelParams.sol ClaimDesk.sol DepositBox.sol DepositBoxFactory.sol Guardians.sol
                          KeelLens.sol KeelMover7702.sol tokens/WQOR.sol
contracts/app/interfaces/ (frozen, this commit)
contracts/app/lib/        PQGate.sol ClearText.sol RiskLib.sol FixedPointMath.sol Buckets.sol
contracts/test/keel/      Keel-specific test harnesses and mocks, one subfolder per area
sdk/keel/                 (2.3)
apps/web/                 (2.4)
services/                 keeper/ mm/ indexer/ notifier/ faucet-helper/
model/                    reference model + scenarios
scripts/                  deploy/ live/ replay/ thief-demo.js export-abi.js flatten.js
deployments/              local.json diana-m1.json … (written by deploy scripts)
spec/                     authority.json (machine-readable authority table, generates test L1)
test/app/                 per-area tests; test/model/ for the model's own tests
docs/                     ARCHITECTURE DECISIONS THREAT_MODEL AUDIT ECONOMICS LIMITS LIVE_GATES DEPLOY_RUNBOOK
```

---

## 3. Browser-first keys, the Approver, sessions, onboarding, threat model

### 3.1 The three secrets

| Secret | What it is | Where it lives | Unlocked by |
|---|---|---|---|
| Wallet key | Fresh secp256k1 key, generated in the browser at onboarding, never exposed before registration. Alternatively a QoreX/MetaMask-held key through the wallet session provider | `keel-app` IndexedDB, wrapped by a **non-extractable** WebCrypto AES-GCM-256 key generated in and bound to this browser profile | nothing (it is a hot key by design; Keel assumes it can leak) |
| Approver key ("strong key") | ML-DSA-87 key pair from a 32-byte seed from `crypto.getRandomValues`. Only the seed is stored | `keel-approver` IndexedDB as an encrypted envelope; exportable backup file `keel-approver-<addr4>.keelkey` | passphrase |
| Recovery sheet | 24 words (BIP-39 English, 256-bit entropy, `@scure/bip39`). It derives (a) the keccak hash chain for `sheetMove` (tip committed on chain) and (b) the safe account's secp256k1 key and ML-DSA-87 seed | paper only; never stored | the words |

Derivations from the sheet (domain-separated HKDF-SHA-256 over the BIP-39 seed): `chainSeed = HKDF(seed, "KEEL/SHEET/CHAIN/v1")`, `x_8 = chainSeed`, `x_{i-1} = keccak256("KEEL/SHEET/v1" ‖ account ‖ x_i)`, and the tip committed on chain is `x_0`. Each `sheetMove` reveals the next `x_i` (8 uses). The safe-account keys are `HKDF(seed, "KEEL/SAFE/SECP/v1")` and `HKDF(seed, "KEEL/SAFE/MLDSA/v1")`. Anyone who holds the sheet holds the safe account. A stolen sheet means everything is lost, exactly like a seed phrase. THREAT_MODEL states this (D27).

### 3.2 Strong-key storage: KDF and envelope (frozen)

- **KDF: Argon2id** (RFC 9106) via `@noble/hashes/argon2` (already a dependency family, audited, pure JS, no WASM supply chain). Parameters: m = 64 MiB, t = 3, p = 1, 16-byte random salt, 32-byte output. WebCrypto offers only PBKDF2, which is not memory-hard. Against an attacker who steals the envelope file (cloud backup, synced disk) Argon2id raises the cost of every passphrase guess by its memory requirement, and GPUs gain little. If the pure-JS cost on the reference laptop exceeds 4 s, the Approver switches to `hash-wasm`'s Argon2id with the same parameters. It must not lower m below 64 MiB. The envelope records the parameters, so later envelopes can raise them.
- **Cipher: AES-256-GCM** through WebCrypto. The KDF output is imported as a non-extractable `CryptoKey`. The IV is 12 random bytes. The AAD is `"KEEL APPROVER KEY v1|" + chainId + "|" + account(lowercase) + "|" + keccak256(pk)`, so an envelope cannot be swapped between accounts unnoticed.
- **Envelope** (JSON, same format in IndexedDB and in the backup file):
  ```json
  {"v":1,"kind":"keel-approver-key","chainId":9800,"account":"0x…","pkHash":"0x…",
   "kdf":{"alg":"argon2id","m":65536,"t":3,"p":1,"salt":"base64"},
   "cipher":{"alg":"AES-256-GCM","iv":"base64"},"ct":"base64(32-byte seed + 16-byte tag)","created":"ISO-8601"}
  ```
- **Passphrase rule.** The Approver offers a generated 6-word passphrase from the EFF long list (≈ 77 bits). A user-chosen passphrase must have at least 14 characters and at least 3 words, and the UI says plainly that the passphrase is all that protects the backup file.
- **In memory.** After unlock, the decrypted seed is kept in a closure of the Approver document for at most 5 minutes idle or until the tab hides. Then the buffer is overwritten and dropped. The secret key is re-derived from the seed for each signature. The seed never crosses `ApproverTransport` and is never written unencrypted.
- **Backup.** Onboarding blocks until the user has downloaded the backup file and re-imported it once in a test decrypt, or has explicitly chosen "I will rely on guardians and the recovery sheet".

### 3.3 The Approver

The Approver is a separate document (`approve.html`) with its own storage. A request comes in through `ApproverTransport` and carries only: `{id, chainId, app, account, calldata, kind}`, where kind is `evm-call`, `window-open` or `register-key`. For `evm-call` the Approver:

1. Checks `chainId` and that `app` is KeelAccounts or Guardians in **its own** deployment manifest (bundled with the Approver build, not taken from the request).
2. Calls `app.render(account, calldata)` by `eth_call` on each RPC endpoint in its own settings (default: `https://evm-testnet.qore.host`; the user may add a second endpoint, such as their own node).
3. Computes the text with its own encoder (`sdk/keel/render.js`) from `calldata`.
4. Proceeds only if all results are byte-identical: three-way with two endpoints, two-way with one (D53). On mismatch it shows "Keel and this Approver disagree about what you are signing. Nothing was signed."
5. Shows the text verbatim in a monospace block. Below a line reading **"not part of what you sign"** it shows context fetched by the Approver itself from `KeelLens`: today's remaining limits, whether the destination has a registered PQ key (`pqcKeyStatus`), lookalike warnings against payees and history (same first 4 and last 4 hex digits), and the decrypted memo or label.
6. On "Approve", asks for the passphrase if locked, signs the **rendered bytes** with deterministic ML-DSA-87, verifies its own signature with noble, and returns `{id, sig}`.

For `window-open` and `register-key` the Approver decodes the Cosmos sign bytes itself (`sdk/keel/session/cosmos.js`). For a window it checks: message type `MsgOpenEVMWindow`, chain id, `blocks ≤ 17,280`, `max_txs ≤ 200`, `max_value ≤ 20 QOR` (D71), `native_only = false`, empty validator/staking/IBC lists, and `allowed_targets` exactly equal to the manifest's `windowTargets` (lowercase). For `register-key`, it shows the chain's possession-proof text verbatim. That text is already readable: `qorechain-pqc-pop-v1|qorechain-diana|1|<qor1>|<hex pubkey>` (DEPLOY_RUNBOOK §2.3). It also checks that `<hex pubkey>` is its own key. Then it shows a summary and signs the hybrid payload. A login asks for one approval covering both the window signature and the `START SESSION` text, so it is one tap.

**Transports** (`sdk/keel/approver/protocol.js`): `SameOriginTransport` (phase 1: `window.open('/approve.html')` plus `postMessage` with an exact origin check and a per-request id), `CrossOriginTransport` (phase 2: the same messages to a different origin, with both origins pinned), and `RelayTransport` (phase 3, a phone PWA: a QR code carries an ephemeral X25519 key, messages pass encrypted through a relay). The message format and the Approver logic are identical in all three. **No contract change is needed for any phase**: the contracts see only signatures over their own rendered text.

### 3.4 Session layer (log in = open the scoped window, then start the app session)

Off-chain interface (frozen, `sdk/keel/session/provider.js`):

```ts
interface SessionProvider {
  readonly id: "model" | "inpage" | "wallet" | "cli-helper";
  capabilities(): { registerKey: boolean; openWindow: boolean; closeWindow: boolean; queryWindow: boolean };
  registerKey(a: { address: string; pqPublicKey: Uint8Array;
                   proveOwnership: (bytes: Uint8Array) => Promise<Uint8Array> }): Promise<{ txHash: string }>;
  openWindow(a: { address: string; blocks: number; maxTxs: number; maxValueUqor: bigint; allowedTargets: string[];
                  coSign: (signBytes: Uint8Array, display: WindowDisplay) => Promise<Uint8Array> }):
             Promise<{ txHash: string; openedAtBlock: bigint; untilBlock: bigint }>;
  closeWindow(a: { address: string; coSign: (b: Uint8Array, d: WindowDisplay) => Promise<Uint8Array> }): Promise<{ txHash: string }>;
  queryWindow(a: { address: string }): Promise<null | { untilBlock: bigint; txsLeft: number; valueLeftUqor: bigint; targets: string[] }>;
}
```

`coSign` and `proveOwnership` always route to the Approver. The wallet half of the hybrid signature is produced inside the provider: by the device-bound wallet key (`inpage`, the default), by an external wallet (`wallet`), or by a disclosed CLI helper (`cli-helper`, the W8 fallback).

**The `inpage` provider (default, from DEPLOY_RUNBOOK §2–3).** It builds and signs `MsgRegisterPQCKeyV2` (classical-only, SIGN_MODE_DIRECT, secp256k1 over keccak256(SignDoc), with the proof of possession) and `MsgOpenEVMWindow` / `MsgCloseEVMWindow`. The window is hybrid: v2 sign bytes `"qorechain-pqc-hybrid-v2" ‖ BE64(len chainId) ‖ chainId ‖ BE32(len B0) ‖ B0 ‖ BE32(len A) ‖ A`, with the deterministic ML-DSA-87 signature in `extension_options` (field 1023). Signing reuses the browser-safe encoder `scripts/lib/qore-cosmos.mjs`, which is byte-identical to @qorechain/wallet-adapter 0.6.0 and @qorechain/sdk 0.14.0 per the runbook. It broadcasts through the `/lcd` rewrite. QoreX refuses these message types from dApps, and MetaMask cannot sign them (runbook §3), so `wallet` is limited to EVM txs inside a window that `inpage` or `cli-helper` opened. The Cosmos sequence equals the EVM nonce, and opening a window advances it, so the client re-reads the `pending` nonce after every window tx. `model` is the Hardhat window model used by L2 tests and the thief demo. **The contracts never depend on which provider was used.**

`login()` in `KeelClient`:
1. Query the window. If a usable one exists for the manifest's targets, reuse it.
2. Ask the Approver for one approval containing (a) the window co-signature and (b) `START SESSION` with `untilBlock = currentBlock + blocks − 30` (D38).
3. `openWindow`, wait for inclusion, read `untilBlock` back, and confirm it is ≥ the signed one. If not, sign again.
4. Send `startSession(untilBlock, auth)`.

`logout()` = `endSession()` plus `closeWindow`. `freeze()` = `KeelAccounts.freeze()` plus `closeWindow`.

**The contract-level session is independent of the chain window.** Every E action checks `block.number ≤ sessionUntil[account]`, and `sessionUntil` can only be set by an ML-DSA-verified `START SESSION`. If W2, W3 or W4 turn out weaker than hoped (a window can be opened without the registered key, the wallet key alone can rotate keys, or internal calls are not scoped), a thief with only the wallet key still cannot act outside a session the Approver started. Only the "0 when logged out" headline then loses its chain-level half (section 13).

### 3.5 Onboarding (browser)

1. Approver `create`: strong key, passphrase, envelope, backup download and test decrypt.
2. App: the fresh wallet key is generated (or the user picks the wallet provider).
3. Funding: the faucet helper sends QOR to the new address with a hybrid `MsgSend`. Alternatively the user's faucet claim goes there (a human signs in at dashboard.qorechain.io).
4. The **first transaction** of the address is `MsgRegisterPQCKeyV2`, with the possession proof signed by the Approver (`register-key` request). The app then reads `pqcKeyStatus(address)` and refuses to continue unless it returns the Approver's key, algorithm 1, `possessionProven = 1`.
5. Recovery sheet: the Approver generates 24 words, and the user confirms 3. The app registers the safe account's PQ key (fund, then its own first tx `MsgRegisterPQCKeyV2`) so nobody can register it classically later (D27). The user may skip this and set it later, but the app refuses deposits that would take the balance above 50 fUSD until it is set. The app enforces this rule; the contract cannot (D28).
6. Log in (section 3.4), then `open(sheetTip, safeAccount, auth)`. The OPEN ACCOUNT text is signed by the key being pinned, then `startSession`. The Approver bundles all of this into one approval screen.
7. The app shows the deposit box address (`DepositBoxFactory.boxOf(account)`) as "Add money".

### 3.6 Threat model of browser-first (also in THREAT_MODEL.md)

| Attacker has | Protected? | Why |
|---|---|---|
| The wallet key only (leaked, phished, extracted from a backup, or derived by a quantum computer from the public key) | **Yes**: 0 while logged out, the section 13 bounds while logged in | E needs an Approver-started session. EQ needs ML-DSA by the pinned key. A window needs the registered ML-DSA key (W2) |
| The strong-key backup file only | **Yes**, as long as the passphrase resists offline guessing | Argon2id at 64 MiB per guess against a 6-word (≈ 77-bit) passphrase. AES-256 keeps ≥ 128-bit strength even against Grover; the passphrase is the weak link |
| A phishing page that is not the Keel origin | **Yes**, for the strong key | The Approver signs only text rendered by Keel's own contract and checked by its own encoder. A fake page can only send real Keel calldata, which then shows the truth |
| A malicious or compromised **Keel web build** (supply chain, XSS on the Keel origin) while the Approver shares that origin | **No** = both keys | Same-origin script can reach the Approver document's storage and, while it is unlocked, its memory. This is the "both keys" row of section 13: ≤ 1,110 in the first 24 h, holds and the sheet after that |
| Malware on the same machine that captures the passphrase (keylogger) or reads the unlocked Approver's memory | **No** = both keys | Both keys live on one machine. Holds, guardians and the recovery sheet are what remain |
| The passphrase but not the device or the backup file | Yes | The envelope is needed too |

**What moves when the Approver goes to a second device** (phase 2 separate origin, phase 3 phone PWA):
- With a separate origin, XSS or a compromised build of the *app* origin can no longer read the Approver's storage or memory. It can only send requests, and the Approver renders those from the chain. The "malicious web build" row becomes "= a stolen wallet key".
- On a second device (phone), malware on the laptop no longer gets the passphrase or the unlocked seed. The "malware on the same machine" row becomes "= a stolen wallet key". The residual is malware on both devices (the design's original "both keys" row).
- The co-signature of `MsgOpenEVMWindow` then crosses devices through `RelayTransport`. The wallet half is signed on the laptop and the ML-DSA half on the phone.
- Unchanged: contracts, texts, limits, holds, recovery.

---

## 4. Frozen interfaces and shared types

`contracts/app/interfaces/` (this commit; compiles under `npm run compile`; base tests still pass):

| File | Contents |
|---|---|
| `KeelTypes.sol` | `AssetId`, `PoolId` (uint8 value types); `PQAuth`, `DestType`, `Authority`, `SwapMode`, `LiqMode`, `HeldKind`, `HeldState`, `CollateralRef`, `Limits`, `Allowances`, `HeldItem`, `PayeeInfo`, `MarketParams`, `PoolParams`, `MarketState`, `PoolState`, `OracleView`, `SwapResult`, `Health`, `AccountView` (`PriceReport`, `ReporterSig`, `AdminCall`, `AdminApproval` were deleted with their contracts); `library KeelConstants` (every number in this document) |
| `KeelErrors.sol` | Every custom error (file-level) |
| `IPQCRefs.sol` | `PQC_VERIFY()`, `PQC_KEY_STATUS()` immutables |
| `IKeelAccounts.sol` | Entry point: onboarding, sessions, freeze, money, swap, liquidity, borrow, liquidation forwarder, payees, limits, holds, guardians, safe account, sheet, key adoption, requests, agent, `render`, views; events |
| `IKeelPolicy.sol`, `IKeelRender.sol`, `IKeelLedger.sol`, `IKeelPools.sol`, `IKeelCredit.sol`, `IKeelParams.sol`, `IClaimDesk.sol`, `IDepositBox.sol` (box + factory), `IGuardians.sol`, `IKeelLens.sol`, `IKeelMover7702.sol` | One per contract, events included, `@custom:authority` NatSpec on every function |

Change control: the interfaces were frozen before the implementations were written; later changes to them are recorded in the Amendments section at the end of this file and in `docs/DECISIONS.md`.

Implementations inherit their interface. Example: `contract KeelLedger is IKeelLedger`. Events are therefore declared exactly once.

---

## 5. Ledger and accounting

### 5.1 State

Per market `a`: `cash_a` (internal, never `balanceOf`), `S_a` (supply shares), `D_a` (debt shares), `I_a` and `B_a` (Ray, start at 1e27), `reserve_a`, `LF_a` (loss factor, Ray, starts at 1e27), `lastAccrual`. Per holder `h`: `s[h][a]`, `d[h][a]`, `collateralMask[h]` (bit a for asset a, bit 8+p for pool p's LP units). The holders are accounts, `poolHolder(p)`, `KeelPolicy` (escrow), `ClaimDesk`, and `DEAD`.

Value of `s` supply shares: `v(s) = s · I · LF / RAY²`. Debt of `d` debt shares: `d · B / RAY`.

### 5.2 Accrual (first touch of a market in a block; Δt in seconds; YEAR = 31,536,000)

```
U      = D·B / (cash + D·B)                       (0 if denominator 0)
r_b    = R1·U/U*                                   (U ≤ U*)          R0 is fixed at 0 (D35)
       = R1 + R2·(U − U*)/(1 − U*)                 (U > U*)
B'     = B·(1 + r_b·Δt/YEAR)                       rounded up
int    = D·B'/RAY − D·B/RAY                        rounded down
reserve += ρ·int                                   rounded down (the remainder goes to suppliers)
I'     = I + (int − ρ·int) · RAY² / (S · LF)       rounded down
r_s    = r_b · U · (1 − ρ)                         (display)
```

Worked check (design 1.1): U = 150,000 / 250,000 = 0.60 gives r_b = 0.60 / 0.80 × 6% = 4.50% and r_s = 4.50% × 0.60 × 0.90 = **2.43%**. Model test `rates.fusd_60pct`.

### 5.3 Rounding: always in the market's favour (frozen)

| Operation | Rounds |
|---|---|
| Deposit/credit → shares | down |
| Withdraw / send / swap input → shares burned | up |
| Received by the counterparty (send, swap output) → shares credited | down |
| Borrow → debt shares | up |
| Repay → debt shares burned | down (a full repay charges the rounded-up debt) |
| LP mint units; LP burn → amounts out | down |
| LP add → amounts taken | up |
| Health: collateral value / debt value | down / up |
| Supply-index increment | down |
| fUSD value of an outflow for limits | up (to the base unit) |

### 5.4 Seeding, donations, dust

- Each market is seeded at listing with `SEED_UNITS = 1,000` base units, whose shares go to `DEAD`. The first LP mint of each pool burns `MIN_LP_BURN = 1,000` units to `DEAD`. The fUSD reserve is seeded with 2,000 fUSD by the deployer at wiring (D63).
- Donations are inert: `cash` is internal. A surplus `balanceOf − cash − reserve` can only be swept into the reserve (`sweepToReserve`, ANY).
- Debt after any action is 0 or ≥ `MIN_DEBT_FUSD = 50` fUSD-equivalent. Claimables and links are ≥ 1 fUSD-equivalent. Supply dust is allowed (no loop iterates over accounts) (D46).

### 5.5 Pools on the ledger (fused accounting)

- A pool owns supply shares `σX`, `σU` held by `poolHolder(p)`, so its reserves earn interest. Swaps use the **curve reserves** `x`, `y`, which satisfy `x ≤ v(σX)` and `y ≤ v(σU)`.
- **Swap** (input Δin of fUSD, buying X): the account's fUSD shares fall by `ceil(Δin / v1)`. Of that value, `Δin·(1 − 0.0005)` moves to the pool as shares, and `Δin·0.0005` is burned into `reserve_fUSD` via `toReserve`. On the curve, `y += Δin·(1 − 0.0005)`, `Δout = x·Δin·(1 − 0.003) / (y + Δin·(1 − 0.003))` rounded down, `x −= Δout`, and the account receives `floor(Δout / v1_X)` X shares from the pool. No token moves (I11), so swaps settle even when the reserves are lent out. The 0.25% part of the fee stays in the curve and raises k. Selling X is symmetric.
- **Surplus and fold** (permissionless): `surplusX = v(σX) − x`, `surplusU = v(σU) − y`; `fx = min(surplusX, surplusU·x/y)`, `fu = fx·y/x`; `x += fx`, `y += fu`. The curve price never jumps. Unmatched surplus stays owned by LPs.
- **LP mint and burn are pro rata on everything the pool owns** (D43). Fold first. Minting `lp` units takes `ceil(v(σX)·lp/L)` X and `ceil(v(σU)·lp/L)` fUSD from the account (as shares), and the curve scales: `x += x·lp/L`, `y += y·lp/L` (rounded down). Burning returns `floor(σX·lp/L)` and `floor(σU·lp/L)` shares, and the curve shrinks by `ceil(x·lp/L)`, `ceil(y·lp/L)`. An LP unit is therefore a claim on interest on both sides plus fees, with no claim step.
- **After a loss** (`LF_a` falls): `KeelPools.onLoss(a)` scales `x` and `y` of every pool whose curve reserve now exceeds `v(σ)` by the same factor, so the price is kept and I5 is restored.

### 5.6 Exit value (the only price with authority)

Reference reserves for price `p_r` and depth `k_r`: `x_r = √(k_r / p_r)`, `y_r = √(k_r · p_r)` (Wad maths, section 8.2).

```
collateral q of X:          V(q)    = y_r · q / (x_r + q)                       rounded down
LP fraction f = lp / L:     V_LP(f) = y_r · f · (2 − f)                         rounded down (curve part only; unfolded surplus ignored)
debt q of X (buy-back):     C(q)    = y_r · q / (x_r − q),  ∞ if q ≥ x_r       rounded up
fUSD collateral / debt:     V = q,  C = q
H_CF = Σ CF_c·V_c / Σ C_d     H_LT = Σ LT_c·V_c / Σ C_d                        (∞ with no debt)
```

The UI's "health" is H_LT, and "can borrow" is `Σ CF·V − Σ C` at the borrow reference, both rounded down (D48). Design check: 2 fETH in a 30 / 90,000 pool: V = 90,000 × 2 / 32 = **5,625**. Max borrow = 50% × 5,625 = 2,812.50. Health with 1,500 debt = 60% × 5,625 / 1,500 = 2.25. Model test `exitvalue.design_2feth`.

### 5.7 Invariants (each is a property test with handlers for every external function and every authority; `test/app/invariants/`)

| # | Statement (testable) |
|---|---|
| I1 Solvency | For each market, at every step: `cash + ⌊D·B⌋ + 2 ≥ ⌈S·I·LF⌉ + reserve` (values in base units; LF included, so it holds even after a `LossSocialised`) |
| I2 Conservation | `token.balanceOf(KeelLedger) ≥ cash + reserve` for each market; any excess is only sweepable into `reserve` |
| I3 Monotonic | `I` and `B` never decrease; `LF` decreases only in a tx that emits `LossSocialised` |
| I4 Share sums | `Σ_h s[h][a] = S_a`; `Σ_h d[h][a] = D_a`; `Σ_account lp[p][account] + lp[p][DEAD] = L_p` |
| I5 Pool | On every swap `x'·y' ≥ x·y`; at every step `x ≤ v(σX)` and `y ≤ v(σU)` |
| I6 No free value | No sequence of one actor's own actions in one block ends with more value at `pO` prices than it started with (beyond 1 base unit per action of rounding, which is always against the actor) |
| I7 Health | Every action that adds debt or lowers `Σ CF·V` of an account with debt ends with H_CF ≥ 1.00, or ≥ 2.00 if done with authority E |
| I8 Authority | An account's value falls only through (a) an action the authority table (6.2) permits for the presented authority, (b) a liquidation while H_LT < 1, (c) interest, (d) a `LossSocialised` |
| I9 Everyday limits | Over any sliding 24 h / 30 d window, each account's recorded E outflows, E swap notional, E anchor loss, EQ stranger value and total outflow never exceed the limits in force (6.3), and `eDebt ≤ eBorrowMax` |
| I10 Exits | `repay`, `cancel*`, `execute` of recovery and adoption items, `freeze`, `sheetMove`, `flush`, `liquidate` never revert because of a freeze state (there is no admin pause, no brake and no tripwire: deleted, FORMAL_SAFETY C6, C3, C9) |
| I11 Destinations | Tokens leave KeelLedger only in `withdrawTo`, called from: a withdrawal that passed policy, a claim delivery, or a keeper fee paid as tokens. Swaps, LP, borrows, liquidations otherwise never move tokens |
| I12 No approvals | No Keel contract ever calls `transferFrom` |
| I13 No privileged role | After `KeelLedger.seal()` no address can call a function that a stranger cannot (except an account owner on its own account), and no parameter can change (FORMAL_SAFETY C6, C10; `sealed.every_function_of_every_contract_deployer_equals_stranger`) |
| I14 Key binding | Every EQ/QR success had: deadline in range, unused nonce (now used), `keccak256(pqcKeyStatus(account).pubkey) == pinnedKeyHash[account]` (or the pinned key supplied and hash-checked on `cancelWithPinnedKey` and adoption), and `pqcVerify(pk, sig, render(account, msg.data)) == true` |
| I15 Oracle | `pO` never moves more than ×1.1^(Δt/1800) between two pokes; `low24 ≤ pO ≤ high24`; `kMin24 ≤ kNow`; oracle writes happen before any trade in a block |
| I16 Ceilings | After any borrow, for each volatile X: attributed usage ≤ ceiling(X) and debt in X ≤ debtCeiling(X) |
| I17 Escrow | `s[KeelPolicy][a]` equals the sum of the escrows of pending SEND/WITHDRAW items in `a` |
| I18 Holds | No held item executes before `readyAt`, executes twice, or executes with content whose hash differs |

---

## 6. Authority model

### 6.1 Authorities and the check order

| Code | Check |
|---|---|
| ~~T~~ | ~~tripwire not fired~~: deleted with the tripwire (FORMAL_SAFETY C3, C9) |
| M | `msg.sender == account` |
| O | account opened and not closed |
| F | not frozen (`block.timestamp ≥ frozenUntil`) |
| S | `block.number ≤ sessionUntil[account]` |
| Q | strong-key check in this exact order: `deadline ≥ block.number` (`Expired`) → `deadline ≤ block.number + MAX_DEADLINE_AHEAD` (`DeadlineTooFar`) → consume nonce (`NonceUsed`; undone by any later revert) → `pk = pqcKeyStatus(account)` (fail-closed) and `keccak256(pk) == pinned` (`KeyChanged`) → `text = KeelRender.render(address(this), account, msg.data)` → `pqcVerify(pk, sig, text)` (`BadSignature`) |
| P | policy: destination checks, limits and buckets, hold decision (6.3) |
| X | price guards in KeelPools (8.4) |
| H | health, ceilings, caps in KeelCredit (8.5) |
| fx | effects; then at most one token transfer, last, by KeelLedger |

- **E** = M, O, F, S, and `sig.length == 0`; then P, X, H; then fx.
- **EQ** = M, O, (F where marked), Q; then P, X, H; then fx.
- **QR** = O, Q (account from the arguments); then fx.
- **G** = the guardian is in the account's set, Q with the guardian's key (deadline horizon `MAX_DEADLINE_AHEAD_SLOW`, guardian nonce space); then fx.
- **W** = `keccak256("KEEL/SHEET/v1" ‖ account ‖ preimage) == sheetTip` and uses > 0.

The cheap refusals (M, O, F, S) come first, so a thief without the strong key never reaches the precompile. Policy comes after Q, so an attacker without the key learns nothing about limits from the error codes.

### 6.2 The complete authority table (frozen; the authority tests in `test/app/accounts/authority*.test.js` follow it)

"Pausable" lists the states that refuse the action: Fz = owner/guardian freeze. (The former Pa = admin per-asset pause and Br = brake were deleted, FORMAL_SAFETY C6; Tw = tripwire earlier, C3, C9. The Pa / Br marks below are kept struck as history.) "—" means nothing pauses it (I10).

| # | Action (function) | Key(s) | Caps, holds, rules | Pausable | Order |
|---|---|---|---|---|---|
| 1 | Credit a deposit (`KeelLedger.flush`) | ANY | Credits only the box owner; measured delta; auto-repay if set | — | box check → measure → credit |
| 2a | Repay own debt (`repay`) | M (no session, no signature) | own balance only | — | M, O → fx |
| 2b | Repay through the box | ANY (deposit + `flush` with auto-repay on) | as 1 | — | as 1 |
| 3 | Swap, everyday (`swap`, empty sig) | E | spot within 0.5% of pO; ≤ 2% of depth; fill ≥ 99% of anchor output (buy: low24, sell: high24) net of fee; notional ≤ eSwap/day and 5× per 30 d (default 500 / 2,500); anchor loss ≤ 2% of eSwap/day and 5× per 30 d (10 / 50); health ≥ 2.00 if collateral is reduced with debt | Fz ~~Pa Br~~ | E → X → P → H → fx |
| 4 | Swap, any size (`swap` with sig) | EQ | signed minOut; ≤ 10% of depth; anchor loss counts against qStranger 1,000/day (D12); health ≥ 1.00 | Fz | EQ(F) → X → P → H → fx |
| 5a | Add liquidity (`addLiquidity`, `zapIn`) | E / EQ | E and EQ: spot within 0.5% of pO and within [low24, high24] ± 1%; E: X-leg value counts as swap notional (zap: swap half follows row 3/4) | E: Fz ~~Pa Br~~; EQ: Fz | as 3/4 |
| 5b | Remove liquidity (`removeLiquidity`) | E / EQ | E: within [low24, high24] ± 1%, X-leg counts as notional; EQ: no price rule; health rule if LP is collateral | E: Fz; EQ: Fz | as 3/4 |
| 6 | Borrow, everyday (`borrow`, empty sig) | E | eDebt after ≤ eBorrowMax (250); H_CF after ≥ 2.00; ceilings; U cap; buffer on projected cash; calm market (spot within 2% of pO on every involved pool); min debt 50 | Fz ~~Pa~~ | E → H → P(eDebt) → fx |
| 7 | Borrow within CF (`borrow` with sig) | EQ | H_CF ≥ 1.00; ceilings; U cap; buffer; calm; min debt | Fz ~~Pa~~ | EQ(F) → H → fx |
| 8 | Collateral on / off (`setCollateral`) | on: E/EQ; off: E if H_CF after ≥ 2.00, EQ if ≥ 1.00 | — | off: Fz | E/EQ → H → fx |
| 9 | Send to a saved payee (`send`, `withdraw` with SAVED_PAYEE) | E / EQ | E: ePayee 500/day, 2,500/30 d (all payees together). EQ: payee ramp 2,000/day per payee for 7 days after activation; dailyTotal | Fz | E/EQ(F) → P → H → fx |
| 10 | Send to anyone else: internal, claimable, pay link (`send` NEW, `createLink`, `payRequest`) | E / EQ | E: eNew 100/day, 500/30 d. EQ: qStranger 1,000/day instant; above that the whole send is held 24 h with shares escrowed; dailyTotal counted at queue time | Fz | E/EQ(F) → P → H → fx |
| 11 | Withdraw to an unsaved outside address (`withdraw` NEW) | EQ only (E → `OutsideNeedsPayee`) | as 10 for EQ | Fz | EQ(F) → P → H → fx |
| 12 | Cancel own unclaimed claimable / link (`cancelClaimable`) | M (no session) | value returns to sender | — | M → fx |
| 13 | Request money (`requestMoney`) | E | no value moves | Fz | E → fx |
| 14 | Start a session (`startSession`) | EQ | `block.number < untilBlock ≤ block.number + 17,280`; SDK keeps it ≤ window end | Fz | EQ(F) → fx |
| 15 | End session (`endSession`) | M (no session) | plus `MsgCloseEVMWindow` from the app | — | M → fx |
| 16a | Freeze (`freeze`) | M (no session) | until unfrozen; ends session | — | M, O → fx |
| 16b | Freeze (`freezeFor`) | QR | as 16a | — | QR → fx |
| 16c | Freeze (`Guardians.guardianFreeze`) | G | 72 h; once per 30 days per guardian | — | G → cooldown → fx |
| 17 | Unfreeze (`unfreeze`) | EQ | clears owner and guardian freezes | — | EQ → fx |
| 18 | Save a payee (`savePayee`) | EQ | full address in text; usable 24 h after inclusion; 7-day ramp | Fz | EQ(F) → P → fx; cancel: E (≤ 3/30 d), EQ, QR, any G |
| 19 | Remove payee, lower limits, invalidate nonces, remove agent (`removePayee`, `setLimits` lower-only, `invalidateNonces`, `removeAgent`) | M, no session needed (shrink-only, D30) | shrink only; a thief can only cause inconvenience | — (works while frozen) | M, O → fx |
| 20 | Raise a limit (`setLimits` with any increase) | EQ | hard maxima: eNew ≤ 500, ePayee ≤ 2,500, eSwap ≤ 5,000, eBorrow ≤ 1,000, dailyTotal ≤ 250,000; held 48 h | Fz | EQ(F) → P → queue; cancel: E (≤ 3/30 d), EQ, QR, any G |
| 21 | Execute any matured held item (`execute`) | ANY | content fixed at queue time (hash check) | outflows and authority raises (SEND, WITHDRAW, SAVE_PAYEE, RAISE_LIMITS, SET_GUARDIANS, SET_SAFE): Fz; recovery and adoption: — | readiness → hash → kind effects |
| 22 | Add or replace guardians (`setGuardians`) | EQ | 2 ≤ k ≤ n ≤ 7; each guardian registered with possession; held 72 h | Fz | EQ(F) → validate → queue; cancel: E (≤ 3/30 d), EQ, QR, k existing G |
| 23 | Set / replace safe account and sheet tip (`setSafeAccount`) | EQ | instant while none set; replacing held 14 days | Fz | EQ(F) → queue; cancel: E, EQ, QR, any G |
| 24 | Guardian recovery to fresh B (`Guardians.approveRecovery`) | k-of-n G | B registered, possession, not open, no position, key not retired; held 7 days | — | G ×k → queue; cancel: EQ, QR, `cancelWithPinnedKey` |
| 25 | Lost wallet key: move to fresh B (`Guardians.startLostKey` + `approveLostKey`) | QR + 1 G (72 h); QR alone if no guardians (14 days) | B fresh | — | QR (+G) → queue; cancel: EQ, `cancelWithPinnedKey`, any G |
| 26 | Recovery sheet move (`sheetMove`) | W, submitted by anyone | fixed destination = safe account, which must have accepted the account (`acceptAsSafe`); moves balances and pool units only, never debt or collateral bits; refused while the account has debt; 8 uses; account frozen 72 h after; works while frozen | — | W → fx |
| 26b | ~~Sheet exit after tripwire (`sheetExit`)~~ deleted with the tripwire (FORMAL_SAFETY C3): it could be front-run with an empty asset list to burn every sheet use. The sheet's only path is `sheetMove` (row 26) | — | — | — | — |
| 27a | Adopt a changed chain key, old key (`proposeKeyAdoption`) | QR by the **old pinned** key (supplied, hash-checked) + possession signature by the new key | never a retired key; held 72 h; execution re-checks `pqcKeyStatus == new` | — | old-key Q → new-key verify → queue; cancel: `cancelWithPinnedKey`, any G |
| 27b | Adopt a changed chain key, guardians (`Guardians.approveKeyAdoption`) | k-of-n G | never a retired key; held 7 days | — | G ×k → queue; cancel: `cancelWithPinnedKey`, any G |
| 28 | Liquidate (`liquidate`, pool sale only; mode A was deleted, FORMAL_SAFETY C2) | ANY | 8.6; ≥ 30 min after first noted (the brake was deleted, FORMAL_SAFETY C6) | — | eligibility → size → fx |
| 28b | ~~Liquidator mode (`setLiquidatorMode`)~~ deleted (FORMAL_SAFETY C2): no account's funds can repay someone else's debt | — | — | — | — |
| 29 | Poke oracle, fold, note unhealthy, note key change, socialise | ANY | — | — | — |
| 30 | ~~Parameters within the hard bounds~~ deleted (FORMAL_SAFETY C6): every parameter is a constant in KeelParams | — | — | — | — |
| 31 | ~~List an asset and pool~~ deleted: the deployer lists the launch markets and pools during deployment, then `KeelLedger.seal()` ends listing for ever (C10) | — | — | — | — |
| 32 | ~~Pause new borrows and everyday swaps~~ deleted (FORMAL_SAFETY C6) | — | — | — | — |
| 33 | ~~Change one admin member or the reporter set~~ deleted | — | — | — | — |
| 34 | ~~Post a reference (`PriceBrake.postReport`)~~ deleted (FORMAL_SAFETY C6, AUDIT S1-4) | — | — | — | — |
| 34b | Seal the deployment (`KeelLedger.seal`) | the deployer, once, after every module is wired | afterwards `listMarket`, `listPool`, every `wire` and `seal` revert for everyone | — | deployer → wired check → fx |
| 35 | ~~Fire the tripwire (`Tripwire.fire`)~~ deleted (FORMAL_SAFETY C3, C9): the NUMS-key canary could not detect key-recovery breaks | — | — | — | — |
| 36 | Agent repay / swap-to-repay (M5) | AGENT (`msg.sender == agentOf(account)`) | repay from own balance; swap only inside the everyday price band and only to repay; never sends | — | agent → X → fx |
| 37 | Set agent (`setAgent`) / remove (`removeAgent`) | EQ / M (shrink-only, row 19) | — | set: Fz; remove: — | — |
| 38 | Cancel with the pinned key while the chain key differs (`cancelWithPinnedKey`) | QR with pinned key supplied | any cancellable item | — | old-key Q → cancel |
| — | Upgrade code; move anyone's funds; edit an account; change a parameter; pause anything; list after the seal | **Nobody. No such function exists.** | | | |

### 6.3 Limits and rolling buckets (frozen)

Bucket ids match `LimitExceeded(which)`:

| id | Bucket | Charged by | Default per day | Per 30 days |
|---|---|---|---|---|
| 1 | eNew | E outflows to non-payees (internal, claimable, link, payRequest) | 100 | 500 |
| 2 | ePayee | E outflows to saved payees (all together) | 500 | 2,500 |
| 3 | eSwap | E swap notional (fUSD leg); E liquidity X-leg value | 500 | 2,500 |
| 4 | eLoss | E anchor-measured swap loss | 10 (= 2% of eSwap) | 50 |
| 5 | eBorrow | stock of wallet-key-originated debt (not a bucket) | ≤ 250 outstanding | — |
| 6 | qStranger | EQ instant outflows to non-payees and unsaved withdrawals; EQ swap anchor loss | 1,000 (fixed) | — |
| 7 | payeeRamp | EQ outflows to one payee in its first 7 days | 2,000 per payee (fixed) | — |
| 8 | total | every outflow by any authority, held items counted when queued | 25,000 (max 250,000) | — |

- **Windows.** A per-day limit is enforced over the current hour bucket plus the previous 24 (25 hourly buckets). A per-30-day limit is enforced over the current day bucket plus the previous 30 (31 daily buckets). Proof that no sliding window exceeds the limit: take any window W of 24 h and the last charge at time t inside it. When t was charged, the 25 buckets covered `[(⌊t/3600⌋ − 24)·3600, t] ⊇ [t − 24 h, t] ⊇ W ∩ (−∞, t]`, and the charge was accepted only if that sum was ≤ L. Test `buckets.no_sliding_window_exceeds_limit` (fuzz). Base doubt 13 is fixed.
- **Valuation.** Outflows of fUSD count at face value. Other assets count at `amount × max(spot, pO, high24)` (never undercounted; D10). Values are rounded up.
- **Monthly** = 5 × daily. **eLoss** = 2% of eSwap (D11). Raising eSwap therefore raises the loss allowance proportionally, and the README states the bound for the limits in force.
- **Raising** any limit needs EQ plus 48 h. **Lowering** needs only `msg.sender == account` (no session) and is instant. New accounts get `KeelParams.defaultLimits()`.
- **Cancels by the wallet key**: at most 3 per rolling 30 days (`useECancel`).

### 6.4 Holds (held queue in KeelPolicy)

- `queue(account, kind, content, delay)` stores `{account, kind, PENDING, queuedAt, readyAt = now + delay, expiresAt, keccak256(content)}` and emits `Held(…, content)`. Held SEND/WITHDRAW items escrow the exact supply shares in `KeelPolicy`'s ledger holder at queue time. The escrow keeps earning; the recipient gets the shares (send) or `amount` in tokens plus any leftover shares back to the owner (withdraw). Held outflows expire 7 days after `readyAt`. Expiry and cancellation return the escrow. Settings and recovery items do not expire.
- `execute(heldId, content)` is open to anyone. It checks state, readiness, expiry and the content hash, then KeelAccounts performs the effects by kind. Outflows and authority raises (SEND, WITHDRAW, SAVE_PAYEE, RAISE_LIMITS, SET_GUARDIANS, SET_SAFE) are refused while the account is frozen. They stay pending, so the owner can cancel them. Recovery and adoption items are never refused for admin, brake, pause or freeze reasons (I10).
- Who may cancel each kind: section 6.2, rows 10, 11, 18, 20, 22, 23, 24, 25, 27. `cancel*` never reverts because of freeze or pause state.

### 6.5 Sessions and freeze

- `sessionUntil[account]` (block number). It is set only by `startSession` (EQ) and cleared by `endSession`, `freeze`, `freezeFor`, `guardianFreeze`, recovery execution and `sheetMove`.
- `frozenUntil[account]` (timestamp). Owner freezes set `type(uint64).max`. A guardian freeze sets `max(current, now + 72 h)`. The sheet sets `max(current, now + 72 h)`. `unfreeze` (EQ) sets 0.
- While frozen (D30), the following are refused: every E action (no session), and EQ value-moving or authority-raising actions (rows 4, 5, 7, 8 off, 9–11, 14, 18, 20, 22, 23, 37 set), plus execution of held outflows and authority raises. Still allowed: `unfreeze`, every cancel, `repay`, deposits and `flush`, liquidation, the sheet, recovery and adoption execution, `noteKeyChange`, and the shrink-only actions of row 19 including `endSession`.
- A later chain-key change does **not** end an existing session. It stops EQ, QR and new sessions until adoption (row 27). The current session's E actions continue until it expires (design 6.11).

### 6.6 Value flows, step by step (what KeelAccounts calls)

`v` is the current share value (`KeelLedger.toShares` / `toAmount`). "Health rule" means `KeelCredit.requireHealthAfter(account, 20,000 for E or 10,000 for EQ)`, called only if the account has debt and the asset (or LP) is enabled collateral. Every flow starts with the authority checks of 6.1.

- **send(to, asset, amount, dest, memoHash, a)**:
  1. Refuse `to` ∈ {0, account, any Keel contract} (`BadDestination`). A deposit box is allowed (it is a deposit for its owner). Checking boxes would need the factory on the user path.
  2. `value = valueUsd(asset, amount)` (6.3).
  3. `hold = Policy.recordOutflow(account, to, value, dest, by, allowHold = (by == EQ))`.
  4. If `hold`: `shares = toShares(asset, amount, up)`; `Ledger.moveShares(asset, account, Policy.escrowHolder(), shares)`; `id = Policy.queue(account, SEND, abi.encode(to, asset, amount, dest, memoHash), 24 h)`; `Policy.setEscrow(id, asset, shares)`; return `id`.
  5. Else if `isOpen(to)`: `Ledger.transferValue(asset, account, to, amount)`.
  6. Else (claimable): `shares = toShares(asset, amount, up)`; `Ledger.moveShares(asset, account, ClaimDesk, shares)`; `ClaimDesk.createClaimable(account, to, asset, shares, amount)`.
  7. Health rule; emit `Sent`.
- **withdraw(to, asset, amount, dest, a)**: as send. E with `dest == NEW` is refused (`OutsideNeedsPayee`). The non-held path ends with `Ledger.withdrawTo(asset, account, to, amount)` (token transfer last). The held path escrows as in send.
- **createLink**: as send's claimable path with dest NEW, then `ClaimDesk.createLink(account, asset, shares, amount, secretHash)`.
- **execute(heldId, content)**: `item = Policy.consume(heldId, content)`, then by kind:
  - SEND: deliver the escrowed shares, by `moveShares(escrow → to)` if `to` is open, else `moveShares(escrow → ClaimDesk)` plus `createClaimable`.
  - WITHDRAW: `withdrawSharesTo(asset, escrow, to, shares)`. If the escrow is now worth more than `amount`, it withdraws `amount` and returns the excess shares to the owner.
  - SAVE_PAYEE, RAISE_LIMITS, SET_SAFE: Policy applies the stored values.
  - SET_GUARDIANS: `Guardians.applySet`.
  - RECOVERY_*: `Policy.clearOnMove(from)`, `Ledger.movePosition(from, B)`, `Pools.moveLP(from, B)`, close `from` (session cleared, `closed = true`), `Guardians.bumpRound(from)`. B is **not** opened automatically: B calls `open` with its own key, which keeps the position (D58).
  - ADOPT_*: re-check `pqcKeyStatus(account) == newHash` and not retired, then `retired[oldHash] = true`, `pinned = newHash`, `Guardians.bumpRound`.
- **sheetMove(account, preimage)**: `safe = Policy.consumeSheet(account, preimage)`; the safe account must still accept the account (`acceptAsSafe`, else `SafeNotAccepted`); `Policy.clearOnMove(account)` (pending outflows cancelled, escrow returned first; payees and agent cleared; limits kept); `Ledger.movePosition(account, safe)` (refused while the account has any debt, `Unhealthy`; supply shares only, never debt or collateral bits); `Pools.moveLP(account, safe)` (pool units only); clear the session; `frozenUntil = max(frozenUntil, now + 72 h)`. Nothing of the safe account other than its balances changes. The safe account opens later with its own key (it keeps the moved balances).
- **acceptAsSafe(account, on)**: msg.sender (the would-be safe account, any address) accepts or stops accepting `account`. `open` and `setSafeAccount` refuse a safe account that has not accepted the account (`SafeNotAccepted`, fix of FORMAL_SAFETY C1). A stolen key of the safe account gains nothing by accepting, because a move into it only adds balances.
- **repay(asset, amount)**: `Ledger.repay(asset, account, account, amount)`, `Policy.adjustEDebt(account, 0, repaidUsd)`, and `Credit.requireHealthAfter(account, 0)`, which only refreshes the ceiling attribution.
- **M1 deployments list only the fUSD market** (D69). Valuing other assets needs a pool oracle, so fETH, fBTC and WQOR are listed together with their pools from M2. In M1, `valueUsd` of a non-fUSD asset reverts `UnknownAsset`.

---

## 7. Signing text (frozen)

### 7.1 Why the base's 187-byte PqMessage is replaced for Keel

`PqMessage` is a fixed binary header (tag, chain id, contract, account, action type hash, payload hash, nonce, deadline). It is sound, but the Approver cannot show a human what a payload *hash* means. The user would be signing blind, which is the failure Keel exists to prevent. Keel therefore signs **plain ASCII text that the contract renders**. The text carries the same domain-separation fields as PqMessage (tag, chain, verifying contract, account, nonce, deadline) as labelled lines, plus every argument in readable form. Nothing signed is taken from calldata as bytes: the contract re-renders the text from the call's arguments. The precompile's tolerance of trailing ABI bytes therefore does not matter. PqMessage stays in `contracts/base` for the base tests and is unused by Keel.

### 7.2 One function, two uses

`KeelAccounts.render(account, call)` = `KeelRender.render(address(KeelAccounts), account, call)`. When KeelAccounts verifies an EQ/QR call, it computes `text = KeelRender.render(address(this), account, msg.data)`. That is **the same function on the same calldata** the Approver queried by `eth_call`. The renderer never reads the `PQAuth.sig` bytes, so the calldata with an empty signature (what the Approver sees) and the calldata with the signature (what is sent) render identically. The renderer reads only immutables and KeelLedger's append-only asset registry, so the result does not depend on the block. Text and signed bytes cannot diverge. The TS encoder (`sdk/keel/render.js`) is an independent re-implementation, used by the Approver as a cross-check and by test L6.

### 7.3 Grammar

- Bytes: ASCII 0x20–0x7E only; lines separated by LF (0x0A); **no trailing LF**; total ≤ 1,024 bytes (`TextTooLong` → renderer reverts).
- Line 1: `KEEL v1 <TAG>`.
- Line 2: `Chain <chainid> (<name>)`, with name `QoreChain Diana` for 9800 and `Local test chain` for 31337 (D6).
- Line 3: `App <EIP-55 address of the verifying contract>`.
- Line 4: `Account <EIP-55 address>`.
- Lines 5…: the action's fields, in the fixed order of 7.4.
- Second-to-last: `Nonce <decimal>`. Last: `Valid until block <decimal>`.
- **Amount** = decimal integer part (no separators, no leading zeros, `0` if zero) + `.` + fraction digits with trailing zeros trimmed but at least 2 digits, + one space + symbol. Every significant digit is printed; nothing is rounded. Examples: `1250.00 fUSD`, `0.099371 fETH`, `0.000000000000000001 fETH`.
- **Address** = `0x` + 40 hex digits in EIP-55 case. **Hash** = `0x` + 64 lowercase hex digits. **Integer** = decimal. **Bool** = `YES` / `NO`.
- No state-dependent figures appear in the signed text (no "today 1,250 of 25,000", no current limits). The Approver shows those below its "not part of what you sign" line (D3).
- The destination type is an assertion the contract checks: `SAVED PAYEE` requires an active payee, and `NEW` applies the new-destination rules.
- ML-DSA signatures are not unique (hedged ones also verify), so uniqueness comes only from the nonce. Keel signs deterministically (`extraEntropy: false`, D42).

### 7.4 Templates (fields after line 4, before Nonce)

| Function | TAG | Field lines (exact labels, in order) |
|---|---|---|
| `open` | `OPEN ACCOUNT` | `Key <hash>` (keccak of the key being pinned) · `Recovery sheet tip <hash or none>` · `Safe account <addr or none>` |
| `startSession` | `START SESSION` | `Wallet key may act until block <n>` |
| `freezeFor` | `FREEZE` | — |
| `unfreeze` | `UNFREEZE` | — |
| `send` | `SEND` | `Amount <amt>` · `Token <addr>` · `To <addr>` · `Destination type SAVED PAYEE` or `Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)` · `Memo <hash or none>` |
| `withdraw` | `WITHDRAW` | `Amount` · `Token` · `To` · `Destination type …` (as send) · `Leaves Keel to an outside address` |
| `createLink` | `CREATE PAY LINK` | `Amount` · `Token` · `Link <secretHash>` |
| `payRequest` | `PAY REQUEST` | `Request <id>` · `Destination type …` |
| `swap` | `SWAP` | `Pool <SYM>/fUSD` · `Pay <amt>` · `Receive at least <amt>` |
| `addLiquidity` | `ADD LIQUIDITY` | `Pool` · `Add at most <amt X>` · `Add at most <amt fUSD>` · `Receive at least <lp> pool units` |
| `removeLiquidity` | `REMOVE LIQUIDITY` | `Pool` · `Remove <lp> pool units` · `Receive at least <amt X>` · `Receive at least <amt fUSD>` |
| `zapIn` | `ZAP INTO POOL` | `Pool` · `Pay <amt>` · `Receive at least <lp> pool units` |
| `borrow` | `BORROW` | `Borrow <amt>` · `Token <addr>` |
| `setCollateral` | `COLLATERAL` | `Collateral <SYM>` or `Collateral <SYM>/fUSD pool units` · `Use as collateral YES/NO` |
| ~~`setLiquidatorMode`~~ | ~~`LIQUIDATOR MODE`~~ (deleted, FORMAL_SAFETY C2) | — |
| `savePayee` | `SAVE PAYEE` | `Payee <addr>` · `Label <hash or none>` · `Usable 24 hours after this is included; first 7 days at most 2000.00 fUSD a day` |
| `setLimits` | `SET LIMITS` | `To new people per day <amt fUSD>` · `To saved payees per day` · `Swaps per day` · `Borrowing limit (all debt)` · `All sending per day` · `Any raise takes effect only after 48 hours, cancellable` (Amendment 10) |
| `cancel` / `cancelFor` / `cancelWithPinnedKey` | `CANCEL` | `Cancel held item <id>` |
| `setGuardians` | `SET GUARDIANS` | `Guardians needed <k> of <n>` · `Guardian <i> <addr>` (i = 1..n, in calldata order) · `Waits 72 hours, cancellable` |
| `setSafeAccount` | `SET SAFE ACCOUNT` | `Safe account <addr>` · `Recovery sheet tip <hash>` · `Replacing an existing safe account waits 14 days` |
| `proposeKeyAdoption` (old key) | `ADOPT KEY` | `Old key <hash>` · `New key <hash>` · `Waits 72 hours, cancellable` |
| (new key, `renderNewKey`) | `NEW KEY POSSESSION` | `Old key <hash>` · `New key <hash>` |
| `setAgent` | `SET AGENT` | `Agent <addr or none>` · `Agent may only repay from your balance; it can never send` |
| `Guardians.startLostKey` (owner) | `LOST KEY RECOVERY` | `Move everything to <addr>` · `Recovery round <r>` · `Waits 72 hours with a guardian, 14 days without` |
| `Guardians.guardianFreeze` | `GUARDIAN FREEZE` | `Guardian <addr>` · `Freeze for 72 hours` |
| `Guardians.guardianCancel` | `GUARDIAN CANCEL` | `Guardian <addr>` · `Cancel held item <id>` |
| `Guardians.approveRecovery` | `GUARDIAN RECOVERY` | `Guardian <addr>` · `Move everything to <addr>` · `Recovery round <r>` |
| `Guardians.approveLostKey` | `GUARDIAN LOST KEY` | `Guardian <addr>` · `Move everything to <addr>` · `Recovery round <r>` |
| `Guardians.approveKeyAdoption` | `GUARDIAN ADOPT KEY` | `Guardian <addr>` · `New key <hash>` · `Recovery round <r>` |

The tag is unique per function, so a text signed for one function can never verify in another. For guardian texts, `App` is the Guardians address and the nonce is the guardian's. (The admin texts `KEEL v1 ADMIN ...` and the price report `KEEL PRICE v1` were deleted with AdminQuorum and PriceBrake, FORMAL_SAFETY C6: no Keel contract signs or verifies anything but account and guardian texts.)

Example (fUSD with 6 decimals):
```
KEEL v1 WITHDRAW
Chain 9800 (QoreChain Diana)
App 0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed
Account 0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359
Amount 1250.00 fUSD
Token 0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB
To 0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb
Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)
Leaves Keel to an outside address
Nonce 42
Valid until block 10812500
```

### 7.5 Nonce and deadline rules

- Nonces are bitmap nonces per account (`word = n >> 8`, `bit = n & 255`; PqNonces layout). The SDK picks the lowest unused nonce in word 0, then word 1, and so on (warm-slot gas). `invalidateNonces(word, mask)` (E) burns pending ones. Guardians have their own bitmap per guardian address.
- `deadlineBlock`: valid while `block.number ≤ deadline`; must be ≤ `block.number + 2,520` (≈ 1 h) for EQ/QR and ≤ `+ 60,500` (≈ 24 h) for G and A (D7). Holds and delays use `block.timestamp` (a stale timestamp only lengthens them; BASE question 1).

### 7.6 Parity (test L6)

The render parity tests (`test/app/render/render*.test.js`; 100,000 calls with `RENDER_PARITY_FULL=1`, 6,000 by default) generate random calls across every template (random amounts including 0, 1 and max uint, every asset, random addresses, random nonces and deadlines). For each it compares `KeelAccounts.render` (or `Guardians.render`) with `sdk/keel/render.js`, byte for byte. It also checks: ASCII-only, ≤ 1,024 bytes, no trailing LF, and the fact that the text ignores the `sig` bytes (same text with sig empty and with 4,627 random bytes).

---

## 8. Pricing, exit value, borrowing, liquidation

### 8.1 Oracle (per pool, in KeelPools)

- **First touch in a block, before any trade**: with `Δt = now − lastTs`, `cumLnP += ln(p_last)·Δt` and `cumLnK += ln(k_last)·Δt`, where `p_last = y/x` and `k_last = x·y` as of the end of the previous touched block. If `now − lastObsTs ≥ 360 s`, the next slot of the 64-slot ring gets `(now, cumLnP, cumLnK)`. Coverage is 64 × 6 min = 6.4 h.
- **TWAP**: `twap = exp((cumLnP_now − cumLnP_obs) / (now − obs.ts))`, using the newest observation with `ts ≤ now − 1,800`; its window is 30–36 min.
- **Speed-limited price**: `pO' = clamp(twap, pO / f, pO · f)` with `f = 1.1^(Δt/1800) = expWad(lnWad(1.1)·Δt/1800)`.
- **k6h**: the same construction on `cumLnK` with a 6 h window (oldest observation if the pool is younger).
- **Hourly anchor buckets** (25, indexed `⌊now/3600⌋ mod 25` with a stamp): each poke updates the bucket's `min pO`, `max pO` and `min kNow`. `low24` / `high24` / `kMin24` = min / max / min over buckets whose stamp is within the last 25 hours, **including the current computed values**.
- **Warm-up**: a pool younger than 30 minutes refuses E swaps, E liquidity and borrowing against it (`PriceProtection`). `pO` starts at the first LP's spot.
- Views (`oracle(p)`) compute everything "as of now" without writing, so KeelCredit can read health without poking.

### 8.2 Units

A price is `p = y/x` scaled by 1e18 (fUSD base units per X base unit). Depth is `k = x·y` (base units², uint256). Square roots use OpenZeppelin `Math.sqrt` on `k_r·p_r/1e18` and `k_r·1e18/p_r`; logs and exps use `FixedPointMath.lnWad` and `expWad` (int256 Wad; prices below 1 Wad give negative logs, which is fine).

### 8.3 References (design 6.5, frozen)

| Use | p_r | k_r |
|---|---|---|
| New borrow, collateral off, collateral reduction by any action, H_CF | collateral: `min(spot, pO)`; debt: `max(spot, pO)` | `min(kNow, kMin24)` |
| Liquidation eligibility, sizing, pool-sale minOut, H_LT | `pO` | `min(kNow, k6h)` |
| Ceilings | `pO` for the side conversion | `kMin24` |
| Calm-market check (borrow) | spot vs `pO` within 2% on every pool of the account's enabled collateral and debt (D19) | — |

### 8.4 Swap guards (KeelPools.swap)

- **EVERYDAY** (E):
  - pre-trade `|spot − pO| ≤ 0.5%·pO`;
  - `amountIn ≤ 2%` of the input-side curve reserve;
  - `anchorOut` = for buy-X `Δin·(1 − fee)·1e18 / low24`, for sell-X `Δin·(1 − fee)·high24 / 1e18`;
  - `out ≥ 99%·anchorOut` (`PriceProtection`);
  - `anchorLossUsd = max(0, anchorOut − out)`, valued at low24 for buys;
  - (the former "not braked, not paused" conditions were deleted with the brake and the pause, FORMAL_SAFETY C6).
  - Price impact counts as anchor loss (it is real loss against a fair price). In a flat market the 99% fill rule therefore caps an E swap near 1% of depth (D67).
- **STRONG** (EQ): `amountIn ≤ 10%` of depth; `out ≥ minOut`; `anchorLossUsd` is computed the same way and charged to qStranger (D12).
- **AGENT** (M5): EVERYDAY price rules, no notional accounting, output used only to repay.
- **LIQUIDATION**: `out ≥ minOut` only.

### 8.5 Borrowing (KeelCredit.borrow)

The checks, in this order:

1. Listed, `borrowEnabled` (a constant of KeelParams; there is no pause).
2. Calm market (8.3).
3. Debt after ≥ 50 fUSD-equivalent.
4. Health after at the borrow reference: H_CF ≥ 1.00 (EQ) / ≥ 2.00 (E).
5. E only: `eDebt + value ≤ eBorrowMax` (value of the borrow in fUSD at `max(spot, pO)`).
6. **Collateral ceilings**: an account's whole debt value (at the borrow reference) is attributed to **every** enabled volatile collateral (assets and LP's X), which is conservative (D17). The per-account snapshot and the attributed mask are refreshed on every borrow, repay, liquidation, collateral toggle and value-reducing action. For each attributed X: `used_X ≤ ceilingBps_X × √(kMin24_X · pO_X)` (fUSD side of kMin24).
7. **Volatile-debt ceiling** (D18): `debt in X ≤ ceilingBps_X × √(kMin24_X / pO_X)` (X side).
8. **Utilisation cap and buffer on projected cash** (`cash − amount`, D16): `U_after ≤ borrowCapU` (85% fUSD, 75% volatile) and `cash − amount ≥ 30% × poolOwnedSupply(a)`.
9. Ledger `borrow` (in place: debt shares up, supply shares up, cash unchanged).

Withdrawals are never refused by U cap or buffer; they take whatever cash there is (`InsufficientCash` otherwise).

Repays reduce `eDebt` first (D21).

### 8.6 Liquidation (KeelCredit.liquidate)

- **Eligible**: H_LT < 1 at the liquidation reference; `noteUnhealthy` recorded `notedAt ≤ now − 1,800`; still H_LT < 1 now. (The brake condition of D25 was deleted with PriceBrake, FORMAL_SAFETY C6.) `noteUnhealthy` never reverts and clears `notedAt` when the account is healthy. Keepers call it, then return ≥ 30 minutes later.
- **Size** (marginal-price linearisation at `pO`, D60): with `Cv = Σ LT·V`, `Dv = Σ C` at the liquidation reference and `LT_c` the seized collateral's LT, `r = (1.10·Dv − Cv) / (1.10 − LT_c·(1 + d))`, clamped to `[0, debt]`, `≤ maxRepay`, and to the value of ≤ 25% of that collateral. In mode B, `d` in the formula is the sale cost: pool fee plus keeper fee, 1.3%. For LP collateral, `LT_c = lpLtBps`, and an LP unit is valued at `(v(σX)·pO + v(σU)) / L`. If the debt is < 100 fUSD, `r` = the whole debt. Because exit value is concave in q, the realised H after is ≥ 1.10 (slight over-coverage). Tests accept `1.10 ≤ H_after ≤ 1.15` unless the 25% clamp binds.
- **Mode A (repay and take): deleted** (FORMAL_SAFETY C2). It let an account's wallet key repay another account's debt from its own balance and take collateral valued at `pO`, unmetered. The pool sale below is the only liquidation; the caller's balance is never used.
- **Dust rule**: when the remaining value of the seized collateral is below 100 fUSD at the liquidation reference, the 25% clamp does not apply and the whole collateral may be taken, so a position can always reach zero collateral, and then `socialise`.
- **Mode B (pool sale, no capital)**: sell `q` of the collateral into its pool with `minOut = quote × 0.97`. The quote is taken at the liquidation reference and pays the normal pool fee: `y_r·q·(1 − φ) / (x_r + q·(1 − φ))`. Then: repay from the proceeds, and pay the caller `max(1% of r, 0.50 fUSD)` from the proceeds. The caller's Keel account is credited if open, otherwise tokens go to `msg.sender` (D24). The rest stays with the borrower. LP collateral is unwound first (`liquidationUnwind`), then the X leg is sold. For fUSD collateral against X debt, fUSD is sold for X.
- **Fee asset**: the keeper fee is paid in the asset of the proceeds, valued at `pO`.
- **Bad debt**: when an account has debt and every enabled collateral balance (assets and LP units) is zero, `socialise` (ANY) charges the reserve first, then lowers `LF_a` by `L / (S·I·LF)` and emits `LossSocialised`. `I` never falls. Pools are rescaled (`onLoss`).

### 8.7 Price brake (deleted)

Deleted with `PriceBrake` and the reporter role (FORMAL_SAFETY C6, AUDIT S1-4). It could only delay everyday swaps and liquidations (at most 12 h per 48 h per asset) when a 2-of-3 reporter set saw the pool more than 3% away from a reference; it never moved money. No measured bound depended on it (the honest-borrower table, the thief bounds and the invariant campaign were re-run without it). What remains is automatic and role-free: the 30-minute flag before a liquidation (8.6), the everyday price band, fill rule and depth caps (8.4), and the warm-up of a new pool.

### 8.8 Savers' stated maximum loss

`statedMaxLoss(fUSD) = Σ_X ceiling_X − reserve_fUSD`. `statedMaxLoss(X) = debtCeiling_X − reserve_X`. The design's example: fETH and fBTC at 90,000 a side and WQOR at 45,000 give 4,500 + 4,500 + 1,125 − 2,000 = **8,125** fUSD. The Earn screen shows it with its share of savings. Model test `ceilings.design_8125`.

---

## 9. Parameters (fixed in code)

Every value below is a constant in `KeelParams` (no setter, no storage; FORMAL_SAFETY C6). After sealing, no address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either. Launch values (design 6.5):

| Market | R1 | U* | R2 | ρ | CF | LT | Ceiling | Borrow U cap | Buffer |
|---|---|---|---|---|---|---|---|---|---|
| fUSD | 6% | 80% | 100% | 10% | 80% | 85% | — | 85% | 30% |
| fETH, fBTC | 4% | 70% | 150% | 10% | 50% | 60% | 5% of kMin24 side | 75% | 30% |
| WQOR | 4% | 60% | 200% | 10% | 40% | 50% | 2.5% | 75% | 30% |
| LP (X/fUSD) | — | — | — | — | 60% | 70% | X leg in X's ceiling | — | — |

Swap fee is 30 Bps (5 to the reserve). Liquidation: 1.10 target, 25% per call, discount 2–10%, keeper fee 1% (min 0.50), pool-sale slippage 3%, 30-min delay.

The hard bounds the deleted admin setters enforced (R1 ≤ 10%, R2 ≤ 300%, U* ∈ [50%, 95%], ρ ≤ 20%, volatile CF ≤ 60% and LT ≤ 70% with a gap ≥ 8 points, LP CF ≤ 70%, ceilings ≤ 10%, fee ∈ [5, 100] Bps with protocol share ≤ 1/3, U cap ≤ 95%, buffer ≥ 10%, default limits within the row-20 maxima) all hold for the fixed values (`params.fixed_values_inside_the_deleted_setters_bounds`); nothing was loosened. Default limits apply to new accounts only, as before. Listing happens only during deployment (the launch ids 0..3 and pools 0..2, deployer only), and `KeelLedger.seal()` ends it.

- **No upgrade, no fund movement, no pause, no parameter change.**

Tests `params.launch_values_table`, `params.no_function_can_change_anything (ABI and bytecode)`, `params.values_identical_after_a_year_and_any_calls`.

---

## 10. Gas budget

Measured inputs (design and base):
- A minimal ML-DSA-checked action costs about **215k–326k gas**. The low end matches the EIP-7623 floor of a tx carrying only the signature (key by reference); the high end matches pq-permit's measured 286k–321k with the key in calldata.
- Passing the key by reference saves about **104k**: 2,592 key bytes × 40 gas of floor.
- The `pqcVerify` execution upper bound is **175,254** (BASE §1), and QorePQC refuses to call it with less than **260,000** left.
- QoreChain bills ≥ 50% of the gas limit, so the SDK sets `gasLimit = eth_estimateGas × 1.15`.

Calldata of an EQ action is about 4,627 (sig) + 300–700 (arguments) bytes, almost all non-zero:
- standard cost ≈ 16 × 5,100 ≈ 82k;
- EIP-7623 floor (if active on Diana) ≈ 21,000 + 40 × 5,100 ≈ 225k.

Billed = max(21,000 + standard calldata + execution, floor). EQ execution adds roughly `pqcKeyStatus` (2,752-byte return, est. ≤ 15k) + memory/ABI for the 7.6 KB verify call (≈ 10k) + render (est. 30–60k) + the action, so execution dominates and the floor does not bind.

Budgets (tx gas, EST; test L9 replaces each with a measurement.):

| Action | Authority | Budget | Basis |
|---|---|---|---|
| send (internal / claimable) | E | 150k | ledger moves + 2–3 bucket updates |
| withdraw to payee | E | 160k | + token transfer |
| swap | E | 230k | oracle poke + anchor buckets + 2 share moves + buckets |
| add / remove liquidity | E | 260k | fold + pro rata + buckets |
| borrow | E | 330k | health over ≤ 7 collateral + ceilings + calm checks |
| repay | M | 90k | |
| startSession | EQ | 420k | Q (≈ 175k + 25k + render 40k) + calldata 82k + 21k |
| withdraw / send to NEW | EQ | 470k | as startSession + policy + token |
| swap any size | EQ | 520k | |
| borrow within CF | EQ | 600k | |
| savePayee, setLimits, setGuardians, setSafeAccount | EQ | 480k | + queue write |
| open | EQ | 460k | |
| execute held item | ANY | 150k (outflow) – 400k (recovery move, 4 markets + 3 pools) | |
| liquidate mode B | ANY | 650k | noteUnhealthy + sizing + unwind + sale + repay |
| guardian approval | G | 450k | |
| sheetMove | W | 350k | movePosition over 4 markets, moveLP over 3 pools |
| price report | R ×2 | 700k | two `pqcVerify` (2 × 175k) + calldata 2 × 4,627 bytes |

**Window value (measured, DEPLOY_RUNBOOK §1, §2.4).** `max_value` counts `gasLimit × maxFeePerGas` of every admitted tx, not the fee actually paid. At `maxFeePerGas` = 212.5 gwei, that is about 0.06 QOR per E tx (250k × 1.15) and about 0.12 QOR per EQ tx (500k × 1.15). The design's "200 txs, 5 QOR" is therefore impossible. Session defaults (D71): `blocks` 15,000 (≈ 6.0 h at 1.433 s), `max_txs` 120, `max_value` 12 QOR (≈ 120 E txs or 100 mixed), user-adjustable up to 20 QOR. The faucet gives 100 QOR per 24 h, and the cap is not spent. **pqcVerify input size**: Diana's `precompile_input_max_bytes` is 16,384. A Keel verify call is 4 + 7,219 (key + sig) + ≤ 1,024 (text) + ABI words ≈ 8.5 KB, inside the limit (enforced by `MAX_TEXT_BYTES`).

---

## 11. Contract size plan (EIP-170: 24,576 bytes runtime)

| Contract | EST runtime | Plan if over |
|---|---|---|
| KeelAccounts | 18–24 KB (risk) | All logic lives in Policy/Credit/Pools/Ledger/Render; Accounts only authenticates and forwards; a shared internal `_auth` for E/EQ. If still over: M4/M5 entry points (`setGuardians`, `setSafeAccount`, `proposeKeyAdoption`, `cancelWithPinnedKey`, agent functions, requests) move to `KeelAccountsExt`, reached by `fallback()` → `delegatecall`, with an ERC-7201 namespaced storage struct defined in `contracts/app/lib/AccountsStorage.sol` from day one. Guardians then leaves the user-path target list (2.2) |
| KeelRender | 16–24 KB (risk) | Split into `KeelRenderMoney` (M1–M3 templates) and `KeelRenderPeople` (M4 templates) behind a 30-line dispatcher; same rule for the target list |
| KeelPools | 16–22 KB | Oracle maths into an internal library; if still over, a separate `KeelOracle` contract written only by KeelPools |
| KeelLedger | 14–20 KB | — |
| KeelCredit | 16–22 KB | `RiskLib` internal; liquidation path into `KeelLiquidator` (called only by KeelCredit) if needed |
| KeelPolicy | 14–18 KB | — |
| KeelParams | 8–12 KB | — |
| Guardians | 12–18 KB | — |
| ClaimDesk, DepositBox(Factory) | < 10 KB each | — |
| KeelLens | any | split freely (never a tx target) |

Test `test/app/size.test.js` asserts `deployedBytecode.length / 2 − 1 ≤ 24,576` for every contract in `contracts/app` and prints the margin. It runs with the full suite. `allowUnlimitedContractSize` is never enabled. If stack-too-deep appears, the fix is a per-file `overrides` entry with `viaIR: true` in `hardhat.config.js`.

---

## 12. Failure behaviour

| Condition | Behaviour | Test |
|---|---|---|
| Precompile returns empty (mainnet), 31 or 64 bytes, the word 2, or reverts; < 260k gas | Every EQ/QR/G/A/R path reverts `PrecompileUnavailable` / `LowGas` (QorePQC, unchanged). E actions inside an existing session, repay, deposits, liquidation, cancels by E and the sheet keep working. New sessions are impossible | L5 `failclosed.*` per mode |
| `pqcKeyStatus` shows a different key | EQ, QR and new sessions revert `KeyChanged`; `noteKeyChange` emits; adoption (row 27) is the only way back; the existing session runs out | `keychange.*` |
| Deploy on a chain other than 9800/31337, or the known-answer test fails | Constructor reverts `WrongChain` / `KnownAnswerFailed`. KeelAccounts' constructor takes `(ledger, policy, render, pools, credit, claimDesk, guardians, params, katPk, katSig, katMsg)`. It verifies the valid vector (must be true) and the same vector with one bit of `katMsg` flipped (must be false). Module addresses of later milestones may be `address(0)`, and the functions that need them revert `Unauthorized` until a later deployment supplies them | `deploy.refuses_9801`, `deploy.kat_*` |
| ~~Admin pause, brake~~ | Deleted (FORMAL_SAFETY C6): nothing can pause or delay any action beyond the automatic guards | `pools.everyday_paths_have_no_switch`, `credit.liquidation_only_waits_the_automatic_30min_flag` |
| ~~Tripwire fired~~ | Deleted with the tripwire (FORMAL_SAFETY C3, C9). No global switch disables exits; a user's own path away from a suspected break is the recovery sheet (`sheetMove`) | — |
| Freeze | 6.5 | `freeze.*` |
| Stalled clock / stale timestamp | Signed deadlines and session ends are in blocks, so they cannot be stretched. Holds only lengthen. The oracle's speed limit is per elapsed second: after a halt, `pO` can catch up to a TWAP built from pre-halt prices, which a manipulator could not trade during the halt | `clock.stale_timestamp_*` |
| Zero liquidity / empty pool | Swaps revert `NoLiquidity`; exit value 0 (no borrowing power); the pool sale fails minOut, so the position waits (bad debt can grow) until liquidity returns; mode A, which worked without liquidity, was deleted (FORMAL_SAFETY C2) | `zero_liquidity.*` |
| LPs withdraw depth | Exit values fall with `min(kNow, k6h)`: positions may become liquidatable after 30 min; partial liquidation to 1.10 bounds the loss (risk R7) | `depth_drain.partial_only` |
| Rounding dust | Table 5.3; I1 with a 2-unit margin; `rounding.round_trip_never_gains` | L7 |
| Reentrancy | KeelLedger sets a transient flag around every token call, and every ledger mutator and every KeelPools/ClaimDesk/Credit mutator refuses while it is set (`Reentrancy`). Entry functions of KeelAccounts also carry a transient `nonReentrant`. If W14 shows TSTORE unavailable, a storage flag is used (+≈ 5k gas) | `reentrancy.hook_token_cannot_reenter` (a hook token in tests) |
| Fee-on-transfer token | Inflows credit the measured delta. Outflows would deliver less to the recipient, so listing policy excludes such tokens. The four launch tokens are checked by R3 (a test transfer at deploy: received == sent, else the deploy script stops) | `token.fot_credits_received` |
| Non-standard ERC-20 returns (no bool, false) | SafeERC20 everywhere | `token.no_return_ok`, `token.false_return_reverts` |
| Rebasing / blacklisting / pausable token | Excluded at listing; a token that pauses blocks only its own withdrawals; positive rebase → sweep to reserve; negative rebase would break I2 (excluded) | — |
| Native QOR at a box | `wrapNative` → WQOR, then flush | `box.native_wrap` |
| Tokens sent to the account address itself | Not Keel's; the UI and contract refuse withdrawals to self (`BadDestination`) | `withdraw.refuses_self` |
| Utilisation 100% / no cash | Withdrawals revert `InsufficientCash` for the unavailable part; rates rise along R2; borrowers repay; nothing else pauses | `cash.withdraw_limited_by_cash` |

---

## 13. The thief bounds: rule and proving test

Default limits; pools as in the design (30 fETH / 90,000 fUSD). The thief tests that exist are `test/app/accounts/thief*.test.js` and `test/app/policy/thief.test.js` (local, window modelled), `test/model/thief.adv.test.js` (model), and the live gates in `docs/LIVE_GATES.md`. Each path is a named test with its expected error and the running total.

| If someone has… | Bound | Enforcing rules | Proving tests |
|---|---|---|---|
| Only the wallet key, logged out | **0** | Contract: every E action checks S (`NoSession`); `startSession` needs Q. Chain: no window (W2, W3) | `thief.loggedout.<every function>` refused (`NoSession`, `PhoneKeyRequired`, `BadSignature`); live P1 |
| Only the wallet key, logged in, normal market | **110 / day, 550 / 30 days** = eNew 100 (500) + eLoss 10 (50) | rows 3, 6, 10, 11; buckets 1 and 4; E cannot withdraw to unsaved (`OutsideNeedsPayee`), save payees, raise limits, liquidate (`NotLiquidator`), set agent, or set safe (`PhoneKeyRequired`); E borrow ≤ 250 stays in the balance; E liquidity within the band | `thief.session.new_people_101st_refused` (`LimitExceeded(1)`), `thief.session.withdraw_unsaved_refused`, `thief.session.borrow_251st_refused` (`LimitExceeded(5)`), `thief.session.swap_outside_anchor_refused` (`PriceProtection`), `thief.session.save_payee_refused`, `thief.session.raise_limit_refused`, `thief.session.liquidate_with_victim_refused`, `thief.session.total_le_110` (sum over all paths), `thief.session.month_le_550` (30 simulated days) |
| …and a price held manipulated for > 24 h (there is no brake) | **≤ 600 / day, ≤ 3,000 / 30 days** (whole eSwap notional + eNew) | bucket 3 caps notional | `thief.manipulated.whole_swap_allowance_max` (model scenario: ×2 push held 25 h) |
| …and a colluding saved payee | **+ 500 / day, + 2,500 / 30 days** | bucket 2 | `thief.payee_colludes.plus_500` |
| Only the Approver key | **0** alone (every EQ needs M; QR paths cannot move value). With 1 guardian: everything after 72 h unless the owner or another guardian cancels. With no guardians: after 14 days unless the owner cancels | rows 24, 25; holds | `thief.approver_only.no_value_moves`, `thief.approver_only.lostkey_held_14d_cancellable` |
| Both keys | **≤ 1,110 in the first 24 h** = eNew 100 + qStranger 1,000 (shared by EQ NEW sends, unsaved withdrawals and EQ swap anchor loss, D12) + eLoss 10. Then + 2,000 / day per newly saved payee from day 2 if nobody cancels; the sheet moves everything to safety at any moment | buckets 1, 4, 6, 7; holds | `thief.both.first24h_le_1110` (includes EQ swaps into a pushed pool: `thief.both.eq_swap_loss_counts_stranger`), `thief.both.payee_ramp_day2`, `thief.both.sheet_rescues` |
| k guardians together | everything after 7 days unless the owner cancels | row 24 | `guardians.collusion_cancellable` |
| The recovery sheet | everything (as with a seed phrase): the safe account's keys derive from it | row 26 | `sheet.moves_only_to_safe` |
| ~~The admin quorum, the reporters~~ | Deleted (FORMAL_SAFETY C6). The deployer, after the seal: nothing (no function it can call that a stranger cannot) | 6.2 row 34b | `sealed.every_function_of_every_contract_deployer_equals_stranger`, `invariants.c10_fixed_sealed_deployer_has_no_power` |
| A rich, patient outsider against savers | ≤ statedMaxLoss (8,125 fUSD at the example depths) | ceilings 8.5 | `ceilings.bad_debt_le_ceiling` (model + contracts, the design's crash table) |
| …against an honest borrower | a partial liquidation at a manipulated price: ≈ 906 on a 5-fETH position at health 2.0, needing 45% of the pool held ≥ 3.5 h (the brake that pushed this to ≥ 12 h was deleted) | 8.6 | `liquidation.honest_partial_906` |

The "before" picture is `test/experiments/baseline-drain.test.js` against `contracts/baseline` (6,000 of 6,000 taken; `docs/EXPERIMENT_BASELINE.md`). A script running the same paths against Keel (`scripts/thief-demo.js`) was planned and not built; the web app's Thief view runs them against the live deployment (`docs/LIVE_APP_RUN.md`).

---

## 14. Open risks and the test that settles each

| # | Risk | Effect if bad | Settling test | Fallback |
|---|---|---|---|---|
| R1 | W2: a window opens with an ML-DSA signature by a key other than the registered one | Chain half of "0 when logged out" false | W2 live | Contract session still holds; README says "the contract refuses"; report to organisers |
| R2 | W3: the wallet key alone can re-register, rotate or migrate | Same as R1; also, the attacker's key appears as a "key change" | W3 live | Pinned hash + `KeyChanged` stops EQ/QR; adoption needs the old key or guardians |
| R3 | W4: internal calls / precompiles are scoped | EQ fails unless 0xa01/0xa02 and internal contracts are listed | W4 live (runbook U5). Docs say targets match the **tx recipient** only, and a Pocket Drop tx shows a window-admitted call reaching pqcVerify underneath (runbook §2.5): likely fine, still unmeasured | The 15-address list (2.2); keep ≤ 16 |
| R4 | W8: the browser cannot co-sign `MsgOpenEVMWindow` | No browser login | Runbook U1/U2 (`diana-setup.mjs register`, `window`); the in-page encoder is byte-identical to the official one, and broadcast needs the `/lcd` rewrite | `cli-helper` provider (`scripts/diana-setup.mjs`), disclosed |
| R5 | W7: `pqcVerify` gas in a tx > 175k, or deterministic signatures refused inside txs | Gas budgets or LowGas | W7 live | Raise limits; keep deterministic (the chain's Cosmos lane requires deterministic) |
| R6 | Contract size | Deploy fails | `size.test.js` each phase | Section 11 splits |
| R7 | Depth withdrawal triggers liquidations of honest borrowers (exit value falls with depth, not price) | Borrower loses the discount on slices | `depth_drain.partial_only`, model scenario `lp_exit_then_liquidate` | Partial to 1.10 and the 30-minute delay; documented |
| R8 | Everyday swaps refused in trending markets (24 h anchor) | UX friction | `anchor.trending_market_refusal_rate` (model, 30-day synthetic path) | Display "price moved today: approve larger swaps"; EQ path |
| R9 | Render gas higher than estimated | EQ budgets | L9 | Optimise ClearText (precomputed EIP-55 of immutables) |
| R10 | lnWad/expWad precision or overflow at extreme prices | Oracle error | `math.ln_exp_fuzz` vs model | Clamp prices to [1e-12, 1e30] Wad on listing |
| R11 | Self-looping borrow-in-place pushes U to the cap (griefing new borrowers) | Borrow DoS, cost = spread to the griefer | `griefing.loop_borrow_cost` | Accept and document (the R-slopes are fixed; a new deployment is the only way to change them) |
| R12 | W14: TSTORE unavailable | Lock fails | Runbook: TSTORE/TLOAD work in `eth_call` (measured); in-tx with the first deploy | Storage flag |
| R13 | W15: the organiser's detector misses the precompile references | "Verified" not shown | R4 / W15 | Immutables (IPQCRefs) already in place |
| R14 | Same-origin Approver (phase 1) | Malicious build = both keys | n/a (by design) | Phase 2/3 transports; stated honestly |
| R16 | Fest token decimals / permit / fee behaviour unknown (R3) | Units and listing | R3 read-only | `fusdUnit` from decimals; FoT check at deploy |
| R18 | "Verified" kit detection needs a `@qorechain/*` package by name in `package.json` (runbook §4) | Kits shown only as "Declared" | U7 on the project page | `@qorechain/sdk` 0.14.0 is a dependency and is imported for real: a parity test `session.inpage_encoder_equals_official_sdk` compares `qore-cosmos.mjs` output with the official encoder. Only what the code imports is ticked |
| R19 | Static hosting without the `/lcd` rewrite (CORS) | Browser cannot register or open windows | `e2e.lcd_rewrite_reachable` | Netlify/Vercel rewrite; `cli-helper` |
| R17 | Ceiling attribution stale between touches (interest accrues) | Bad-debt bound off by accrued interest | `ceilings.drift_bounded_by_interest` | Keeper refreshes large positions daily |

---

## Amendments (measured / found during build)

Dated 2026-11-28. These record findings made while building and integrating M1. Earlier text above is unchanged; where an amendment contradicts it, the amendment governs.

1. **Reserve is a junior claim (I2, A5.4).** The ledger's invariant I2 is `balanceOf(token) >= cash`, not equality. `sweepToReserve` takes `balanceOf - cash` (tokens that arrived outside the ledger's accounting), adds it to both `cash` and `reserve`, and credits no holder. The reserve is therefore a claim on market cash that ranks after every depositor's. Found while building `contracts/app/KeelLedger.sol` (`sweepToReserve`, `listMarket`). Reserve seeding at deployment is "transfer 2,000 fUSD to the ledger, then `sweepToReserve(0)`".
2. **The user's chain window lists only KeelAccounts (A2.2).** Measured (LIVE_GATES W4): the window's `allowed_targets` is checked against the transaction recipient only. Internal calls, pqcVerify, pqcKeyStatus, internal CREATE and internal value transfers are not scoped. So the window for a user is `[KeelAccounts]` and nothing else; every other contract is reached through KeelAccounts.
3. **Measured gas (A10).** A pqcVerify-checked action costs 217.6k to 268.1k gas; the verify step alone 96k to 111k. The EIP-7623 calldata floor is not active on Diana. Diana bills `max(gasUsed, gasLimit / 2)`, so a gas limit set far above the need is paid for: limits for these calls must be set close to the estimate (estimate, then a small margin), never a round "big" number.
4. **Safe account rule, overriding D28.** The safe account (and the sheet tip, where applicable) is instant only inside `open()`. Afterwards any set or change is held for at least 72 hours when it was unset and 14 days when it was set. A sheet move is refused while one of these is pending.
5. **The both-keys bound of 1,110 applies to the half-open first 24 hours `[t0, t0 + 24h)` only.** After day one with both keys there is no fixed bound: every action is still cancellable, but anything nobody reacts to leaves. Text that quotes 1,110 as a general both-keys bound is to be read with this restriction.
6. **Logout and the next window.** A transaction signed before logout can still run in the next window. The contract's own session check is therefore the binding one; the chain window is only an outer fence and must not be relied on to end a session.
7. **Policy gas.** The very first send on a new account costs about 180k gas in KeelPolicy (one-time: defaults snapshot and empty rings); steady state is about 44k.
8. ~~**Brake budget: 49 hourly buckets, not 48.**~~ Moot: the brake was deleted (FORMAL_SAFETY C6).
9. **OPEN: deposits to a closed account's box are stranded.** `flush` requires an open account, and a closed account stays closed, so tokens sent to its deposit box (the address is public and computable) cannot be credited. A redirect rule is needed. Not decided; no code yet.
10. **Borrow limit (overriding rows 6, 7 and 20, the eBorrow line of 6.3 and 8.5 step 5).** A search with both keys (`docs/MODEL_FINDINGS.md` F10) found the both-keys bound of 1,110 beaten (3,578 to 4,096 in the first 24 h): a strong-key borrow is instant, so a thief holding both keys borrows against the victim's collateral, shrinks the collateral to health 1.00, a whale moves the price for less than 24 h and keepers liquidate the victim at the moved price. Rule: every account has a **borrow limit**, field `eBorrowMaxUsd` of `Limits` (the ABI name is kept; the field used to be the unused wallet-key stock). After any borrow, by any key, the account's whole debt, every non-fUSD debt valued at `pHi` and fUSD at face (rounded up), must be within it, else the borrow reverts `LimitExceeded(5)` (`KeelAccountsExt._borrowLimit`, after `KeelCredit.borrow`). The limit is 0 for every account (`DEF_BORROW_LIMIT_FUSD`; KeelParams refuses any other default, `MAX_DEFAULT_BORROW_LIMIT_FUSD = 0`, so the admin cannot switch borrowing on for new accounts). Raising it is an ordinary `setLimits` raise: Approver key, a RAISE_LIMITS item held **48 hours** (the existing `HOLD_RAISE`, not a new 24 h delay), cancellable by the wallet key (quota) and the Approver key; a lowering is instant without a signature and voids every raise queued before it (`raiseBarAt`). Hard maximum 1,000,000 per account (`MAX_BORROW_LIMIT_FUSD`). `setCollateral` is unchanged.
    Paths that create or increase an account's debt, and where the limit applies:

    | Path | Creates debt for | Limit |
    |---|---|---|
    | `borrow` (EQ; E is refused `PhoneKeyRequired`) | the caller | checked after the borrow, whole debt at `pHi` (`_borrowLimit`); the only `KeelLedger.borrow` caller is `KeelCredit.borrow`, reached only from here |
    | `liquidate` mode A | deleted (FORMAL_SAFETY C2) | — |
    | `liquidate` mode B, `socialise`, `repay`, auto-repay at `flush`, agent repay | only lower debt | not needed |
    | `sheetMove` (`KeelLedger.movePosition` to the safe account) | none: a move is refused while the account has any debt (`Unhealthy`; repay first, repay always works) | debt never moves (FORMAL_SAFETY C1 fix). The moved-from account keeps its limits and its pending raises are void (`clearOnMove`). The safe account's debt, collateral mask and limits are never written |
    | Recovery and lost-key moves (`execute` of RECOVERY_*) | the new account | not deployed in M3 (`PhaseNotDeployed`); when built, the same rule as `sheetMove` applies |
    | Interest accrual; a rise of a debt asset's price | the holder, passively | not an action: the limit is checked at borrow time only, so debt may later exceed it; nothing else is refused because of that |

    Result (real M3 system, `test/app/accounts/thief_m3.test.js`; model `test/model/fixed.test.js`): for an account whose owner never raised the limit the both-keys first-24 h bound is 1,110 again (1,600 with a manipulation pre-held over 24 h), asserted always, borrow-and-liquidate plays included. An owner who sets limit L adds the exposure measured in `docs/MODEL_FINDINGS.md` F10 (a table, no formula).
11. **Held outflows and the health rule (model).** The contracts run the health rule on the held path of a send or withdrawal (after the escrow) and again at execution. The reference model now does the same under rules v2 (`model.fixed.held_send_health_rule_at_queue_and_execution`); v1 keeps the gap as evidence.
