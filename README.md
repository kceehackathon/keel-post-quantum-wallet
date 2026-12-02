# Keel

Keel is a wallet account for QoreChain where the everyday key (an ordinary ECDSA key, the kind a quantum computer could one day forge from public information) can only spend a small daily allowance. Anything larger needs a signature from a second key, ML-DSA-87, that QoreChain's `pqcVerify` precompile checks on chain over plain-language text the contract itself writes, or it waits in a hold the owner can cancel. Logged out, the contract refuses every action of the everyday key and, measured on Diana, QoreChain itself refuses its transactions at admission.

Written for the "Post-Quantum dApp" track of Build Before Q-Day (QoreChain Developer Fest). Everything runs on the Diana test network with test tokens that have no value. Nothing is on mainnet and no independent audit has finished ([docs/AUDIT.md](docs/AUDIT.md), [SECURITY.md](SECURITY.md)).

| Home: balance, today's wallet-key allowance, a held send | The Approver: the contract's own text, then Approve |
|---|---|
| [![Keel home screen](apps/web/docs/redesign/desktop/20-home.png)](apps/web/docs/redesign/desktop/20-home.png) | [![Approver request for a large send](apps/web/docs/redesign/desktop/37-approver-request-send.png)](apps/web/docs/redesign/desktop/37-approver-request-send.png) |

Current interface, shot on a local test chain. Every screen at desktop and phone width: [apps/web/docs/redesign/](apps/web/docs/redesign/).

**Demo video (3 minutes):** https://youtu.be/oUB0eURnmh0 shows the hosted app in use on Diana. The reasoning behind the design (what each key may do, the limits, what was and was not tested) is in this README and the documents it links.

**Try it:** https://keel-wallet.vercel.app is this repository's web app built against the live `diana-m4` deployment. The Approver is served from a separate origin (https://keel-approver.vercel.app/approve.html) and opens as a second window, so allow pop-ups for the site and keep that window open. What a visitor needs to know first: a new account needs a little test QOR for fees; a deposit is credited by a keeper job on GitHub Actions that an outside timer starts every 5 minutes, so it can show "waiting" for a few minutes ([Run it](#run-it)); the first load reads the account's history from the chain and can take up to a minute.

## How Keel works, in pictures

The demo video starts on the home screen of an account that is already set up and logged in. These diagrams show the whole system, including what happens before that point. Every number is a default from [docs/LIMITS.md](docs/LIMITS.md).

### 1. The parts

```mermaid
flowchart LR
  subgraph B["Your browser"]
    direction TB
    APP["Keel app<br/>keel-wallet.vercel.app<br/>holds the everyday wallet key (ECDSA)"]
    APR["Approver window<br/>keel-approver.vercel.app<br/>holds the ML-DSA-87 key,<br/>encrypted under a passphrase"]
    APP -- "request: please approve this call" --> APR
    APR -- "ML-DSA-87 signature, or a refusal" --> APP
  end

  subgraph Q["QoreChain Diana testnet"]
    direction TB
    ADM["Chain admission<br/>login window: lets the wallet key reach<br/>only KeelAccounts and ClaimDesk"]
    REG["PQC key registry<br/>pqcKeyStatus precompile"]
    VER["Signature check<br/>pqcVerify precompile"]
    subgraph K["Keel contracts (sealed, no admin)"]
      direction TB
      ACC["KeelAccounts<br/>entry point for every action"]
      REN["KeelRender<br/>writes the text that gets signed"]
      POL["KeelPolicy<br/>limits, holds, saved payees"]
      LED["KeelLedger<br/>balances"]
      MOD["KeelPools and KeelCredit<br/>swap, earn, borrowing"]
      DESK["ClaimDesk and DepositBox<br/>pay links, deposits by address"]
      ACC --> REN
      ACC --> POL
      ACC --> LED
      ACC --> MOD
      ACC --> DESK
    end
    ADM --> ACC
    ACC -- "is this signature valid for this text?" --> VER
    ACC -- "which key did this account register?" --> REG
  end

  APP -- "transactions signed by the wallet key" --> ADM
  APR -. "reads the signing text from the contract<br/>(never from the app page)" .-> REN
  KEEPER["Keeper job on a timer (GitHub Actions)<br/>credits deposits, refreshes pool prices"] --> DESK
```

