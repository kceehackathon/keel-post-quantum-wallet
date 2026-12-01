# Keel web app and Approver

Two documents from one code base:

| Document | File | Holds | Talks to |
|---|---|---|---|
| **App** | `index.html` → `src/app/**` | the everyday **wallet key** (ECDSA, wrapped by a non-extractable browser key) | the chain; the Approver, only through the SDK's `ApproverTransport` |
| **Approver** | `approve.html` → `src/approver/**` | the **Approver key** (ML-DSA-87), encrypted under a passphrase (Argon2id 64 MiB + AES-256-GCM) | the chain (its own `eth_call`s); answers the app's requests |

They share no JavaScript objects and no storage (`keel-app` and `keel-approver` IndexedDB databases). `src/shared/**`
holds formatting, the plain-language error texts (from the SDK's `sdk/keel/errors.js`) and small UI pieces; it never
touches keys.

## Run it locally (three commands)

```sh
npm install                 # in apps/web (the repo root needs its own npm install too, for Hardhat)
npm run local:chain         # terminal 1: Hardhat node on :8545 + the real Keel contracts with pools, seeded (writes config/local.json)
npm run dev                 # terminal 2: http://localhost:5173  (the Approver opens at /approve.html as a pop-up)
node scripts/market-maker.mjs --rounds 12   # optional: the local market maker trades (price history, fees)
```

`npm run local:chain -- --m1` deploys the smaller set without pools. In the local scripts and tests, "M1" names that smaller set (accounts, policy, ledger, render, params, claims, deposit boxes) and "M2" adds the pools. Neither local set includes KeelCredit or KeelLens; the live deployment `diana-m4` has both.

`npm run build` builds both documents into `dist/`; `npm run preview` serves them on :4173. `npm test` runs every
test against its own fresh Hardhat node on :8555. `npm run walkthrough` starts a fresh node on :8545, deploys the M1 set,
builds, and drives the built app in a headless Edge/Chrome (playwright-core, no browser download), writing
screenshots to `docs/`.

## What runs locally (chain 31337)

`scripts/local-chain.mjs` deploys the **real** contracts. The M1 set goes in the order and wiring of
`test/app/accounts/fixture.js`: KeelParams, KeelLedger, KeelRender, KeelPolicy, WQOR, DepositBoxFactory, ClaimDesk,
KeelAccounts (with the known-answer vector its constructor checks), then `ledger.wire`, `policy.wire`,
`params.wire`, the fUSD seed and `listMarket(fUSD)`. It writes `config/local.json` in **exactly the format of
`deployments/schema.json`** (what the deploy script writes for Diana: contracts by name, `windowTargets`, `buildHash` over the
runtime code in name order, `txHashes`).

Only these are not QoreChain:

| Piece | Locally | On QoreChain Diana |
|---|---|---|
| fUSD | `KeelTestToken` (6 decimals, public mint): "Get test fUSD" mints it to your deposit address | the deployment's fUSD |
| `pqcVerify` / `pqcKeyStatus` | `MockPqcPrecompile`: true only for triples verified off chain with real ML-DSA-87 first | chain precompiles |
| Login windows | the SDK's **MODEL** session provider (`sdk/keel/session/model.js`), charged gasLimit × 212.5 gwei like Diana | the in-page provider (`sdk/keel/session/inpage.mjs`) through `/lcd` |
| QOR faucet, deposit keeper | `hardhat_setBalance`; `KeelLedger.flush` sent from the local deployer | dashboard.qorechain.io/faucet; the keeper script (`scripts/keeper/`) |
| The safe account registering its own key (D27) | the key-registry stand-in reports the safe account's public key (the Approver passes it in its public facts) | the safe account's own first transaction, sent from the Approver window |
| "Skip ahead 24 hours" | `evm_increaseTime` (button labelled "Local test chain only") | real time |

The banner says "Local test chain" on every page, and the Safety page lists what runs where.

### Safe-account acceptance and Borrowing

- `#/accept-safe?account=0x..&safe=0x..` is the page the controller of a safe address opens. It explains what accepting means and sends `KeelAccounts.acceptAsSafe(account, true)` from that address through a browser wallet (`window.ethereum`). Locally the node lets the page act as the safe address, so no wallet is needed. Onboarding shows the link and re-checks `acceptsAsSafe` by itself. This page is for a safe address controlled elsewhere. For the recovery sheet's own safe account, the Approver's "Register your safe account" screen does it: once the safe address holds 0.25 test QOR it registers the safe's key (its first transaction), opens a short login listing only KeelAccounts, sends `acceptAsSafe` from the safe address, and closes the login (`sdk/keel/safe.js` `acceptAsOwnSafe`). Fees: register 90,000 + login 60,000 + accept about 21,250 + close 45,000 uqor, about 0.22 QOR; the user sends it to the safe address, as before. Run on Diana in the `diana-m4` browser run (`docs/LIVE_APP_RUN.md`, step 5).
- `#/borrow` shows the borrowing limit (0 = off), the room left under it, any waiting raise with its countdown and a cancel button. A raise is signed by the Approver and held 48 hours; lowering is instant. The web app has no borrow or repay form; on a deployment without KeelCredit (the local sets) the screen says that it cannot lend.

### The local set with pools (swap and earn)

`deployLocalM2` in `scripts/local-chain.mjs` deploys the real M2 system in the order of `test/app/accounts/fixture_m2.js`:
the M1 contracts plus KeelPools (before ClaimDesk), KeelAccounts with pools set (it creates KeelAccountsExt), the M2
wiring (`ledger.wire(..., pools, ...)`, `pools.wire(accounts, 0)`, `params.wire(..., pools)`), the launch markets fUSD 0,
fETH 1, fBTC 2, WQOR 3 (listed before any deposit, as KeelLedger requires) and the launch pools fETH/fUSD 0, fBTC/fUSD 1,
WQOR/fUSD 2. **The local market maker** (`scripts/market-maker.mjs`: a real Keel account with a wallet key and an ML-DSA-87
key; every action a strong-key call rendered by KeelAccounts and signed for real) provides each pool's first liquidity
(a strong-key add, the only kind KeelPools accepts first) at the design depths (30 fETH / 90,000; 1.5 fBTC / 90,000;
300,000 WQOR / 30,000), the 30-minute warm-up is skipped by time travel, and two rounds of its strong-key trades give the
pools price history and fees. Test helpers: `createMaker({rpc, manifest}).makeMarket(...)`, `.advance(seconds)` (clock +
pool pokes), `.warmUp()`. The manifest stays in `deployments/schema.json` format: it adds `KeelPools`, `KeelAccountsExt` and
the tokens with their asset ids; pools are found on chain (`KeelPools.poolOf(assetId)`) because the schema has no pool entries.

| Screen | Shows (all from chain reads) | Placeholder / not yet |
|---|---|---|
| **Swap** (`#/swap`) | pick tokens and amount; live quote (`KeelClient.quoteSwap`, the contract's maths on `pool`/`oracle`/`oracleExt`/limits at the pending block): you get, at least (0.5% below), price of the swap, pool price and Keel's slow price, fee; "Your wallet key can do this now" with what it counts, or "This needs your Approver" with every reason in plain words; "most the wallet key can swap right now"; wallet-key swaps left today / 30 days and the loss allowance; the rules before anyone hits them | cross swaps (X to Y) go through fUSD by hand |
| **Earn** (`#/earn`) | per pool: depth, price, fee split; measured earnings over 24 h / 7 days from KeelPools' events (your fees by your LP share at each swap; interest from `Folded` events, 0.00 while nobody can borrow) for you and the whole pool; your position (what removing returns now, its value); add (Approver), remove (wallet key, or Approver when the X leg is over the daily swap allowance), zap (Approver; the largest zap that passes now); the price-move risk in plain words | no APY of any kind, by design |
| **Home** | every listed token with its fUSD value at its pool's price, each pool position, and the total (= the balance) | KeelLens is not used for the M2 parts (its pool hooks return zeros) |
| **Thief view** | also: sell everything into the pool, swap all fUSD, send a token, add everything, zap, take the owner's liquidity out (into the owner's own balance), and the most the wallet key may swap; "taken" is valued at the prices of the moment the key leaked | |

## Where each number comes from (KeelLens or the component contracts)

Every chain read goes through `src/app/data/chain.ts`. When the manifest lists KeelLens (and it has code), the reads
marked **Lens** use it; otherwise the same figures come from the components:

| Screen figure | With KeelLens | Without (the local build) |
|---|---|---|
| Balance, fUSD savings, limits, allowances, safe account, sheet uses left | `IKeelLens.accountView` | `KeelLedger.supplyOf`, `KeelPolicy.limitsOf / allowancesOf / sheetOf` |
| "Without your Approver, today, your wallet key can" | `IKeelLens.walletKeyToday` | `KeelPolicy.allowancesOf`: min(day, 30-day, daily total); both capped by the balance |
| Waiting items (list and state) | `IKeelLens.heldOf` | `KeelPolicy` `Held` events + `heldItem(id)` |
| Waiting items' content (what it is; what `execute` needs) | `KeelPolicy` `Held` events (no view returns it) | same |
| Saved payees, "usable tomorrow at HH:MM" | — | `PayeeSaved` events + `KeelPolicy.payeeOf` (current list only) |
| Deposit address and "waiting to be credited" | — | `DepositBoxFactory.boxOf` + fUSD `balanceOf(box)` |
| Pay links and claims | — | `ClaimDesk` events + `claimOf` |
| Session, freeze, key | — | `KeelAccounts.sessionUntil / frozenUntil / pinnedKeyHash`, `pqcKeyStatus` |
| Activity | — | the events of KeelAccounts, KeelPolicy, KeelLedger and ClaimDesk |

Times (holds, payees, freezes) are compared with the **chain's** clock (the latest block's timestamp), never the
computer's. `e2e.main_screen_numbers_equal_lens` proves the Lens wiring with an RPC-level KeelLens stand-in.

