# Keel on QoreChain Diana (testnet): deployments

Diana testnet only: Cosmos chain `qorechain-diana`, EVM chain 9800. Labels: **MEASURED** = a transaction or query was run and its result is quoted. **NOT MEASURED** = not run. **INFERRED** = a conclusion from measurements, with the reasoning given.

The current deployment is `diana-m4` (2026-11-30, sealed). The web app builds against it (`VITE_KEEL_NETWORK=diana-m4`); the real-browser run on it is in [LIVE_APP_RUN.md](LIVE_APP_RUN.md). The earlier deployments `diana-m1` and `diana-m1b` ran older code (with an admin group and a tripwire that were since deleted) and are kept below, under "Earlier deployments", for their measurements.

## Current deployment: `diana-m4` (2026-11-30, sealed)

Diana testnet only (EVM 9800). Deployed by the developer account `0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b` from commit `0ac18fa` (clean tree) between 07:01 and 07:06 UTC (EVM blocks 11,014,765 and up). Manifest `deployments/diana-m4.json`, every step with tx, block, gas and fee `deployments/diana-m4.journal.json` (60 transactions, 41,308,167 gas in all, 4.647 QOR in fees, largest single transaction 7,337,125 gas). Labels: **MEASURED** = recorded in the journal or run against the chain; **INFERRED** = a conclusion with its reasoning.

| Contract | Address |
|---|---|
| KeelAccounts (a login window target) | `0x6A369733a1CCFf70C8448Beb1385E99E65FAfe83` |
| ClaimDesk (second window target) | `0xDadDf2FFEe18F2F606755120a9CD2933afEC92A6` |
| KeelLedger | `0x358228DA26Ec83C25A62Ba62b85e91961d7Df648` |
| KeelPools | `0x8c9C62AF8cA9f6654Ff6bFc483dAAcFb4cf23AB7` |
| KeelCredit | `0x2537e46edAA943CaCC23d1Df9C7fBBFFd1a6CD11` |
| KeelPolicy | `0x020546973Ee19930cE8c5Ca5fbC97bA03F9660c0` |
| KeelParams (constants) | `0x24728D50d0cE6C31d91446420Af401976e3974Ec` |
| KeelRender | `0xE342366Ad39CF1806d7bFAA2238a726C860375cE` |
| KeelLens | `0x868052dBc1A25aFA5CA15882C0Fc8fDC50068C90` |
| DepositBoxFactory | `0x7986D501dF4Cd10C664a54557ED29cAB5375D291` |
| WQOR | `0x1Be06c3c4a8bD5A477Df747115CB4674AdDFB70d` |
| fUSD (test token, 6 decimals, asset 0) | `0x9ae1706f9baC3396eF864D80AEF6cEcf038c11FE` |
| fETH (test token, 18 decimals, asset 1; pool 0) | `0x91003Ea5A500c2c62990aee73c479762abB0001E` |
| fBTC (test token, 8 decimals, asset 2; pool 1) | `0xA012652F3460F5F0D7e06F7ab424116DecA0e437` |

- `windowTargets` = `[KeelAccounts, ClaimDesk]` (lower case in the manifest). `buildHash` `0xf1dde6f24e843452a1690ed6ceb6e515785b29dbc02914c778fa42404b98588e`.
- **Sealed** (MEASURED): `KeelLedger.seal()` in tx `0xb707e20fcf7e67cfd85d237e734b10b298e2fe238c70e297c42d59429d1be89f`, block 11,014,967. The journal's seal checks all returned true: the ledger reports sealed, and from the deployer's address `listMarket`, `listPool`, `seal` and every `wire` call revert. KeelParams is constants; there is no admin group, price brake, tripwire or liquidator mode in this deployment.
- **Seed liquidity** (MEASURED, journal `seededPools`): fETH pool 30 fETH + 90,000 fUSD, fBTC pool 1 fBTC + 90,000 fUSD, both test tokens with no value, at 07:06 UTC. The pools' slow price needs time to warm up: a swap was first run about 30 minutes later, and the borrowing ceilings ratchet up over about a day.
- **Keeper duties** (new): `scripts/keeper/keeper.mjs` credits deposits; `scripts/keeper/poke.mjs --deployment diana-m4` sends `KeelPools.poke` for each pool (about hourly) and `KeelCredit.pokeCeiling` for each asset (at least daily), only when due, from the dev account's own scoped window. Both functions are open to anyone and move no value. Sent on 2026-11-30 (MEASURED): `pokeCeiling` fETH `0x71b06d3aa4b07186fc2059c8e67844f686f3978c0ab16ace40b03119e9df2b09` (119,521 gas) and fBTC `0xb051888b9cf1216ee68f34152ce3087ff460e0a11bae65643af9ee45d5cdf6fe` (128,452 gas); `poke` fBTC `0xfc792ca876b0cea950885edf2fec5c81e53ab18ff128daa975b25fd39a5c8492` (152,832 gas), fETH `0xb1ed0328554d60ff2f7bc0d6064c4d19c547f53e21877e4ff95466eecf0f9019` (143,676 gas), fBTC again `0x0b3313e4165a240231ead8bd4eacb0a094577f095df851056dab328ab1268acb` (63,396 gas).
- **What was exercised live on this deployment** (browser runs of 2026-11-30 and 2026-12-01, `docs/LIVE_APP_RUN.md`, which holds the record of the second): onboarding including the safe account's registration and `acceptAsSafe`, open and log in, deposit and keeper flush, wallet-key send, refused and Approver withdrawal, a held send, pay link and claim, swap (with the wallet key on 2026-11-30, with the Approver on 2026-12-01), add and remove liquidity, the Borrowing screen's raise request and cancel, freeze, unfreeze, closing the chain login, and the Thief view in three states. The pool and ceiling pokes above were sent separately with `poke.mjs`, not by the browser run. **Not exercised live:** borrowing, repaying, interest and liquidation (the ceiling had not built up, and a raise waits 48 hours), zap, and anything that needs days. The contracts are immutable now, so any fix would mean a new deployment.