Two keys, two windows, two web addresses. The app page can only *ask* the Approver for a signature. The Approver fetches the text to sign from the contract itself, so a tampered app page cannot show you one thing and have you sign another.

### 2. Setting up an account (the part the video skips)

```mermaid
sequenceDiagram
  autonumber
  actor U as You
  participant A as Keel app
  participant P as Approver window
  participant C as QoreChain Diana
  participant K as Keel contracts

  U->>A: Make this browser's wallet key
  U->>P: Create the Approver key and choose a passphrase
  Note over P: ML-DSA-87 key, stored encrypted. You save a backup.
  U->>A: Add a little test QOR for fees
  A->>P: Ask for proof that you hold the Approver key
  P-->>A: Proof of possession (ML-DSA-87 signature)
  A->>C: Register the Approver key for this account
  Note over C: From now on the chain knows which ML-DSA-87 key belongs to the account
  P-->>U: Show the 24 words of the recovery sheet, then test you on them
  Note over U,K: The words lead to a second "safe account" that must itself accept the role
  A->>P: Ask to open the account and log in
  P->>K: Read the text to sign from the contract
  P-->>U: Show the text in plain words
  U->>P: Approve
  P-->>A: Signature
  A->>C: Open the login window (only Keel's two contracts are allowed)
  A->>K: Open the account and start a session
  K->>C: Check the signature (pqcVerify) and pin the registered key (pqcKeyStatus)
  K-->>A: Account open, logged in. The video starts here.
```

| 1. Wallet key | 2. Approver key | 4. Register on chain |
|---|---|---|
| [![Step 1](apps/web/docs/redesign/desktop/01-onboard-1-wallet-key.png)](apps/web/docs/redesign/desktop/01-onboard-1-wallet-key.png) | [![Step 2](apps/web/docs/redesign/desktop/30-approver-create-key.png)](apps/web/docs/redesign/desktop/30-approver-create-key.png) | [![Step 4](apps/web/docs/redesign/desktop/33-approver-request-register.png)](apps/web/docs/redesign/desktop/33-approver-request-register.png) |

| 5. Recovery sheet | 6. Open and log in | The approval for step 6 |
|---|---|---|
| [![Step 5](apps/web/docs/redesign/desktop/34-approver-sheet-words.png)](apps/web/docs/redesign/desktop/34-approver-sheet-words.png) | [![Step 6](apps/web/docs/redesign/desktop/06-onboard-6-open-and-log-in.png)](apps/web/docs/redesign/desktop/06-onboard-6-open-and-log-in.png) | [![Approval](apps/web/docs/redesign/desktop/36-approver-request-open-login.png)](apps/web/docs/redesign/desktop/36-approver-request-open-login.png) |

Screens shot on a local test chain; the recovery words shown belong to a throwaway test account.

### 3. What happens when you send money

```mermaid
flowchart TD
  S["You press Send"] --> L{"Logged in?"}
  L -- "No" --> R0["Refused. Logged out, the chain itself<br/>turns the wallet key's transactions away"]
  L -- "Yes" --> W{"Inside the wallet key's<br/>daily allowance?<br/>100 to new people,<br/>500 to saved payees"}
  W -- "Yes" --> OK1["Sent at once<br/>with the wallet key alone"]
  W -- "No" --> AP["The Approver window shows<br/>the contract's own text"]
  AP --> D{"You approve?"}
  D -- "No" --> R1["Nothing happens"]
  D -- "Yes" --> V["The contract rebuilds the same text and<br/>asks pqcVerify to check the signature"]
  V --> Q{"Within the Approver's instant allowance?<br/>1,000 a day to addresses not saved,<br/>2,000 a day to a payee in its first 7 days"}
  Q -- "Yes" --> OK2["Sent at once"]
  Q -- "No" --> H["Held for 24 hours.<br/>You can cancel it at any time before it runs"]
  H --> OK3["Runs after the wait if nobody cancelled"]
```