## The Approver never trusts the app page

* A request carries only `{chain, app contract, account, calldata}` (or Cosmos sign bytes). The SDK refuses any other
  field, so a page cannot send "text to display".
* For a contract call the Approver checks the app contract against **its own bundled manifest**, gets
  `render(account, calldata)` by `eth_call` from **its own** RPC endpoint(s) and renders the same calldata with its
  **own** encoder. Different by one byte → *"Keel and this Approver disagree about what you are signing. Nothing was
  signed."*
* OPEN ACCOUNT / SET SAFE ACCOUNT with a recovery-sheet tip or safe account the Approver did not make is **refused by
  the SDK's Approver core** (`SheetNotOwn`) before anything is shown: whoever holds that sheet could move the whole
  account (`approver.refuses_open_or_set_safe_with_a_sheet_it_did_not_make (ADV)`).
* The app learns the Approver's public key, sheet tip and safe account from the protocol's **facts** message
  (`keel-approver/1`, type `facts`), accepted only from the pinned Approver origin and only from the window the
  transport opened (`approver.facts_protocol_origin_and_window_pinned (ADV)`). The key is re-checked against
  `pqcKeyStatus` after registration.
* Login windows are shown in plain words ("Log in from this browser for about 6 hours; this browser may then spend up
  to 12 QOR on fees and send up to 120 transactions, only to Keel."); above 17,280 blocks, 200 transactions or 20 QOR,
  or with targets other than the manifest's, they are refused.
* The seed is held for at most 5 minutes idle or until the window is hidden. The Approver refuses to run inside a frame.
* The app bundle never contains Approver code (ESLint rule + a scan of the `build:app` output).

## The Thief view (`#/thief`)

"The wallet key has leaked": the page holds **only** the wallet key (no Approver) and tries, as real transactions
through the browser's chain login, what a thief would: send everything, withdraw everything, add itself as a payee
and use it, raise the limits, take the most the wallet key may send today, make a pay link, log the owner out and
start its own session. Each line shows the contract's own answer in plain words with its stable code; "taken so far"
is the balance read from KeelLedger before and after. With the default limits it ends at 100.00 fUSD
(`e2e.real.thief_view_total_never_exceeds_daily_allowance (ADV)`).

## Pointing the same build at Diana (one step)

1. The manifest is `deployments/diana-m4.json` (schema format). Build with it:
   `VITE_KEEL_NETWORK=diana-m4 npm run build` (or `VITE_KEEL_MANIFEST=../../deployments/diana-m4.json`).
2. `VITE_EVM_RPC` defaults to `https://evm-testnet.qore.host` for any non-local network; the Cosmos LCD is reached
   through the same-origin `/lcd` rewrite (below). Nothing else changes: chain 9800 switches the session provider to
   the in-page one and turns every local stand-in off (the bridge refuses any chain but 31337).

**Current Diana deployment: `diana-m4`** (`VITE_KEEL_NETWORK=diana-m4`; sealed 2026-11-30, with pools, KeelCredit and KeelLens; `diana-m1` and `diana-m1b` are history).
Its login list is `[KeelAccounts, ClaimDesk]`: claiming a pay link or a claim is a call to ClaimDesk itself
(`commit`, `reveal`, `claim`), and no ClaimDesk function lets the caller move its own Keel value (analysis in
`docs/LIVE_DEPLOYMENT.md`). A manifest that lists only `[KeelAccounts]` still works, but the Claim page then says
claiming is not covered.

**On Diana, outside this app (scripts that need the team's funded test account):**

```sh
export KEEL_ENV_FILE=/abs/path/to/.env.local         # the dev account (testnet); never copied into the repo
node scripts/keeper/keeper.mjs                       # credits deposits (KeelLedger.flush) from its own scoped login
node scripts/keeper/poke.mjs                         # KeelPools.poke (about hourly) and KeelCredit.pokeCeiling (daily), only what is due
node scripts/keeper/faucet.mjs <0x…|qor1…> --qor 1   # testnet FEE faucet (stands in for the official faucet's sign-in)
node scripts/keeper/faucet.mjs <0x…> --fusd 2000     # the deployment's TEST fUSD into that account's deposit box
```

The user's login does not list the ledger, so the page never credits deposits itself: on Diana "Waiting to be
credited" says the keeper does it, usually within about a minute. The recovery sheet's **safe account registers its
own key in the Approver and accepts your account** (`KeelAccounts.acceptAsSafe`) right after the words are confirmed, once it holds about 0.3 test QOR (D27); "Skip" keeps
the old path (open without the sheet, add a safe account later on the Safety page, which waits 72 hours).

**Real-browser run on Diana:** `KEEL_ENV_FILE=… node scripts/diana-walkthrough.mjs [onboardA moneyA claimB newA thief]` (default deployment `diana-m4`; `newA` = swap, earn, Borrowing; the pools need 30 minutes after their birth first)
(resumable; `KEEL_TWO_ORIGIN=1` for two origins). Results: `docs/LIVE_APP_RUN.md`, record `docs/diana-m4-run.json`, screenshots `docs/diana-m4-*.png` (the earlier `diana-m1b` runs: `docs/diana-run.json`, `docs/diana-two-origin-run.json`, `docs/diana-two-origin-*.png`).

## Hosting: two origins (recommended) or one

```sh
VITE_KEEL_NETWORK=diana-m4 VITE_APP_ORIGINS=https://keel.example        npm run build:approver   # -> dist/approver
VITE_KEEL_NETWORK=diana-m4 VITE_APPROVER_ORIGIN=https://approve.keel.example npm run build:app  # -> dist/app
```

`KEEL_TWO_ORIGIN=1 npm run walkthrough` builds exactly this pair (app on `http://localhost:4173`, Approver on
`http://127.0.0.1:4174`). With `VITE_APPROVER_ORIGIN` set, the app uses the SDK's `CrossOriginTransport`; both sides
pin each other's origin. Default (unset) is the same origin, for local development.

**The hosted pair.** https://keel-wallet.vercel.app (app) and https://keel-approver.vercel.app/approve.html (Approver)
are two Vercel projects on this repository, both with Root Directory `apps/web`. The app project builds with
`npm run build:app` and `VITE_APPROVER_ORIGIN=https://keel-approver.vercel.app`; the Approver project builds with
`npm run build:approver` and `VITE_APP_ORIGINS=https://keel-wallet.vercel.app`; both set `VITE_KEEL_NETWORK=diana-m4`.
On Vercel either build writes to `dist` (the host's default output folder) instead of `dist/app` or `dist/approver`.
The Approver origin serves only `approve.html`, so its root address answers 404.

**Honest limitation of the single-origin build.** When the app and the Approver share an origin, any script that runs
on the app page (a compromised dependency, an XSS bug) can open the Approver's IndexedDB and, while the Approver is
unlocked, reach its memory: the "both keys" case of ARCHITECTURE A3.6. The Safety page says this whenever the build is
single-origin. On two origins, a compromised app page can only *send requests*, which the Approver renders from the
contract.

**The `/lcd` rewrite.** The Cosmos LCD sends no CORS headers, so the browser reaches it through its own origin (D72).
Development: Vite `server.proxy` / `preview.proxy` (`KEEL_LCD_TARGET` overrides the target). Production:
`public/_redirects` (Netlify) or `vercel.json`, both `/lcd/*` → `https://api-testnet.qore.host/*`. Both origins need
it. Both documents ship `X-Frame-Options: DENY` / `frame-ancestors 'none'`.

## Gas and the session budget (LIVE_GATES W7, D71)

QoreChain bills max(gasUsed, gasLimit / 2) and charges gasLimit × maxFeePerGas against the login window. The SDK's
per-call gas policy (`KeelClient`, `defaultGasPolicy`) sends Approver-signed calls with estimate × 1.10 and everyday
calls with estimate × 1.15 (measured per action on Diana: `docs/LIVE_DEPLOYMENT.md`, "Gas and session budget"). Nonces are read fresh (`eth_getTransactionCount` "pending", never a provider
cache). The home screen shows the window's fee budget and transactions left.

## Tests

`npm test` (vitest, jsdom + a real local Hardhat node with the real M1 contracts; the app and the Approver joined by
the SDK's `DirectTransport`, the same messages the browser's `postMessage` carries):

| Tests | File |
|---|---|
| `e2e.onboard_local_end_to_end`, `e2e.send_100_with_wallet_key_only`, `e2e.withdraw_requires_approver`, `e2e.freeze_closes_window_and_session` | `test/e2e.flows.test.tsx` |
| `e2e.real.*` (13: the M1 story, the Thief view) | `test/e2e.real.test.tsx` |
| `e2e.real.swap_*`, `add_liquidity_*`, `remove_liquidity_wallet_key`, `zap_large_refused_explained`, `earn_figures_match_chain_events`, `home_total_equals_sum_of_assets`, `thief_view_m2_total_within_allowances (ADV)` (11, on the M2 system) | `test/e2e.m2.test.tsx` |
| `e2e.approver_shows_contract_text_not_app_text`, `e2e.approver_mismatch_blocks_signing` | `test/e2e.approver.test.tsx` |
| `e2e.main_screen_numbers_equal_lens` | `test/e2e.lens.test.tsx` |
| `e2e.lcd_rewrite_reachable` | `test/lcd.test.ts` |
| `unit.app_bundle_never_imports_approver_modules` | `test/bundle.test.ts` |
| `unit.lookalike_warning_first4_last4`, `unit.health_and_can_borrow_rounded_down`, `unit.approver_idle_lock_5min`, `unit.approver_refuses_window_over_bounds` | `test/unit.test.tsx` |

## Not done yet

* Guardians, key adoption and request money are not built. Swap and earn and the Borrowing screen (limit, room left, raise and cancel) run against `diana-m4`; a real loan, repayment and liquidation were not exercised on Diana (`docs/LIVE_APP_RUN.md`), and the web app has no borrow or repay form.
* On Diana the deposit keeper and the test fee/fUSD faucet are scripts outside this app (`scripts/keeper/`). The keeper and the pool refresh run on a schedule in GitHub Actions (`.github/workflows/keeper.yml`); the faucet is run by hand.