## Earlier deployments

### `diana-m1` (2026-11-28)

Diana testnet only: Cosmos chain `qorechain-diana`, EVM chain 9800. Deployed 2026-11-28 (UTC), EVM blocks 10,934,666 to 10,935,088, by the dev account `0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b` (`qor16cjld0dve8x85xu555s6wtayj8z6fdvmadjsj5`).
Labels: **MEASURED** = a transaction or query was run and its result is quoted. **NOT MEASURED** = not run. **INFERRED** = a conclusion from measurements, with the reasoning given.


Manifest: `deployments/diana-m1.json` (schema `deployments/schema.json`; the SDK and web app read it, `VITE_KEEL_NETWORK=diana-m1`). Every step, with tx, block, gasUsed, gasLimit and fee: `deployments/diana-m1.journal.json`. Code: commit `2da3948` + `380cb38` (the second adds the KeelAccounts gas-limit rule below).

#### Addresses (MEASURED: each has runtime code on chain, and the deploy script's 26 read-back checks all returned true)

| Contract | Address | Creation tx | Block | gasUsed |
|---|---|---|---|---|
| **KeelAccounts** (the only window target) | `0xE3131a34a208a103C9aad7f5B0EA0a8a3ad5D962` | `0xe078374ded42be2908dc560cf39b194b30150a88e0b7e4ed2278480d9d21958d` | 10,935,057 | 5,255,159 |
| KeelLedger | `0xDef5b05446E4b27D20180be815D12534CB5d27FC` | `0xc84199c8d9320db01bb50b5773bddf6c778d76fd4c211de88340f9130f79c9e7` | 10,934,671 | 3,540,708 |
| KeelPolicy | `0x08b3eB2a7A276ad6fB3dDF20dFfcb14E9b244469` | `0x74eb736e9918ba4729c5bfdd44f73936ba9987233cca73385c07387afa272233` | 10,934,676 | 4,071,169 |
| KeelRender | `0x99fbC6229290cF5ca2dDC508a22531152907C580` | `0x665e941176097871533bf68bf84275830233fff42daed8479fc5e9fb866afc04` | 10,934,673 | 1,762,147 |
| KeelParams | `0xfE5AFde360bEBA75809032Cd56916C198cA316B7` | `0x21f92797ce39bc8500325b3fbd8138793508d3ae80f04dbad13a7a83bb91fcd3` | 10,934,669 | 2,954,642 |
| ClaimDesk | `0xF700A9A3b6718EDf8b9655734FBCE09aFB010e17` | `0xf4c638e3c84951362913f12181491cefcaa644e0fa7eaab587ca6ede512cfa5e` | 10,934,686 | 1,643,843 |
| DepositBoxFactory | `0x687aa9551608Ca39E7C655f90e36816AEd52D95A` | `0x296d08871fe4eb84d5f700e860ebb75ea1aa46112368dfd9f35a43d9e6820a25` | 10,934,683 | 597,960 |
| WQOR (deployed for the box factory; not listed in M1, D69) | `0x8Ac57E0498fEfF29d8eA837144482Aca2546AB17` | `0x7359e84240ecd15f4f750b2621ac606a88a47bc065d489db5effed641c16cbf8` | 10,934,680 | 350,138 |
| **fUSD = KeelTestFUSD, a TEST TOKEN** (6 decimals, asset id 0) | `0xFcce87F10cBc83C965F27615AF7cc73A33461eAf` | `0x56f291e6483bb3604cc4a2eb6ef76f20f9f962224bc3ee1b31ded990afef136f` | 10,934,666 | 627,595 |

- `windowTargets` = `["0xe3131a34a208a103c9aad7f5b0ea0a8a3ad5d962"]`, exactly KeelAccounts (ARCHITECTURE amendment 2; LIVE_GATES W4).
- `buildHash` = `0x7d23360213922ddfacc0040f8d614971c5303689a127d6df1a08a1e4b4399c68` (keccak256 over the runtime code of the eight contracts above, in name order).
- Wiring (one tx each, MEASURED): `KeelLedger.wire` `0x122ac98c…a592` (block 10,935,064, gas 139,589); `KeelPolicy.wire` `0x2fb3c1d7…dbe` (10,935,067, 49,080); `KeelParams.wire(0, 0, 0, ledger, 0)` `0x15d716c1…ce2` (10,935,070, 73,967).
- Seeding (MEASURED): mint 2,000.001 test fUSD to the deployer `0x11304140…e429`; transfer 1,000 base units to the ledger `0x569ae1f7…a63a`, with the fee-on-transfer check (ledger received exactly 1,000, sender debited exactly 1,000); `listMarket(fUSD, "fUSD")` `0xda29cce1…160a` (gas 240,000) gives asset id 0 with 1,000 shares to `0x…dEaD`; transfer 2,000 fUSD to the ledger `0xa4782bb0…e7b` (fee-on-transfer check passed again); `sweepToReserve(0)` `0xba8d4483…946d`. Read back: reserve 2,000.000000, cash 2,000.001000, DEAD shares 1,000, market count 1.
- Explorer: https://explore.qore.network (switch to Testnet), for example `/address/0xE3131a34a208a103C9aad7f5B0EA0a8a3ad5D962`. The link format was NOT MEASURED, and the explorer has no source verification (DEPLOY_RUNBOOK §4).