Withdrawing out of Keel works the same way, with one stricter rule: the wallet key alone can withdraw only to a saved payee. To any other address the contract refuses it and the Approver is needed.

### 4. One approval, step by step

```mermaid
sequenceDiagram
  autonumber
  actor U as You
  participant A as Keel app
  participant P as Approver window
  participant K as KeelAccounts
  participant V as pqcVerify precompile

  A->>P: Request: this call, for this account
  P->>K: render(account, call), read straight from the chain
  K-->>P: The text, for example "KEEL v1 WITHDRAW" with amount, address, nonce, deadline
  Note over P: The Approver also builds the text itself and refuses if the two differ
  P-->>U: Show the text
  U->>P: Approve (passphrase if the Approver is locked)
  P-->>A: ML-DSA-87 signature over exactly that text
  A->>K: Send the call with the signature
  K->>K: Build the text again from the call it received
  K->>V: Is this signature valid for this text and the pinned key?
  V-->>K: Yes or no
  Note over K: Anything other than a clean "yes" stops the action
  K-->>A: Done, or refused with a reason
```

### 5. What a thief gets

| The thief has | What they can do | What stops them |
|---|---|---|
| The wallet key, while you are logged out | Nothing through Keel: 0 | The chain refuses the transactions at admission (measured on Diana) |
| The wallet key, while you are logged in | At most 110 fUSD a day and 550 per 30 days, and they can freeze the account or log you out | The daily allowance in `KeelPolicy` |
| Both keys | At most 1,110 fUSD in the first 24 hours (1,600 if a price manipulation was already in place for a day), for an account that never raised its borrow limit | Larger sends wait 24 hours and you can cancel them. After 24 hours there is no fixed bound: what nobody cancels leaves |
| The recovery sheet | Everything | Nothing. Keep the 24 words offline |

The app's "Thief view" page runs the first two rows as real attacks against your own account so you can watch the result. Full attacker list: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Quick start

Requires Node 24 and npm 11.

```sh
npm install --legacy-peer-deps      # Hardhat, contracts, tests
npm run compile                     # Solidity 0.8.28, optimizer 200 runs, EVM cancun
cd apps/web && npm install
npm run local:chain                 # terminal 1: a local chain with the real Keel contracts
npm run dev                         # terminal 2: http://localhost:5173
```