##### Why our own test fUSD

The organisers' faucet hands out fUSD/fETH/fBTC (DEPLOY_RUNBOOK §4, DOCUMENTED), but no doc in this repo names their EVM token addresses, and R3 (fest token metadata: decimals, fee, permit) is NOT MEASURED (LIVE_GATES). The dev account holds only `uqor` (MEASURED, bank balance). So M1 lists `scripts/deploy/contracts/KeelTestFUSD.sol`: name "Keel TEST fUSD (testnet, no value)", symbol `tfUSD`, 6 decimals, an on-chain `NOTICE` string, and a public faucet `mint(to, amount)` / `faucet(amount)` capped at 10,000 fUSD per call. The ledger prints it as `fUSD`, which is what the signing texts show. To use an official token later: `KEEL_FUSD=0x… npm run deploy:diana` (the fee-on-transfer check then decides whether it may be listed).

#### How it was deployed (commands)

```sh
# once, in a checkout of this repository (no secrets in it): the env file with the dev key is given by absolute path
export KEEL_ENV_FILE=/abs/path/to/.env.local
npx hardhat compile
npx hardhat test test/app/deploy/deploy.test.js      # 10 tests, all green; `npm test` 341 passing
npm run deploy:local                                 # in-process Hardhat; writes deployments/local.json
node scripts/deploy/index.js --network diana --dry-run          # eth_estimateGas per step, the KAT on the real precompile, total cost
node scripts/deploy/index.js --network diana --open-window      # opens one UNSCOPED window (3,000 blocks, 30 txs, 10 QOR cap) and deploys
node scripts/deploy/index.js --network diana                    # resume (this is what finished the run below)
node scripts/deploy/smoke-diana.mjs                             # the live smoke test, appended below
```

`npm run deploy:diana` (`hardhat run … --network diana`) runs the same code; options are then env vars (`KEEL_DRY_RUN=1`, `KEEL_OPEN_WINDOW=1`, `KEEL_FUSD`, `KEEL_WINDOW_TXS`, `KEEL_WINDOW_VALUE_UQOR`). The script refuses chain 9801 and any chain other than the one named, refuses a journal from another chain or deployer, and refuses to run again on a complete journal (wiring cannot be redone; D52 says a new milestone is a fresh deployment: delete `deployments/diana-m1.json` and `deployments/diana-m1.journal.json`, or write to a new name).