On the local chain the precompile is a stand-in and the page says so. To run against the live deployment instead, see [Run it](#run-it).

## Where to look first (5 minutes)

1. **See it work on the real chain:** [docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md) records a scripted real-browser run on Diana (30 steps, all passed, every transaction hash), with screenshots in `apps/web/docs/diana-m4-*.png` and the raw record in [apps/web/docs/diana-m4-run.json](apps/web/docs/diana-m4-run.json). Start with [the withdrawal refused for the wallet key](apps/web/docs/diana-m4-10-withdraw-refused-wallet-key.png), [the Approver showing the contract's own text](apps/web/docs/diana-m4-11-approver-withdraw.png) and [the Thief view after the chain login was closed](apps/web/docs/diana-m4-30-thief-view-chain-login-closed.png). These screenshots are from the run of 2026-12-01 and show the current interface.
2. **What a thief gets:** the "Thief view" page pretends the everyday key leaked and tries real attacks. In that run it took 55.11 of 504.87 test fUSD while logged in (what was left of the daily allowance for new payees plus a small pool sale), 0.00 of 449.74 after "Freeze now", and 0.00 of 449.74 again after the chain login was closed. Both times the chain login was closed (first by the freeze, later by the Approver after unfreezing), so QoreChain also refused at admission the transactions the page sent.
3. **What to trust:** [docs/FORMAL_SAFETY.md](docs/FORMAL_SAFETY.md) (our own review that found counterexamples, with the fix status in section 0.0), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), [docs/LIMITS.md](docs/LIMITS.md) (every number), [docs/CLAIMS_WE_DO_NOT_MAKE.md](docs/CLAIMS_WE_DO_NOT_MAKE.md).
4. **Run the tests of the fixes yourself:** see [Tests](#tests).

## What is live

Deployment `diana-m4`: QoreChain Diana testnet, EVM chain 9800, deployed and sealed on 2026-11-30 ([deployments/diana-m4.json](deployments/diana-m4.json), every step in [deployments/diana-m4.journal.json](deployments/diana-m4.journal.json), narrative in [docs/LIVE_DEPLOYMENT.md](docs/LIVE_DEPLOYMENT.md)). Explorer: https://explore.qore.network (testnet; it has no source verification).

| Contract | Address |
|---|---|
| KeelAccounts (entry point; login window target 1) | `0x6A369733a1CCFf70C8448Beb1385E99E65FAfe83` |
| ClaimDesk (pay links; window target 2) | `0xDadDf2FFEe18F2F606755120a9CD2933afEC92A6` |
| KeelLedger (all balances; sealed) | `0x358228DA26Ec83C25A62Ba62b85e91961d7Df648` |
| KeelPools (swaps, liquidity) | `0x8c9C62AF8cA9f6654Ff6bFc483dAAcFb4cf23AB7` |
| KeelCredit (borrowing, liquidation) | `0x2537e46edAA943CaCC23d1Df9C7fBBFFd1a6CD11` |
| KeelPolicy (limits, holds, payees, sheet) | `0x020546973Ee19930cE8c5Ca5fbC97bA03F9660c0` |
| KeelParams (constants only) | `0x24728D50d0cE6C31d91446420Af401976e3974Ec` |
| KeelRender (the signing text) | `0xE342366Ad39CF1806d7bFAA2238a726C860375cE` |
| KeelLens (read views) | `0x868052dBc1A25aFA5CA15882C0Fc8fDC50068C90` |
| DepositBoxFactory | `0x7986D501dF4Cd10C664a54557ED29cAB5375D291` |
| WQOR | `0x1Be06c3c4a8bD5A477Df747115CB4674AdDFB70d` |
| fUSD / fETH / fBTC (our own test tokens) | `0x9ae1706f9baC3396eF864D80AEF6cEcf038c11FE` / `0x91003Ea5A500c2c62990aee73c479762abB0001E` / `0xA012652F3460F5F0D7e06F7ab424116DecA0e437` |

The seal transaction is `0xb707e20fcf7e67cfd85d237e734b10b298e2fe238c70e297c42d59429d1be89f`: after it no address, the deployer included, can list assets, wire modules or change anything. The earlier deployments `diana-m1` and `diana-m1b` are history (older code, with an admin group and a tripwire that were since deleted).

Contract comments still use internal milestone labels from development; source is unchanged since the audited, deployed build. [test/README.md](test/README.md) explains the labels. Commit ids quoted in the documents and deployment journals (for example `0ac18fa`) refer to the development history before publication; this repository starts from a cleaned snapshot of that tree.

### Status

| Feature | Status on `diana-m4` | Evidence |
|---|---|---|
| Open account, Approver key registered on chain and pinned, log in and out (scoped window plus session, one approval) | Run live | [docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md) steps 4 to 6, 29 |
| Deposit by address; credit | Run live. Crediting is done by a keeper script, run on a schedule by GitHub Actions ([.github/workflows/keeper.yml](.github/workflows/keeper.yml)); until it runs a deposit stays "waiting" | step 7 |
| Send with the everyday key within limits; withdrawal refused for the everyday key, done with the Approver | Run live | steps 8 to 10 |
| 24-hour hold of a large send, cancel | Hold run live; the 24 hours elapsing was not run on Diana (tested locally) | step 11 |
| Pay links, claim in a second browser profile | Run live | steps 12, 19 |
| Safe account (the recovery sheet's account) accepts before it can receive (`acceptAsSafe`) | Acceptance run live; a recovery-sheet move was not run on Diana (tested locally) | step 5 |
| Swap, add liquidity, remove liquidity | Run live (swap and add with the Approver, remove with the everyday key). A swap with the everyday key alone ran inside the Thief view (step 25, a small fETH sale); a zap was not run | steps 20 to 22, 25 |
| Freeze, unfreeze, close the chain login, Thief view | Run live | steps 25 to 30 |
| Borrowing limit screen: default 0, a raise waits 48 hours, cancellable | Raise requested and cancelled live | steps 23, 24 |
| Borrowing, repaying, interest, liquidation | Deployed; **not exercised live** (the collateral ceiling builds up over about a day and a raise waits 48 hours). Tested locally only | `test/app/credit/`, [docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md) "NOT exercised live" |
| Guardians, key adoption, sealed memos, request money, auto-protect agent | Designed, not built | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) section 6.2 |
| QCAI audit | Both stages run and triaged: stage 1 72/100 (5 findings, M1 contracts), stage 2 65/100 (7 findings, whole system) | [docs/AUDIT.md](docs/AUDIT.md) |

## How Keel uses QoreChain

| QoreChain feature | Use in Keel | Where |
|---|---|---|
| `pqcVerify`, `0x0000000000000000000000000000000000000a01` | Every Approver action (open, log in, withdraw to a new address, large send, raise limits, save payee, unfreeze, add liquidity) is verified over the text `KeelRender` writes. The `KeelAccounts` constructor runs a known-answer test (one valid and one tampered signature) against the real precompile, and the wrapper fails closed on any odd answer. Measured on Diana: 217.6k to 268.1k gas per verified action | [contracts/base/QorePQC.sol](contracts/base/QorePQC.sol), [contracts/app/lib/PQGate.sol](contracts/app/lib/PQGate.sol), [docs/LIVE_GATES.md](docs/LIVE_GATES.md) W7 |
| `pqcKeyStatus`, `...0a02` | The key an account registered on chain is read from here and pinned at `open`; a later change stops Approver actions (`KeyChanged`). The page refuses to continue unless the chain shows the Approver's key | `QorePQC.registeredKey`, [apps/web/src/app/data/chain.ts](apps/web/src/app/data/chain.ts) |
| Scoped EVM authorisation window | Logging in opens a window allowed to call only KeelAccounts and ClaimDesk (default 15,000 blocks, 120 transactions, 12 QOR fee cap; the Approver refuses anything larger). Logged out, the chain refuses the everyday key at admission, measured on Diana | [sdk/keel/session/provider.js](sdk/keel/session/provider.js), [docs/LIVE_GATES.md](docs/LIVE_GATES.md) W2 to W5, W9 |
| ML-DSA-87 key registration | The page builds and signs `MsgRegisterPQCKeyV2` itself (proof of possession signed in the Approver) and the window messages the same way, so a new user needs no outside tool | [sdk/keel/session/inpage.mjs](sdk/keel/session/inpage.mjs), [scripts/lib/qore-cosmos.mjs](scripts/lib/qore-cosmos.mjs) |
| Both precompile addresses in runtime bytecode | Held as `immutable` values in every contract that calls a precompile | [contracts/app/lib/PQGate.sol](contracts/app/lib/PQGate.sol); whether the organisers' page shows "Verified" was not measured |
| QCAI audit tool | Stage 1 run on the M1 contracts, five findings triaged (one real fault, fixed by the C1 change; one low finding fixed by deleting the code; three false positives with reasons). Stage 2 run on the whole system as deployed: seven findings, none needing a code change (four false positives, two by design, one informational), reasons written out | [docs/AUDIT.md](docs/AUDIT.md), [docs/audit/](docs/audit/) |
| Official `@qorechain/sdk` 0.14.0 | A dependency used by one test that compares our in-page encoder byte for byte with the official one | [test/app/sdk/session.test.js](test/app/sdk/session.test.js) |

## Proven, measured, tested, and not claimed

- **Argued by hand (not machine-checked):** [docs/FORMAL_SAFETY.md](docs/FORMAL_SAFETY.md) goes through every storage write that can lower a victim's claim and states, theorem by theorem, what holds. Its review found counterexamples; section 0.0 lists which are fixed and by which commit: C1 (a safe account must accept; a move carries balances only), C2 (liquidator mode deleted; liquidation is a pool sale callable by anyone), C3 (tripwire and `sheetExit` deleted), C5 (token addresses in the signing texts; unique symbols), C6 and C10 (admin quorum and price brake deleted; `KeelParams` is constants; `KeelLedger.seal()` ends all deployer power). C11, C4, C7, C8 are open.
- **Measured on Diana:** the logged-out refusal by the chain, the everyday key unable to open a window or swap the registered key (22 attempts refused, nothing charged), gas per action, and the browser run above ([docs/LIVE_GATES.md](docs/LIVE_GATES.md), [docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md)).
- **Tested locally:** contract tests use real ML-DSA-87 signatures verified off chain behind a stand-in precompile (it checks Keel's logic, not the chain's verifier). A stateful invariant campaign (`test/app/invariants/`) checks I1 to I9 after every action with several attacker classes. The two long runs recorded in [docs/experiments/invariants/](docs/experiments/invariants/) ran on 2026-11-29, **before** the C1 to C10 fixes, and one of them recorded the C1 violation that was then fixed; they are history, not evidence for the current code.
- **Modelled:** the numeric bounds below come from searches in the reference model `model/` and from local searches ([docs/MODEL_FINDINGS.md](docs/MODEL_FINDINGS.md)). The wallet key's 100 a day was measured live; the rest was not.
- **Not claimed:** [docs/CLAIMS_WE_DO_NOT_MAKE.md](docs/CLAIMS_WE_DO_NOT_MAKE.md). Limits and every default number: [docs/LIMITS.md](docs/LIMITS.md). Attackers one by one: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

Bounds at the default limits (fUSD): everyday key logged out 0; logged in at most 110 a day and 550 per 30 days; both keys stolen, the first 24 hours at most 1,110 (1,600 if a price manipulation was already held over 24 hours) for an account whose borrow limit was never raised. A borrow limit above 0 adds the exposure measured in [docs/MODEL_FINDINGS.md](docs/MODEL_FINDINGS.md) F10. After the first 24 hours with both keys there is no fixed bound: everything is cancellable by the owner, but whatever nobody reacts to leaves. Before/after against a standard vault: [docs/EXPERIMENT_BASELINE.md](docs/EXPERIMENT_BASELINE.md) (a thief with only the key of an ordinary ERC-20, vault and exchange takes 6,000 of 6,000).

## Known limits, stated plainly

- **No emergency stop and no way to correct a parameter after sealing.** That is the price of having no admin: a wrong rate or collateral factor needs a new deployment ([docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) 2.8).
- **Both keys in one browser** mainly protects against theft of stored keys, not against malware that also captures the passphrase, or a compromised page. Single-origin hosting lets any script on the app origin reach the Approver's storage; two-origin hosting is the fix, run on Diana for the earlier deployment, not re-run on `diana-m4`.
- **A thief holding both keys can rotate the strong key** (C11, open by design until key adoption exists); strong-key paths then refuse with `KeyChanged`, and the wallet-key cancel, freeze and the recovery sheet remain.
- **A stolen recovery sheet is a total loss.**
- **Liquidation depends on pool liquidity.** With only the pool-sale path, liquidations wait while a sale fails its price floor, and bad debt can grow (FORMAL_SAFETY C2).
- **Borrowing has not been exercised end to end on the live deployment.**
- **Testnet only, our own test tokens.** `pqcVerify` works only on the testnet today; QoreChain's validators and consensus are trusted. Deposits are credited by a keeper script that a GitHub Actions job runs, started every 5 minutes by an outside timer service (if the job or the timer stops, deposits wait); test fees come from a faucet script that our team runs by hand.

Security reports: [SECURITY.md](SECURITY.md).

## Tests

```sh
npm test                            # everything; some searches take a long time (npm run test:fast shortens them)
npm run invariants                  # everything under test/app/invariants, including the counterexample tests
npm run invariants:campaign         # the stateful campaign; invariants:long is hours
npm run invariants:seeded-bugs      # checks that the campaign catches deliberately planted bugs
npx hardhat test test/app/invariants/counterexamples.test.js test/app/deploy/sealed.test.js   # the fixes for C1, C2, C3, C5, C6, C10
cd apps/web && npm test             # the web app and the Approver against a local chain
```

The counterexample and sealed-deployment command passed (11 tests, about 3 minutes) when this file was written. What each test folder covers, and the labels in test names: [test/README.md](test/README.md).

## Run it

**The web app on a local chain:** see [Quick start](#quick-start) and [apps/web/README.md](apps/web/README.md).

**The hosted build:** https://keel-wallet.vercel.app (app) and https://keel-approver.vercel.app/approve.html (Approver) are two Vercel projects built from this repository's `main` branch with `npm run build:app` and `npm run build:approver`, each pinned to the other's origin ([apps/web/README.md](apps/web/README.md) "Hosting"). Allow pop-ups: the Approver opens as its own window.

**The same build on your machine against `diana-m4`** (needs network access; a new account needs a little test QOR for fees):

```sh
cd apps/web && VITE_KEEL_NETWORK=diana-m4 npx vite build && npx vite preview --port 4173
```

Crediting a deposit is done by `scripts/keeper/keeper.mjs`, and `scripts/keeper/poke.mjs` advances each pool's slow reference price when nobody has traded and the last refresh is 55 minutes or more old. Both are run by a GitHub Actions job ([.github/workflows/keeper.yml](.github/workflows/keeper.yml)) from throwaway testnet accounts held as repository secrets, so nobody's computer has to be on. GitHub's own schedule proved too irregular (on 2026-12-02 its first two runs came 2 hours 24 minutes apart), so a free outside timer service (cron-job.org) starts the job every 5 minutes through GitHub's API, with a token that can only start this repository's jobs; GitHub's schedule stays as a fallback. A run takes about half a minute, so a deposit should show "waiting" for no more than about 6 minutes while both services are up. Checked on 2026-12-02: a 5 test fUSD deposit made at 05:00:33 UTC was credited by the run that started at 05:05:02 UTC (`0x6c6327b6cd0539f6416f924863a7548cb095a4f11f620dc735b9a922024a39fb`, 83,760 gas). The functions they call are open to anyone. The fee faucet (`scripts/keeper/faucet.mjs`) is still run by hand with the team's funded test account. The scripted full run is [apps/web/scripts/diana-walkthrough.mjs](apps/web/scripts/diana-walkthrough.mjs) ([apps/web/README.md](apps/web/README.md), [docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md) "Run it again").

## Repository map

| Path | Contents |
|---|---|
| `contracts/app/` | The Keel contracts (`KeelAccounts`, `KeelAccountsExt`, `KeelPolicy`, `KeelLedger`, `KeelRender`, `KeelParams`, `KeelPools`, `KeelCredit`, `ClaimDesk`, `DepositBox`, `KeelLens`); `lib/`, `interfaces/`, `tokens/` |
| `contracts/base/` | The base library: `QorePQC` (fail-closed wrapper for both precompiles; the only base contract Keel uses) and others from the early design ([docs/BASE.md](docs/BASE.md)) |
| `contracts/baseline/` | Standard ERC-20, vault and exchange for the "before" experiment |
| `sdk/keel/` | Off-chain library: ML-DSA-87 keys, signing-text encoder, Approver core, session providers, client ([sdk/README.md](sdk/README.md)) |
| `apps/web/` | The web app and the Approver (two documents); screenshots in `apps/web/docs/` |
| `model/` | The reference model that searched for holes in the rules |
| `scripts/` | `deploy/`, `keeper/`, `live/` (measurements on Diana), `invariants/`, `lib/qore-cosmos.mjs` |
| `test/` | `base/`, `sdk/`, `experiments/`, `app/` (contracts, SDK, invariants), `model/` ([test/README.md](test/README.md)) |
| `deployments/` | Manifests and journals for local and Diana |
| `docs/` | Design and evidence, listed below; `audit/` holds the audit input and reports |

Documents in `docs/`: [ARCHITECTURE](docs/ARCHITECTURE.md) (current state, then the original design), [THREAT_MODEL](docs/THREAT_MODEL.md), [LIMITS](docs/LIMITS.md), [FORMAL_SAFETY](docs/FORMAL_SAFETY.md), [ECONOMICS](docs/ECONOMICS.md), [HOW_ITS_MADE](docs/HOW_ITS_MADE.md), [AUDIT](docs/AUDIT.md), [CLAIMS_WE_DO_NOT_MAKE](docs/CLAIMS_WE_DO_NOT_MAKE.md), [LIVE_DEPLOYMENT](docs/LIVE_DEPLOYMENT.md), [LIVE_APP_RUN](docs/LIVE_APP_RUN.md), [LIVE_GATES](docs/LIVE_GATES.md), [DEPLOY_RUNBOOK](docs/DEPLOY_RUNBOOK.md), [DECISIONS](docs/DECISIONS.md), [MODEL_FINDINGS](docs/MODEL_FINDINGS.md), [EXPERIMENT_BASELINE](docs/EXPERIMENT_BASELINE.md), [DIANA_PROBE](docs/DIANA_PROBE.md), [BASE](docs/BASE.md).

## Words used here

| Word | Meaning |
|---|---|
| Wallet key | The everyday ECDSA key, made in your browser. Keel assumes it can leak. |
| Approver / Approver key | A separate screen of the same app holding the ML-DSA-87 key (the "strong key" in the code), stored encrypted under a passphrase. It signs exactly the text the contract wrote. |
| Window | QoreChain's EVM authorisation window: while open, the chain accepts EVM transactions from the account, only to the contracts it lists. Logging in opens one. |
| Safe account / recovery sheet | A second account, derived from 24 words, that can receive the whole position after a sheet use. It must accept the account first. |

## How it was built

Keel was built with AI tools under a human's direction. [AI_USAGE.md](AI_USAGE.md) says which tools, what they did, what the human did, and how the output was checked.

## Licence and credits

MIT, see [LICENSE](LICENSE). Third-party code and packages, each under its own licence: OpenZeppelin Contracts 5.4.0 (MIT); Solady `FixedPointMathLib` and `LibString`, ported with attribution in the file headers (MIT); `@noble/post-quantum` 0.7.1, `@noble/hashes` 2.4.0, `ethers` 6.17.0, `hash-wasm` 4.13.0, `@scure/bip39` 2.4.0, `@qorechain/sdk` 0.14.0, React, Vite, Hardhat, vitest, playwright-core; the Figtree font (SIL OFL 1.1, licence in `apps/web/public/fonts/`). Our own SDK is bundled in `apps/web/vendor/keel-sdk`.