What happened, in order (MEASURED):
1. Dry run (no tx): KAT on the real `pqcVerify` by `eth_call`: valid → 1, tampered → 0. The same KAT from inside a contract creation: valid → 1, tampered → 0. 17 txs, Σ gas 21,347,246 (11 steps by `eth_estimateGas`; KeelPolicy, KeelAccounts and the 8 calls to not-yet-existing contracts from the local run), expected fee 2.40 QOR at 112.5 gwei, window value 5.22 QOR.
2. Window opened, unscoped: Cosmos tx `6F244D066EC572F40948BE019F65227AF3C9CCEEBC074348D8885C7F1A15B6B0`, height 10,934,654, fee 36,555 uqor.
3. Eight deployments (fUSD … ClaimDesk) succeeded. **KeelAccounts' `eth_estimateGas` failed** with `contract creation code storage out of gas`, and the script stopped before sending it.
4. Diagnosis (read-only, `scripts/deploy/probe-accounts-ctor.cjs`, `probe-create-precompile.cjs`): Diana's EVM RPC runs `eth_call` and `eth_estimateGas` with **at most 5,000,000 gas** whatever gas is asked for (a contract that returns `gasleft()` answers 4,978,998 with `gas` unset, 8M or 30M). KeelAccounts' creation needs more (5,105,471 locally), so estimation runs out at the code deposit, that is *after* the constructor body (chain check, the KAT on the real precompile, the ClaimDesk check) had succeeded. INFERRED: nothing was wrong with the constructor; the RPC cannot estimate it. LIVE_GATES' "24,576 B estimates fine (4,971,731 gas)" sat just under the same cap.
5. The script now takes an explicit gas limit for exactly this step and exactly this error (`gasLimitIfEstimateCapped`, 7,000,000; the billing floor of 3.5M is under the real use, so it costs nothing extra). Rerun: the journal skipped the eight done steps, checked that ClaimDesk still named the address of the next nonce, and deployed KeelAccounts (gasUsed **5,255,159**, 149,688 more than with the local mock; INFERRED: the difference is the cost of the two real verifications against the mock's), then wired, listed and seeded. Nothing was redeployed.

#### Cost (MEASURED, balance of the dev account)

| | QOR |
|---|---|
| Balance before (bank, `uqor`) | 45.982452 |
| Deploy window (Cosmos fee) | 0.036555 |
| 17 deployment txs (Σ gasUsed 21,496,934 × 112.5 gwei) | 2.418405 |
| Balance after deployment | 43.527492 |
| Smoke test (5 window txs, 10 EVM txs, 2 of them refusals) | 0.400916 |
| Balance after everything (window closed, `found: false`) | 43.126577 |
| **Total spent by this task** | **2.855876** (budget 15) |

#### What is NOT deployed in M1 (D52, D69)

- KeelPools (M2): `ledger.pools`, `KeelAccounts.POOLS`, `params.pools` are `0x0` (MEASURED by read-back). Swaps, liquidity and every non-fUSD market are absent. `KeelParams.setPools` can set pools once later, but `KeelAccounts.POOLS` is an immutable `0x0`, and KeelLedger was wired with pools `0x0` once: **a pools module needs a fresh KeelAccounts and KeelLedger**, so M2 is a fresh full deployment (D52), not an add-on.
- KeelCredit (M3), Guardians (M4): `0x0` everywhere (immutable in KeelAccounts, wired once in KeelLedger and KeelPolicy). Same consequence.
- AdminQuorum, PriceBrake, Tripwire: `KeelParams.wire(0, 0, 0, ledger, 0)`. With no admin, every parameter stays at its launch value and nothing can pause; with no tripwire address the tripwire can never latch in this deployment. KeelParams has no setter for these after `wire`. (Later code deleted the tripwire, `docs/FORMAL_SAFETY.md` C3, C9; `wire` now takes four addresses, `wire(adminQuorum, priceBrake, ledger, pools)`. The deployed `diana-m1b` is the older five-argument build.)
- fETH, fBTC, WQOR markets (D69: M1 lists fUSD only).
- KeelLens: not in this build (no artifact), so not deployed; the script deploys it when its artifact exists (constructor resolved by parameter name).
- The project page "Verified" result (W15/U7): NOT MEASURED. The bytecode check it relies on is below.

#### Findings for the next deployment

1. **MEASURED: Diana's RPC runs `eth_call` and `eth_estimateGas` with at most 5,000,000 gas.** Any creation or call that needs more cannot be estimated (or simulated by `eth_call`) through the public endpoint, though txs up to the 30M per-tx cap are accepted. KeelAccounts already needs 5.26M; an M2/M3 KeelAccounts that grows will need the same explicit-limit rule, and any user action above 5M would be unestimable by the SDK (`client.gasLimitFor` relies on `eth_estimateGas`).
2. **MEASURED: any `eth_call` state override disables the PQC precompiles** (`0x…0a01` answers empty, even for a direct call with an unrelated override). Simulations with overrides therefore cannot exercise PQC paths; the dry run checks the KAT inside a creation context without an override instead.
3. **MEASURED: refused txs are billed at the floor.** Both smoke-test refusals (gasLimit 120,000) show gasUsed 60,000 = gasLimit / 2.
4. Pools and credit cannot be added to this deployment (immutables in KeelAccounts and one-time wiring of KeelLedger/KeelPolicy); `KeelParams.setPools` alone is not enough. M2 must be a fresh full deployment with a new manifest name (for example `diana-m2`) and the web build switched to it.
5. Admin, brake and tripwire are wired to `0x0` in this M1 deployment and cannot be set later (KeelParams has no setter after `wire`). The next deployment has no tripwire: later code deleted it.
6. The ClaimDesk ↔ KeelAccounts pair depends on consecutive nonces. Opening or closing a window between them moves the nonce; the script detects that and redeploys the pair (tested: `deploy.resume_redeploys_stale_claimdesk_pair`), but the pair should be sent inside one window with room for both (the script checks two txs and 9M gas of window value before sending).

#### Smoke test (dev account as a Keel user)

User txs ran in a window scoped to exactly `windowTargets` (`[KeelAccounts]`); the faucet mint and the `flush` (calls to the token and the ledger, which are not user targets) ran in unscoped windows. Refusals were first read by `eth_call` (the contract's error) and then sent with gasLimit 120,000 so they are on chain with status 0.

##### Smoke test run 2026-11-28T22:43:53.876Z (MEASURED)

Script: `node scripts/deploy/smoke-diana.mjs`. Raw record: `deployments/diana-m1.smoke.json`. Account: the dev account `0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b`, deposit box `0x1e8a1E240b5E8A464A8E74a6a18CF25d37eD2B44`.

| Step | What | Expected | Result | Tx | Block | gasUsed | Refusal (eth_call) |
|---|---|---|---|---|---|---|---|
| 1w | open window UNSCOPED | committed | committed | `47A3D508FD42AB1456651C9FF9039FFB988F9CC4E3E1FE0E06F012F2E55453F5` (Cosmos) | 10935195 | 187300 | |
| 1 | test-fUSD faucet: mint 100 fUSD to the deposit box 0x1e8a1E240b5E8A464A8E74a6a18CF25d37eD2B44 | success | PASS (status 1) | `0x8646b1af0a1b4d6f3f8963b8d85b5c5b568d9401f80f2b1249b8e28cd56bf435` | 10935199 | 51416 |  |
| 2w | open window scoped to ["0xe3131a34a208a103c9aad7f5b0ea0a8a3ad5d962"] | committed | committed | `1D7891076BE0293E7816319A185813F9A8E3DF40B57C8AD7A14DACCE4D02A04A` (Cosmos) | 10935202 | 189700 | |
| 2 | open Keel account (strong-key ML-DSA-87 signature verified on chain) | success | PASS (status 1) | `0x981b0be1d896524fb155e3ea36b80234b22c4455dabb82dcf2810422e9cfd947` | 10935206 | 402771 |  |
| 2b | startSession until block 10936707 (strong key) | success | PASS (status 1) | `0xe26b6f9fa3633b9767e359acc6d49b5bd982e5904e9741ab212417da6946f9dd` | 10935209 | 244565 |  |
| 3w | open window UNSCOPED | committed | committed | `0B68163F9FE6C3BE3155D45097B0182199DE476FCF2700A905D87BBFFDA6DE20` (Cosmos) | 10935211 | 187300 | |
| 3 | ledger.flush(dev, fUSD): credit the deposit box | success | PASS (status 1) | `0x1410a0d60fb252fa1b13ebe9f75e2534d1bca82658951d54793e660e393990b1` | 10935214 | 368151 |  |
| 3r | Keel balance after flush | | 100.0 fUSD | | | | |
| 4w | open window scoped to ["0xe3131a34a208a103c9aad7f5b0ea0a8a3ad5d962"] | committed | committed | `A58843D522727BDBB357DB2ED4E9E745B23F7A56BF370B01B3A9E8B873A89199` (Cosmos) | 10935216 | 189700 | |
| 4 | wallet-key send 5 fUSD to fresh 0x7bad9953574AaE0AEab7817dd71F5d9c3a04Ef0e (claimable) | success | PASS (status 1) | `0x0d317d360a5783701270247afc93d705d858cd514b81038f1e3a7f3c9cdb8185` | 10935220 | 344059 |  |
| 5 | wallet-key withdraw 5 fUSD to unsaved 0x8802f77F776714892a3bB902E0cFAB1d3Ad81747 | refused with OutsideNeedsPayee | PASS (refused) | `0x55a240bdee67dec7b8035980beb06de4971a5fd8f0f4c3ab28c9935cb062701b` | 10935223 | 60000 | OutsideNeedsPayee() |
| 6 | strong-key withdraw 10 fUSD to fresh 0x6C6838bb8F82bdccfa878aA19a2AE4469da74f9f | success | PASS (status 1) | `0x26cebe172db63d7cc4ace69b643c180aa1af755cb7c1bde4dd2fd54aa7c3eb84` | 10935226 | 401135 |  |
| 6r | token balance of the withdrawal recipient | | 10.0 fUSD | | | | |
| 7 | endSession (log out) | success | PASS (status 1) | `0x3bcfe3243c0987758e474ffa0975f861c7dce674421cd6f7ea6ddcbea6755c14` | 10935229 | 28539 |  |
| 8 | wallet-key send 5 fUSD again, session ended | refused with NoSession | PASS (refused) | `0xa36eb0bd4cf8084465b9dd7cf98111ffbbc439e3f3042b146207160956767fef` | 10935231 | 60000 | NoSession() |
| 9 | close window | committed | committed | `360EF3AD80DC5CD82DA9F3091DF16A1A983C22C71AF499533F560924F86BC31D` (Cosmos) | 10935233 |  | |

Precompile-address check (MEASURED, `eth_getCode` of KeelAccounts, 22570 bytes): full 20-byte `0x0000000000000000000000000000000000000a01` present, `0x0000000000000000000000000000000000000a02` present.
Spent by this run: 0.40091555 QOR (balance delta, MEASURED); balance after: 43.1265766875 QOR. Failures: 0.

OPEN ACCOUNT text the strong key signed (from `KeelAccounts.render`):

```
KEEL v1 OPEN ACCOUNT
Chain 9800 (QoreChain Diana)
App 0xE3131a34a208a103C9aad7f5B0EA0a8a3ad5D962
Account 0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b
Key 0x7f0b16d4a8322292a4ad9fdd04171f523d961b5152096561a789fadc1b42fef1
Recovery sheet tip none
Safe account none
Nonce 1
Valid until block 10935503
```

WITHDRAW text the strong key signed:

```
KEEL v1 WITHDRAW
Chain 9800 (QoreChain Diana)
App 0xE3131a34a208a103C9aad7f5B0EA0a8a3ad5D962
Account 0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b
Amount 10.00 fUSD
Token 0xFcce87F10cBc83C965F27615AF7cc73A33461eAf
To 0x6C6838bb8F82bdccfa878aA19a2AE4469da74f9f
Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)
Leaves Keel to an outside address
Nonce 3
Valid until block 10935523
```

---

### `diana-m1b` (2026-11-29, superseded by `diana-m4`)

Why a second deployment: `diana-m1` has no KeelLens (its artifact did not exist yet) and its user window listed only KeelAccounts, so a Keel browser could not claim a pay link. D52: a new deployment gets a new name; `diana-m1` files are kept as history. Code: commit `64ffefa`.

```sh
export KEEL_ENV_FILE=/abs/path/to/.env.local
node scripts/deploy/index.js --network diana --name diana-m1b --dry-run       # 18 txs, Σ gas 25.04M, expected fee 2.82 QOR
node scripts/deploy/index.js --network diana --name diana-m1b --open-window   # what ran
```

#### Addresses (MEASURED: each has runtime code; the 26 read-back checks all returned true)

| Contract | Address | Creation tx | Block | gasUsed |
|---|---|---|---|---|
| **KeelAccounts** (window target 1) | `0x06b18E8e168391e31f362F2d89c1382C3a0ad958` | `0x271a6f6b03a032293b3f31c3bd408cda5fee33860b7c6e82b2afd53a3361f158` | 10,937,951 | 5,255,171 |
| **ClaimDesk** (window target 2) | `0xCD23E941665170c1e5c36D67364e30530b86eB17` | `0x00f26e7e4bf316b16ef226c9f35b26aa77cfdbaec79233567385696afa8d794c` | 10,937,948 | 1,643,843 |
| **KeelLens** (new) | `0x2F3764F7eb524DFa85F9064f05dDd12a140EA74b` | `0xb8423fbf6efc786b0ebea03aec56464c2abdc8f873e90a61c79fbbddeadfa2c2` | 10,937,954 | 3,695,788 |
| KeelLedger | `0xF2e4a9F25852B7Ab0F32B8e155591f2fc5D68e3a` | `0x26b69c22473b04ca571f20566b5a4256b4d00c6eb9257f4ac807c7033fdc853a` | 10,937,936 | 3,540,708 |
| KeelPolicy | `0x8Be2d7a406C002e591ED557AF49720C4c925a9FF` | `0x7d00028dea31e986c9784f26b918f43d3d94ae9efd3c90d4a502098f32729daa` | 10,937,941 | 4,071,169 |
| KeelRender | `0x364e6801991B849a22b46dd3AA58F5604f13E7D3` | `0x7c548abd2aae46f450a186715883682f5e9550170b7d806912e5cdf7c6523ef5` | 10,937,938 | 1,762,147 |
| KeelParams | `0x0fdD7D589626169c7511F6a96677F4e203967961` | `0x256c31c0456f13a1b09cf782c5f41afc4de579ff81cfbe61a9fd487e4ad316cf` | 10,937,934 | 2,954,642 |
| DepositBoxFactory | `0xF3a880C3805998Fa555B6D20E3DCE05d9FD5264D` | `0x10e6166150e3def38428b5e526c77163839fc1a60a14ce8733e0bce3892e4e5d` | 10,937,945 | 597,960 |
| WQOR | `0x7596a2eFD636785A093847F8D8DC96aC190f9E52` | `0x21824031ccc03b1e163eef5654db197ff019a7044f56dee61d5966445563a42d` | 10,937,943 | 350,138 |
| fUSD = KeelTestFUSD, a TEST TOKEN (symbol `tfUSD`, 6 decimals, asset 0) | `0xb3149AE7C16a8b540745197E6226d14521fed66c` | `0xbf0431e646dce4cb7a43ad6c54bf9e0073122e280b1b9441ffd0f428d8031257` | 10,937,932 | 627,583 |

- `windowTargets` = `["0x06b18e8e168391e31f362f2d89c1382c3a0ad958", "0xcd23e941665170c1e5c36d67364e30530b86eb17"]`: exactly KeelAccounts and ClaimDesk (decision and analysis below). `buildHash` `0x2a764966efff716d4dcf56d659c375e931b129fe8a64bd4c4f0ddb57d76180e7` (nine contracts, KeelLens included).
- Wiring, seeding, listing, reserve: as for `diana-m1` (one tx each; every hash, block and gas in `deployments/diana-m1b.journal.json`). KeelAccounts again needed the explicit 7,000,000 gas limit (estimation capped at 5M); the other 17 steps were estimated.
- Cost (MEASURED, dev balance): 43.1266 → 40.2558 QOR, **2.8707 QOR** (18 txs, Σ gasUsed 25,192,734, plus the window).
- KeelLens views by `eth_call` on Diana (MEASURED): `accountView` 35,361 gas, `walletKeyToday` 27,643, `heldOf` 40,144: far below the 5M cap.

#### ClaimDesk in the login window: what a thief with only the wallet key can do with it

Decision: the user's window lists exactly `[KeelAccounts, ClaimDesk]`, because claiming (`claim`, `commit`, `reveal`) is a direct ClaimDesk call. Before adopting it, every external function of `contracts/app/ClaimDesk.sol` was checked for what it can move and to whom, assuming a thief who holds the owner's wallet key inside an open session (so it can send any tx from the owner's address to either target). Verdict: **nothing new for the thief**; no function moves the owner's value anywhere it could not already go through KeelAccounts.

| Function | Who may call | What it can move, and to whom | Thief from the owner's address gains |
|---|---|---|---|
| `createClaimable`, `createLink`, `cancelBySender`, `createRequest`, `settleRequest` | `onlyAccounts` (KeelAccounts) | — (a direct call reverts `Unauthorized`) | nothing: these run only inside KeelAccounts, which applies the wallet key's limits |
| `claim(id)` | `msg.sender == claim.to` | the claim's shares, **to `msg.sender`** (shares if it is an open Keel account, else tokens) | only claims addressed TO the owner, delivered INTO the owner's own account |
| `commit(c)` | anyone | nothing (records a block number; first recording wins, so an honest commitment cannot be refreshed) | nothing; anyone can already do it from any address |
| `reveal(id, secret, claimer)` | anyone | a pay link's shares to the `claimer` fixed in a commitment made a block earlier | needs the link's secret; with it, anyone can already claim from ANY address without the owner's window. The money in a link has already left the owner's balance (it was a send, within the limits) |
| `expire(id)` | anyone, after 30 days | the claim's shares back to its **sender** (`c.from`) | nothing: returns to the sender only |
| `claimOf`, `requestOf`, `commitBlock`, `claimCount`, ... | views | — | — |

All movers use `noReentry` (KeelLedger's token-call flag); ClaimDesk holds no approvals and makes no arbitrary call. The only thing the listing gives a thief is the ability to spend the owner's window budget with cheap ClaimDesk txs (a `commit` costs ~46k gas), which it can already do with KeelAccounts txs (`endSession`, refused calls). **INFERRED from the code, not attacked on chain.** Test: `deploy.manifest_complete_and_targets_exact` now requires exactly `[KeelAccounts, ClaimDesk]`.

#### Crediting deposits (flush): the keeper

ARCHITECTURE intends an off-chain **keeper** (section 2.5, off-chain services: "`flush` of boxes on deposit events", with "its own Keel account and its own scoped window"); `KeelLedger.flush(owner, asset)` is open to anyone and credits only the box's owner (table row 1, I11). KeelAccounts has no flush entry point, and the user's window does not list the ledger, so the browser cannot credit and must not pretend to.

Implemented: `scripts/keeper/keeper.mjs`. A dedicated account (generated on first run, key in the git-ignored `.env.live`): funded with 1.5 test QOR from the dev account (MsgSend `A0BE1DD5…DA34F`), its ML-DSA-87 key registered as its first tx (`AC0589E9…6812`), and a window scoped to exactly `[KeelLedger]` (`2827E58F…6D69`, 17,280 blocks, 200 txs, 6 QOR). Every 4–5 s it reads `AccountOpened` events (in spans of ≤ 9,000 blocks), checks the fUSD balance of each box and calls `flush` where it is above zero. Keeper `0x833eF308aB6Cad812f2ca3012CF792dfd64c69c3` (`qor1svl0xz9tdjkcztev5vqjeaujmltyc6wrgml5ym`). MEASURED: a 400 fUSD deposit flushed in 3.9 s, gasUsed 368,151 (first flush also deploys the box), `0x220f999a…2d9816`. The app on Diana shows "Keel's keeper credits it automatically, usually within about a minute" under "Waiting to be credited" instead of a "Credit it now" button (the button exists only on the local chain).

#### Diana RPC limits: nothing in the app or SDK depends on them

- **5,000,000-gas cap on `eth_call`/`eth_estimateGas`**: the largest M1 user action estimates at 480,978 gas (Approver-signed send); KeelLens views ≤ 40,144; `render` and `nonceUsed` are small views. Only the deployment's KeelAccounts creation needs more, and the deploy script handles that one step (above). MEASURED in `apps/web/docs/diana-gas.json`.
- **State overrides empty the PQC precompiles**: no app or SDK path uses a state override (search of `sdk/keel` and `apps/web/src`: none). The deploy script's dry run uses one only for KeelPolicy's constructor (no PQC) and checks the KAT without overrides; `scripts/deploy/check-token.mjs` uses one for a token (no PQC).
- **NEW, MEASURED 2026-11-29: `eth_getLogs` refuses spans over 10,000 blocks** (`maximum [from, to] blocks distance: 10000`, about 4 h of Diana blocks). The app read every event from the KeelAccounts creation block in one call: every list (waiting items, payees, claims, activity) would have failed about four hours after deployment. Fixed: `sdk/keel/logs.js` reads in spans of 9,000 blocks and remembers what it has read (tests `unit.logs_span_at_most_10000_blocks`, `unit.logs_failed_span_is_not_skipped`); the keeper uses it too.

#### Gas and session budget, every M1 action measured once (MEASURED, `apps/web/scripts/diana-gas-probe.mjs`)

Account `0x55f2ab299AADEcC1a123602D02853CF53067CA61`, through the SDK's KeelClient, the real Approver core and the in-page session provider, before the policy change below (so Approver-signed limits = the estimate). Window value = gasLimit × 212.5 gwei; fee = gasUsed × 112.5 gwei. All 21 txs status 1; none billed at the 50 % floor. Spent 0.619 QOR in total.

| Action | Function | Signed by | estimate | gasLimit | gasUsed | used/limit | fee QOR | window QOR | tx |
|---|---|---|---|---|---|---|---|---|---|
| open account | `open` | Approver | 431,115 | 431,115 | 402,819 | 93% | 0.0453 | 0.0916 | `0x8f5a00b9…8d9c` |
| log in | `startSession` | Approver | 406,698 | 406,698 | 244,877 | 60% | 0.0275 | 0.0864 | `0x3ad983a1…e144` |
| send 5, new person | `send` | wallet key | 344,059 | 395,668 | 344,059 | 87% | 0.0387 | 0.0841 | `0x7266ea98…be18` |
| send 150, new person | `send` | Approver | 480,978 | 480,978 | **480,978** | **100%** | 0.0541 | 0.1022 | `0x0c8e1623…5c3c` |
| withdraw 10, new address | `withdraw` | Approver | 433,263 | 433,263 | 366,720 | 85% | 0.0413 | 0.0921 | `0x8c426f8c…1cee` |
| save payee | `savePayee` | Approver | 412,057 | 412,057 | 400,908 | **97%** | 0.0451 | 0.0876 | `0x6896aa10…49ec` |
| remove payee | `removePayee` | wallet key | 49,466 | 56,886 | 44,586 | 78% | 0.0050 | 0.0121 | `0x42e8d09f…9470` |
| lower limits | `setLimits` | wallet key | 55,722 | 64,081 | 55,722 | 87% | 0.0063 | 0.0136 | `0x78ee5ebc…5521` |
| raise limits (held 48 h) | `setLimits` | Approver | 439,322 | 439,322 | 363,034 | 83% | 0.0408 | 0.0934 | `0x53dafa76…0128` |
| cancel held item | `cancel` | wallet key | 74,659 | 85,858 | 74,659 | 87% | 0.0084 | 0.0182 | `0x147c3ba8…1ed2` |
| create pay link | `createLink` | wallet key | 220,314 | 253,362 | 220,314 | 87% | 0.0248 | 0.0538 | `0x70f2d2cf…1f20` |
| cancel pay link | `cancelClaimable` | wallet key | 76,373 | 87,829 | 75,830 | 86% | 0.0085 | 0.0187 | `0x68d782a3…efd8` |
| claim a link: commit | `commit` (ClaimDesk) | wallet key | 45,775 | 52,642 | 45,775 | 87% | 0.0051 | 0.0112 | `0xd2ff426b…2d9d` |
| claim a link: reveal | `reveal` (ClaimDesk) | wallet key | 86,590 | 99,579 | 86,590 | 87% | 0.0097 | 0.0212 | `0x0a7a8930…8922` |
| set safe account (held 72 h) | `setSafeAccount` | Approver | 415,984 | 415,984 | 343,355 | 83% | 0.0386 | 0.0884 | `0xcc1f5bae…3f98` |
| cancel held item | `cancel` | Approver | 400,115 | 400,115 | 255,788 | 64% | 0.0288 | 0.0850 | `0x0697e53c…c533` |
| freeze | `freeze` | wallet key | 30,572 | 35,158 | 30,572 | 87% | 0.0034 | 0.0075 | `0xe110c9e0…9db6` |
| unfreeze | `unfreeze` | Approver | 404,490 | 404,490 | 241,711 | 60% | 0.0272 | 0.0860 | `0xa802848f…475e` |
| log in again (window reused) | `startSession` | Approver | 406,422 | 406,422 | 244,601 | 60% | 0.0275 | 0.0864 | `0x23ea4e20…4b06` |
| log out (contract) | `endSession` | wallet key | 28,539 | 32,820 | 28,539 | 87% | 0.0032 | 0.0070 | `0x0ebda471…c157` |
| flush (keeper) | `KeelLedger.flush` | keeper | 372,951 | 428,894 | 368,151 | 86% | 0.0414 | — | `0x220f999a…2d9816` |

Cosmos lane, same account: window open with OPEN ACCOUNT `470AFFAB…09CD`, window close `9F861597…FE0B`; registration fee 58,364 uqor (keeper's, same message), window open/close ~37,000 uqor each.

**Finding and change (MEASURED → decided):** the rule "Approver-signed calls: gasLimit = estimate" (LIVE_GATES W7, from a test harness whose estimate was 1.6× its real use) leaves **no headroom** for Keel's own Approver-signed calls: an Approver-signed `send` used exactly its estimate and `savePayee` 97 % of it. Any small difference between the estimate's state and the including block's (a day rollover in the allowance counters, a newly warm/cold slot) would run out of gas, and an out-of-gas tx is billed in full and shown to the user as a failure. **The SDK now sends Approver-signed calls with ceil(estimate × 1.10)** (`defaultGasPolicy`, `strongGasLimitFor`; tests `client.gas_policy_per_call`, client test updated). Cost: none in fees, because with × 1.10 every measured Approver-signed call still uses more than half its limit (lowest: unfreeze 241,711 of 444,939 = 54 %), so the 50 % billing floor never applies; only window value rises by 10 % (≤ 0.112 QOR per call). Everyday calls keep × 1.15 (they used exactly their estimates too, so 15 % is their only margin).

**Session budget (default window: 15,000 blocks ≈ 6 h, 120 txs, 12 QOR).** Per tx the window is charged gasLimit × 212.5 gwei: Approver-signed 0.08–0.11 QOR, an everyday send 0.084, small actions 0.007–0.054. A normal session (log in 0.1, ten sends 0.84, three Approver actions 0.33, one pay link 0.054, a claim 0.033, log out 0.007; 17 txs) uses about **1.4 QOR of window value**: 12 QOR covers roughly 110–140 such actions, so **the 120-transaction cap binds first, not the 12 QOR**. Defaults kept. What does bind a new user is their actual QOR: real fees are 0.003–0.054 QOR per action (about 0.03 on average) and every admission needs balance ≥ gasLimit × 212.5 gwei (up to ~0.12 QOR) to be held at that moment, so **1 test QOR ≈ 25–30 actions** after the one-off registration (~0.06–0.09) and window (~0.04–0.06) fees.

#### Official fest tokens (MEASURED read-only, `scripts/deploy/check-token.mjs`)

The organisers' fUSD `0x97143B771D34ddb9130b807b135Ae675A5a963CA` (fETH `0x02292293c13880a26242690eb70a0e42B8E91c28`, 18 dec; fBTC `0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A`, 8 dec) come only from the official faucet (sign-in, once a day); the dev account holds none, so `diana-m1b` keeps the labelled test fUSD (a brand-new demo user gets funds without a sign-in).

- fUSD metadata by RPC: name "Fest USD", symbol `fUSD`, 6 decimals, totalSupply 1,000,000,000 fUSD, 1,798 runtime bytes, no EIP-1967 proxy slots, no `permit`/`DOMAIN_SEPARATOR`/`nonces`/`eip712Domain`, no `owner`/`paused`/fee getters, no mint/burn/blacklist/pause selectors in its code: a plain ERC-20.
- **Fee-on-transfer check without holding the token**: an `eth_call` puts `scripts/deploy/contracts/TokenProbe.sol` at a scratch address, writes a balance into the token's storage (balances mapping found at slot 0) and transfers. 1,000 base units: debited 1,000, received 1,000 (23,737 gas). 2,000.001 fUSD: debited = received = 2,000,001,000. **Not fee-on-transfer; the deploy script would list it.**
- `KEEL_FUSD=0x97143B…63CA node scripts/deploy/index.js --network diana --name <name> --dry-run` runs through (16 txs, expected fee 2.32 QOR); the seed transfers are refused only because the dev account has no official fUSD (`ERC20InsufficientBalance`); a real run stops earlier with `NotFunded`. The dry run first exposed a script bug, now fixed: with an existing token, the dry run's KeelPolicy constructor check (an `eth_call` creation from the deployer) landed exactly on the stubbed KeelParams address and failed; it now creates from a scratch sender.
- **How much official fUSD a deployment needs**: SEED_UNITS = 1,000 base units (0.001 fUSD; a contract constant, `KeelLedger.listMarket` requires it) **plus the reserve seed**, which is **only a script constant** (2,000 fUSD, D63; no contract checks it). New option `KEEL_RESERVE_SEED=<whole fUSD>` (0 allowed: no reserve transfer, no sweep), test `deploy.reserve_seed_override`. So a deployment with official fUSD needs 2,000.001 fUSD by default, or e.g. 50.001 with `KEEL_RESERVE_SEED=50`.
- **What the app changes for official tokens**: nothing in the build but the manifest. When the manifest's fUSD is a fest token (`isOfficialFestToken`, `apps/web/src/shared/config.ts`), "Add money" says "get fUSD from the fest faucet (dashboard.qorechain.io/faucet, sign-in, once a day)" with the link; with the test token it says the demo host's faucet sends it. The demo faucet helper refuses to mint anything but the test token (symbol check).

---
