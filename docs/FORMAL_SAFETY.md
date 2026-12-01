# Formal safety of Keel: what can be proved, what is false, and what to change

Status: analysis written as a proposal; **section 0.0 below records which counterexamples were later FIXED**, by which commit and which test. The rest of the text is kept as written (history), so it still describes the system before those fixes. Written against `main` at `43d71f2`. Every claim cites a contract function, a test or a document section. Where I read code and did not run it, I say **(read, not run)**. Where I am unsure, I say so and name the experiment that would settle it.

Contents
- 0. Results in one page
- 1. System model (state, actors, chain assumptions)
- 2. What "loss" means (three definitions)
- 3. Theorems, proofs and counterexamples
- 4. Every storage write that can lower a victim's claim (the transition census)
- 5. Conservation laws and channel capacities
- 6. Cost of attack in capital and time
- 7. Entropy and exposure of every secret
- 8. What the signer authorises: injectivity of the signed text
- 9. Why per-action rules leaked, and a by-construction alternative
- 10. Trust, permissionlessness and the walkaway test
- 11. Post-quantum correctness
- 12. Ranked recommendations, with change sizes
- 13. Experiments that would settle the open points

---

## 0. Results in one page

### 0.0 Fix status (hardening pass, after this analysis)

| Id | Status | Commit | Tests that assert it |
|---|---|---|---|
| C1 | **FIXED in 0882caa.** A safe account must accept the account first (`KeelAccounts.acceptAsSafe`, sent by the safe account itself; `open`/`setSafeAccount` refuse otherwise, `sheetMove` refuses after a revocation). `KeelLedger.movePosition` refuses a source with debt and moves supply shares only; no debt, collateral bit or debt bit is written; `clearOnMove` keeps the moved-from account's limits. A stolen key of the safe account gains nothing by accepting: a move only adds balances | 0882caa | `invariants.c1_fixed_*` (3, strict, victim loss 0), `invariants.repro_I4_C1_seed100000_fixed`, `accounts.sheet_move_refused_with_debt_moves_balances_only`, `ledger.movePosition_supply_only_refuses_debt`, `policy.clear_on_move_cancels_outflows_and_clears_payees_keeps_limits`; the campaign checks C1 as a hard violation, including a new check that an actor holding none of an account's keys never changes its limits and, for an account without debt, never gives it debt, never changes its collateral mask and never lowers a balance |
| C2 | **FIXED in 07249fe.** Liquidator mode, `setLiquidatorMode`, the LIQUIDATOR MODE text and the repay-and-take liquidation are deleted. `liquidate(account, debt, c, maxRepay)` is the pool sale only, callable by anyone, and never uses the caller's balance. Side effect: with no liquidation path that works without pool liquidity, liquidations wait while the pool sale fails minOut (bad debt can grow), and consecutive sales need the liquidation reference to follow the pool | 07249fe | `invariants.c2_fixed_wallet_key_liquidation_never_spends_victim_funds` (strict), `accounts.liquidate_pool_sale_only_liquidator_balance_untouched` |
| C3 | **FIXED in b10879c** by deletion: the Tripwire, its latch in KeelParams, every `TripwireFired` branch and `sheetExit` are gone, so there is no global switch that disables exits (this also removes C9) | b10879c | `invariants.c3_fixed_no_tripwire_account_without_safe_keeps_its_exits`, `invariants.c3_fixed_sheet_front_run_cannot_burn_uses_or_redirect` (strict) |
| C5 | **FIXED in 3d5a39a.** `KeelLedger.listMarket` refuses a symbol already listed (`BadSymbol`), and SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL print `Pool token <address>`, COLLATERAL prints `Token <address>` or `Pool token <address>` | 3d5a39a | `invariants.c5_fixed_duplicate_symbol_refused_and_texts_name_the_token` (strict), render goldens, `render.R2.amount_never_rounded_fuzz`, `invariants.i8_distinct_calls_render_distinct_texts` |
| C6 | **FIXED in 44c10b4** by deletion (recommendation 9 and section 10's "delete every role"): `AdminQuorum`, `PriceBrake`, `BrakeBudget`, every `KeelParams` setter, the pause and the brake state, every pause/brake branch in `KeelPools` and `KeelCredit`, the admin listing path, the reporter role and the SDK / deploy / model parts that existed only for them are gone. `KeelParams` is constants only (no storage, no non-view function). Nothing but price movement and interest can move a borrower's health. After sealing, no address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either. Measured side effect: the brake used to push the honest borrower's first liquidation to 12 h or later; now it comes after the automatic 30-minute flag (`credit.honest_partial_906`, the rows are unchanged; the brake row is gone). No measured bound used the brake or the pause: after the deletion the thief suites, the credit loss tables, the C1-C10 counterexamples and the invariant CI campaign pass unchanged (campaign: 0 violations; the deployer actor's attempts all refused) | 44c10b4 | `invariants.c6_fixed_nobody_can_make_a_healthy_borrower_unhealthy` (strict), `params.no_function_can_change_anything (ABI and bytecode)`, `params.values_identical_after_a_year_and_any_calls`, `params.fixed_values_inside_the_deleted_setters_bounds`, `sealed.every_function_of_every_contract_deployer_equals_stranger`; the campaign checks C6 as a hard violation (KeelParams' views and code hash equal at every liveness probe) |
| C10 | **FIXED in 44c10b4.** `KeelLedger.seal()` (deployer, once, only when every module is wired) ends listing and wiring for ever: `listMarket`, `KeelPools.listPool` (it reads `isSealed`), every `wire` and a second `seal` revert for everyone. The deploy script seals as its last step, checks it on chain and lists it in the dry run | 44c10b4 | `deploy_full.c10_fixed_no_residual_launch_slots`, `invariants.c10_fixed_sealed_deployer_has_no_power` (strict), `deploy_full.seal_is_the_last_tx_and_leaves_the_deployer_no_power`, `ledger.keelparams_real_listing_and_rates`; the campaign's deployer actor class tries every former entry point and any success is a hard violation (C10) |
| C11 | **Open, by design** until key adoption exists. Measured: after a chain-key rotation (on QoreChain only possible with the account's ML-DSA key) every strong-key path refuses `KeyChanged`; the wallet-key cancel, `freeze` (which blocks every held execution) and the sheet remain. The campaign's earlier KeyChanged liveness failures came from a mock registry that let a wallet-key-only thief rotate the key, which W3 shows the chain refuses (0cb99d2) | 0cb99d2 | `invariants.keychange_*` |
| C4, C7, C8 | Open (not in this pass) | — | — |

### 0.1 Theorems and their status

> Note: the Status column below is as written before the fixes of section 0.0. After C2 (liquidator mode deleted) the "liquidator mode off" scope of T2, T2' and T3 is the only mode that exists; T7, T8 and T9 are moot (admin quorum, brake and tripwire deleted); T10 now holds because symbols are unique (C5). The proofs are hand arguments, not machine-checked, and were not re-derived line by line after the fixes; the campaign and the C-tests in `test/app/invariants/` are the executable check.

"PROVED" means the argument in section 3 covers every transition in the census of section 4 for that adversary, under the stated loss definition and assumptions. "FALSE" means a counterexample trace is given. "EMPIRICAL" means it is supported by search and fuzzing only, and why no proof is available is stated.

| # | Published claim, as stated precisely in section 3 | Status |
|---|---|---|
| T1 | Wallet key, logged out: the victim's own key causes loss 0 | **PROVED** (contract session check, plus chain gate W2 as an assumption) |
| T1' | Logged-out victim (no key compromised at all) loses 0 | **FALSE**: C1 (an unrelated account pushes its debt into the victim), C7 (socialised loss) |
| T2 | Wallet key in a session: ≤ eNew + eLoss = 110 per rolling 24 h (manipulation < 24 h), ≤ 550 per 30 days | **PROVED for accounts with liquidator mode off**, under definition L_P0 and Lemma A's hypothesis; **FALSE with liquidator mode on** (C2) |
| T2' | Wallet key, any manipulation of any length: ≤ eNew + eSwap = 600 per 24 h | **PROVED** (liquidator mode off; same scope). Simpler than the model's 550 search figure and needs no hypothesis on the manipulation |
| T3 | Both keys, first 24 h, borrow limit never raised: ≤ 1,110 (1,600 with a manipulation pre-held over 24 h) | **FALSE**: C2 (liquidator mode is switched on instantly by the strong key, then the wallet key repays an attacker's loan at a stale-high price). **PROVED** once liquidator mode is removed or held, for the remaining channels |
| T4 | Both keys, borrow limit L: "1,110 plus the F10 exposure" | **Not a bound**. Best provable statement: ≤ 1,110 + everything enabled as collateral. The F10 table itself (8,113.83 at L = 5,000, ×0.3) exceeds 1,110 + L |
| T5 | Savers lose at most the live `statedMaxLoss` | **EMPIRICAL**. Depends on liquidations executing (liquidity, keepers, brake), on admin listings, on the ratchet. No proof possible without a liquidity assumption |
| T6 | Honest borrower: loss table F4 | **Not bounded** (inherent; up to the whole collateral). Correctly published as a table |
| T7 | Admin quorum cannot move funds or block exits | **Moot after C6** (there is no admin quorum). Before: PROVED for direct effects on accounts without debt; FALSE for "cannot block exits" for borrowers (C6); indirect loss via listing EMPIRICAL; a duplicate symbol broke the signed text (C5) |
| T8 | Brake reporters can only delay | **PROVED** (one call site). Indirect: delayed liquidation feeds socialised loss |
| T9 | After the tripwire, exits keep working | **FALSE**: accounts without a safe account have no exit at all; `sheetExit` can be front-run with an empty asset list to burn every sheet use (C3) |
| T10 | The signed text is an injective function of the action and binds chain, contract, account, nonce, deadline | **PROVED** if asset symbols are unique; **FALSE** otherwise (C5: five templates print a symbol without an id or token address, and symbols are not unique) |
| T11 | Per-asset conservation (ledger I1, I2; pools I5; escrow I17) with rounding against the actor | **PROVED by inspection** of every mutator (argument in section 5), supported by the fuzz runs; holds only for standard ERC-20 tokens (listing policy not enforced in code) |
| T12 | A Keel signature cannot be replayed on another chain, contract, account, nonce or after its deadline | **PROVED inside Keel**. Across protocols that use the same ML-DSA key (Cosmos transactions, other dApps) it rests on a message-format assumption that was **not measured** (section 11) |

### 0.2 Counterexamples and uncovered transitions, most severe first

| Id | Severity | What | Who can do it | Needs a victim key? |
|---|---|---|---|---|
| **C1** (FIXED, see 0.0) | Critical | **Unsolicited position push.** Any account may name *any* registered address (including any open Keel account) as its safe account at `open`, instantly, with no consent. `sheetMove` then moves the attacker's whole position, **including its debt**, into the victim, and ORs the attacker's collateral bits into the victim's collateral mask, so the victim's own balances of those assets become collateral for the attacker's debt. Net loss at P0 when the pushed position is under water; liquidation of the victim's own balances in a crash; and the victim's sends and withdrawals become gated by the health rule. | Anyone | **No** |
| **C2** (FIXED, see 0.0) | High | **Mode-A liquidation is an unmetered wallet-key channel.** With liquidator mode on, the wallet key repays someone else's debt from the victim's balance and receives collateral valued at the oracle price pO, with nothing charged to any limit. An attacker manufactures an unhealthy loan at a pumped price and has the victim's key liquidate it while pO is still high. Liquidator mode is switched on by the strong key **instantly** (no hold), so a both-keys thief gets this channel at t0. | Wallet-key thief (if the owner opted in); both-keys thief always | Yes |
| **C3** (FIXED, see 0.0) | High (after the tripwire) | After the tripwire fires, accounts with no safe account cannot withdraw anything, ever. Accounts with a sheet can be griefed: the revealed preimage is visible in the mempool and a front-runner calls `sheetExit(account, preimage, [])`, which consumes the use, cancels pending outflows and freezes the account while paying out nothing; eight repetitions exhaust the sheet. | Anyone with a forgery fires; anyone front-runs | No |
| **C4** | Medium-high | **Permanent valuation poisoning.** `pHi` includes the all-time peak of pO and `pLo` the all-time floor (`KeelPools.oracleExt`). One temporary manipulation, or the first mint of a newly listed pool at an absurd price (anyone may first-mint; `KeelPools._firstMint` sets pO = spot), fixes the peak forever. Every later outflow of that asset is valued at the poisoned peak, so it no longer fits any limit, including the 250,000 daily total. The asset's balances become effectively non-withdrawable except through the sheet. | Anyone with capital (pump) or anyone at all (first mint of a new pool) | No |
| **C5** (FIXED, see 0.0) | Medium | **Signed-text collision.** SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL and COLLATERAL print the asset symbol only, and `KeelLedger.listMarket` does not make symbols unique (the PriceBrake text adds the id for exactly this reason). After a duplicate-symbol listing, one signature authorises the same action on either pool. | Admin listing plus whoever submits the transaction (wallet key, or a compromised app origin) | Signature from the owner |
| **C6** (FIXED, see 0.0) | Medium | Admin cuts collateral factor to 0 in one proposal (several 5-point calls); every send, withdrawal and swap of an account with debt then fails the health rule. The AdminQuorum header says exits cannot be blocked. | Admin quorum | No |
| **C7** | Medium (structural) | Every balance in Keel is a lending supply share; `KeelLedger.socialise` (callable by anyone through `KeelCredit.socialise`) lowers the loss factor of every holder of that asset, including pools. No account bound covers this channel. | Anyone who can create bad debt | No |
| **C8** | Low-medium | Pay-link reveal race: if the honest `reveal` is not included in the block it targets, a watcher who saw the secret commits in that block and reveals in the next. | Mempool watcher | No |
| **C9** | Low (statement) | The tripwire's key has no short secret key by construction, so it cannot detect a break that works by key recovery (the most likely lattice failure mode). | n/a | n/a |
| **C10** (FIXED, see 0.0) | Low | `KeelPools.listPool` lets the deployer list pools while fewer than 3 exist, with no "before the first deposit" condition (unlike `KeelLedger.listMarket`). | Deployer | No |
| **C11** | Info | Rotating the chain key bricks every strong-key path of the account (`PQGate.pinnedKey` reverts `KeyChanged`) until key adoption (A4) exists. Only the sheet works. | Owner | n/a |

### 0.3 Role deletions recommended

Delete **AdminQuorum** (make every market parameter immutable at listing), delete **PriceBrake**, remove **mode-A liquidation** (or isolate it), remove the **deployer's residual listing path** in `KeelPools.listPool`, and either delete the **Tripwire** or make every account carry a sheet with a non-griefable exit. Keepers are already permissionless and should stay so. Section 10 has the table.

### 0.4 Signed messages, in one paragraph

Inside Keel the format is sound: every user text starts `KEEL v1 <TAG>` and carries `Chain`, `App`, `Account`, `Nonce`, `Valid until block` (`ClearText.begin`, `ClearText.finish`), the nonce is a per-account bitmap consumed before verification (`KeelAccountsBase._useNonce`), the deadline is at most 2,520 blocks ahead (`_strong`), and replay protection does not depend on signature bytes, so ML-DSA hedged-signing malleability is irrelevant. Two gaps: (1) C5 above (symbol-only lines); (2) ML-DSA is used with an **empty FIPS 204 context** (`QorePQC.sol` line 9), with the **same key** that signs the account's Cosmos transactions, so separation from other protocols rests on the first bytes of the message (`K`, 0x4B, against a protobuf SignDoc's 0x0A). That is plausible but was not measured against QoreChain's actual hybrid-signing preimage.

### 0.5 Ranked change list (detail and sizes in section 12)

1. Consent for safe accounts, and never merge collateral bits into an existing position (C1). KeelPolicy and KeelAccounts, a few hundred bytes.
2. Delete mode-A liquidation from KeelAccountsExt, or hold its activation 48 h and meter it (C2). Saves about 1 KB.
3. Mandatory safe account at `open`, and `sheetExit` pays out every listed asset with no caller-chosen list (C3). About 100 to 200 bytes in KeelAccounts.
4. Unique symbols at listing, and the asset id or token in every template (C5). About 200 bytes in KeelLedger and 300 in KeelRender.
5. Replace all-time peak/floor with a bounded-memory band, and hold rather than refuse (C4). OracleLib/KeelPools; KeelPools has only about 289 bytes of headroom, so code must move out.
6. Isolate lending: credit sub-accounts funded by a metered outflow. This is the change that turns T4 into a theorem.
7. Optional, the by-construction meter of section 9 as one module.
8. Delete AdminQuorum and PriceBrake; make KeelParams immutable.

---

## 1. System model

### 1.1 Symbols

- Assets `i ∈ {0, …, n−1}`, `n ≤ 8` (`K.MAX_ASSETS`); `i = 0` is fUSD, valued at face (an assumption, A10 below). Pools `p ∈ {0, …, m−1}`, one per volatile asset (`KeelPools._poolOfAsset`).
- Ray `= 10^27`, Wad `= 10^18`.
- Ledger market state per asset (`KeelLedger.Mkt`): `cash_i`, supply shares `S_i`, debt shares `D_i`, supply index `I_i`, borrow index `B_i`, `reserve_i`, loss factor `LF_i`.
- Per holder `h` (an account, a pool holder pseudo-address `KeelPools.poolHolder`, KeelPolicy as escrow holder, ClaimDesk, DEAD): `S_{i,h}`, `D_{i,h}`, collateral mask `cm_h` (16 bits: 8 assets, 8 pools), debt bits.
- Claim of holder h in asset i: `q_{i,h} = S_{i,h} · I_i · LF_i / Ray²` (rounded down when credited, up when debited). Debt: `d_{i,h} = D_{i,h} · B_i / Ray`.
- Pool p: curve reserves `(x_p, y_p)`, owned shares `(σX_p, σU_p)`, LP total `L_p`, LP units `lp_{p,h}`. Oracle (`OracleLib.State`): spot `s = y/x`, TWAP over 30 min, speed-limited `pO` (`pO'/pO ≤ 1.1^{dt/1800}`), `low24/high24`, `low7d/high7d`, `kMin24`, `kMin7d`, `k6h`, all-time `peak`/`floor` of pO. Conservative prices `pHi = max(s, pO, high24, high7d, peak)`, `pLo = min(s, pO, low24, low7d, floor)` (`KeelPools.oracleExt`).
- Account policy state (`KeelPolicy.Acct`): limits `(eNew, ePayee, eSwap, eBorrow, total)`, rolling rings per bucket, payees, held items with escrow, safe account and sheet tip with uses, flags (`liquidatorMode`, `autoRepay`, `agent`), cancel quota.
- Account authority state (`AccountsStorage.Account`): `opened`, `closed`, `pinnedKeyHash`, `sessionUntil`, `frozenUntil`, nonce bitmap.
- Credit state (`KeelCredit`): ceiling attribution snapshots `_snap`, usage `_used`, ratchet `_ceil`, unhealthy notes `_noted`.
- Global: `KeelParams` (market and pool parameters, default limits, pause, brake, tripwire latch).

### 1.2 Actors and adversary classes

| Class | Capability |
|---|---|
| O | The owner: wallet key and Approver key, honest, may be absent for any duration |
| A_E^out | Holds the wallet key (secp256k1); no session open |
| A_E^in | Holds the wallet key; a session is open (`block.number ≤ sessionUntil`) |
| A_Q | Holds the Approver key (ML-DSA-87) only |
| A_EQ | Holds both keys (copies; the owner keeps its copies) |
| A_3 | An arbitrary third party with its own Keel accounts (sybils), any number |
| A_C | A price manipulator with capital C trading through Keel pools; with sybils; may hold a price for any time |
| A_L | Liquidators and keepers (permissionless calls) |
| A_admin | 3 or more AdminQuorum member keys and ticket secrets |
| A_brake | 2 or more PriceBrake reporter keys |
| A_dep | The deployer key |
| A_web | Control of the hosted app origin (and, in single-origin hosting, the Approver origin) |
| A_qc | Can forge secp256k1 (Shor) but not ML-DSA-87; Grover on hashes and symmetric keys |
| A_ml | Can forge ML-DSA-87 (a break of the scheme or of the precompile) |

Adversaries compose: the interesting cases are A_E^in + A_C + A_3, A_EQ + A_C + A_3, and A_3 + A_C alone (no victim key).

### 1.3 Chain assumptions (facts about QoreChain, not about Keel)

Each is MEASURED on Diana in `docs/LIVE_GATES.md` unless marked; none is a property Keel can enforce.

- A1 (W2) With no open window, no EVM transaction from the account is admitted by either route; nothing is charged.
- A2 (W3) The classical key alone cannot open a window, register, rotate or migrate the PQC key, or consent to a 7702 delegation.
- A3 (W4) A window scopes only the transaction recipient; internal calls are unrestricted. Keel relies on KeelAccounts never offering an arbitrary call (`KeelAccounts` header; the single `delegatecall` targets the immutable `EXT`).
- A4 (W5) A transaction signed before logout may execute in the next window if its nonce lines up; Keel's own session check is the binding control.
- A5 (W7, R2) `pqcVerify` verifies pure ML-DSA-87 with an empty context, deterministic and hedged; costs 96k–111k gas inside a transaction.
- A6 (W14) Transient storage is cleared between transactions (the re-entrancy lock relies on it).
- A7 (W9) A new window replaces the old one.
- A8 (THREAT_MODEL 2.9) Validators are trusted: liveness, censorship resistance, correct precompiles. On mainnet the precompiles currently answer success with empty data, so every strong-key action reverts (`docs/BASE.md`, not re-run).
- A9 (NOT MEASURED) The registration race: before an account's registration lands, whoever holds its classical key can register its own ML-DSA key.
- A10 fUSD is worth 1 unit of account. Keel never prices fUSD.
- A11 The public mempool is visible to everyone (assumed; it is what makes C3 and C8 possible).

---

## 2. What "loss" means

Earlier holes hid in the loss definition, so three are kept apart.

For a price vector `P` (one price per volatile asset; fUSD = 1), the **value** of account v is

  `V_P(v) = Σ_i q_{i,v} P_i + Σ_p (lp_{p,v} / L_p) · 2√(k_p P_{x(p)}) − Σ_i d_{i,v} P_i + R_v`

where `2√(kP)` is the LP arbitrage value (the value of the position after arbitrage to price P), and `R_v` is what is still recoverable by v alone: escrow of its own pending held outflows and its own open claimables and links. This is exactly the valuation of `test/app/accounts/thief_m3.test.js` (header lines 6–9, `value()` lines 89–113), except that the test also credits value that reached the victim's own honest payee.

- **L_P0 (the published definition).** `L_P0(A, [t0, t]) = V_P0(s_{t0}) − V_P0(s_t)` with `P0` the fair price before the attack, held fixed. A manipulation is assumed restored. Value that reached an honest saved payee is not lost (a definitional choice that matters only if the payee colludes; then add `ePayee` per day).
- **L_cf (counterfactual).** `L_cf = sup_{P ∈ 𝒫} [V_P(s_t^honest) − V_P(s_t^attack)]` where `s^honest` is the state the owner would have had without the attack and `𝒫` a set of final prices. This counts exposure the thief created: a fair-priced swap of fUSD into fETH before a genuine crash is 0 under L_P0 and positive under L_cf. **No published bound is stated under L_cf.** Under L_cf every channel that changes asset composition has capacity equal to its *notional*, not its anchor loss (eSwap 500 a day for the wallet key, not eLoss 10).
- **E_lo (conservative equity).** `E_lo(v) = min_{P ∈ ×_i [pLo_i, pHi_i]} V_P(v)`. Used in section 9. Since `V_P` per asset is `αP + β√P + γ` with `β ≥ 0` (LP), it is concave in each price and its minimum over a box is at a vertex, so E_lo needs 2 evaluations per asset.

Lemma A (anchor containment). (a) If `pO = P0` at some instant `t* ≥ t − 24 h`, then `low24(t) ≤ P0 ≤ high24(t)`. (b) If `pO = P0` at some instant after listing, then `floor(t) ≤ P0 ≤ peak(t)` for all later t, and `pLo(t) ≤ P0 ≤ pHi(t)`. Proof: the 25 hourly lanes cover every instant of the last 24 h and record min/max pO tick-quantized outward (`OracleLib` header, "Buckets"); peak/floor are all-time extremes of pO including the current value (`OracleLib.ext`, `KeelPools.oracleExt`). Hypothesis (a) is what "manipulation held less than 24 h" means precisely: **the fair price was the oracle price within the last 24 h.**

Lemma B (removal is not a loss at a restored price). Removing a fraction f of a pool with reserves (x, y) at spot s gives `(fx, fy)`, worth `f√k (P0/√s + √s) ≥ 2f√(kP0)` at P0 (AM-GM). So under L_P0 a removal at any spot is a gain or neutral.

Lemma C (repay is value-neutral). `KeelLedger._repay` burns supply worth `repaid` (rounded up) and debt worth `repaid` in the same asset, so `V_P` changes by at most one rounding unit for every P.

Lemma D (LP value at a fixed price never falls through others' trades). On a swap `x·y` never falls (`KeelPools` header, I5, fee retained); mint and burn are pro rata with rounding against the actor (`_mint`, `_burnUnits`); fold adds surplus. Hence `2√(k P0)/L` is non-decreasing under every third-party pool transition **except** `onLoss` rescaling (socialisation) and liquidation unwinds of the victim's own LP.

---

## 3. Theorems, proofs and counterexamples

Each theorem is "for adversary class A, horizon T, L(A, T) ≤ f". The proof method is the census of section 4: for each storage write that can lower V for the victim, show which check bounds it for that adversary.

### T1. Wallet key logged out: loss 0 from the victim's own key. PROVED

Statement. For A_E^out acting alone, over any T, the transitions *initiated with msg.sender = victim* change `V_P(v)` by ≤ 0 rounding units for every P.

Proof. Every entry point of KeelAccounts and KeelAccountsExt reachable with an empty signature either (i) checks `block.number > s.sessionUntil → NoSession` (`_authorize`, `_walletKey`), or (ii) is shrink-only: `endSession`, `freeze`, `removePayee`, `setLimits` with empty signature (KeelPolicy refuses any increase, `BadLimits`), `invalidateNonces`, `cancelClaimable` (returns value to the sender), `setLiquidatorMode(false)`, `repay` (Lemma C). Shrink-only calls do not lower V. Independently, A1 means the chain admits no EVM transaction at all.

What is not covered: transitions initiated by others (T1' below).

### T1'. A victim whose keys are safe loses nothing. FALSE

Counterexample C1 (section 3.C1) and channel C7 (socialisation). Neither needs any victim key, session or action.

### T2. Wallet key in a session: ≤ eNew + eLoss per rolling 24 h. PROVED, liquidator mode off

Statement. Let v have `liquidatorMode = false` for all of [t0, t0 + T]. Let A = A_E^in + A_C + A_3. Suppose Lemma A(a)'s hypothesis holds at every action (the fair price P0 was the oracle price within the last 24 h). Then for every 24 h window W, `L_P0(A, W) ≤ eNew + eLoss` (110 at defaults), plus `ePayee` (500) if a saved payee colludes; for every 30-day window, 5 times that. Liquidations caused by the price alone (F4) are excluded because the wallet key's health rule keeps H_CF ≥ 2.00 after any action that lowers it (`KeelAccountsBase._health` with `E_HEALTH_BPS = 20,000`).

Proof by channel (wallet-key entry points, `KeelAccounts.sol`, `KeelAccountsExt.sol`):

| Entry point | Effect on V_P0 | Check | Bound |
|---|---|---|---|
| `send`, `createLink` to new | −(amount × P_i) | `recordOutflow` E → ring eNew at `_valueUsd` = amount × pHi ≥ amount × P0 (Lemma A(b)) | eNew |
| `send`/`withdraw` to saved payee | value reaches the owner's payee | ring ePayee; `withdraw` E with NEW reverts `OutsideNeedsPayee` | 0 if payee honest, else ePayee |
| `swap` E (buy) | −(amountIn − out·P0) | `_anchor`: loss = amountIn − out·low24 ≥ amountIn − out·P0 when P0 ≥ low24 (Lemma A(a)); ring eLoss | eLoss |
| `swap` E (sell) | −(amountIn·P0 − out) | loss = amountIn·high24 − out ≥ amountIn·P0 − out | eLoss |
| `removeLiquidity` E | ≥ 0 (Lemma B) | notional to eSwap | 0 |
| `addLiquidity`, `zapIn`, `borrow`, `setCollateral` | — | `STRONG_ONLY` → `PhoneKeyRequired`; KeelCredit re-checks `by != EQ` | 0 |
| `repay`, `setAutoRepay` | 0 (Lemma C) | — | 0 |
| `cancel` (quota) | returns escrow | `useECancel` | 0 |
| `liquidate` mode A | see C2 | requires liquidatorMode (`NotLiquidator`) | 0 by hypothesis |
| `postMemo`, `freeze`, `endSession`, lowering | none | — | 0 |

The ring construction (25 hourly / 31 daily buckets) guarantees that no sliding window exceeds its limit (`Buckets`; `buckets.no_sliding_window_exceeds_limit`). Charges are never refunded (KeelPolicy header: "Nothing is ever uncharged"), so splitting across calls or blocks cannot exceed the sum. ∎

T2' (any manipulation length). Drop Lemma A(a). A buy loses at most `amountIn` (charged to eSwap as notional); a sell loses at most `amountIn × P0 ≤ amountIn × pHi ≤ notional` (Lemma A(b); `_anchor` sets `notionalUsd = max(out, amountIn × pHi)`). So `L_P0 ≤ eNew + eSwap` = 600 per 24 h, 3,000 per 30 days. **PROVED.** This matches the published 600 and removes the dependence on the model's search.

Under L_cf the same channels give `eNew + eSwap` per day for buys (the bought asset can go to zero) and are unbounded for sells (lost upside). That is the honest statement if one does not assume restoration.

### C2. Liquidator mode: T2 and T3 are false

Code facts (read, not run):
- `KeelAccountsExt.liquidate` mode A: `_walletKey(msg.sender)` (session), `POLICY.flagsOf(msg.sender).liquidatorMode` else `NotLiquidator`; then `CREDIT.liquidate(msg.sender, account, …)`; then `_health(msg.sender, E)` **only if the liquidator has debt**. No `POLICY.record*` call anywhere on this path.
- `KeelCredit.liquidate` mode A: `LEDGER.repay(debt, liquidator, account, r)` burns the liquidator's supply; `LEDGER.moveShares(collateral, account, liquidator, q)` with `q = r(1+d)/pO` (`_size`: "collateral worth r (1 + d) at pO"; `_amt` divides by pO).
- `KeelAccountsExt.setLiquidatorMode(true)` is EQ and applies at once (`POLICY.setLiquidatorMode`); there is no held item, unlike every limit raise (48 h).
- The thief searches do not exercise this: `thief_m3.test.js` line 152 liquidates `w.decoy ?? T.address`, and `w.decoy` is never set, so the target is the thief's own account without debt; the both-keys list turns liquidator mode on (`qLiqMode`) but has no move that manufactures an unhealthy counterparty at a stale-high pO.

Trace (both keys; also works for a wallet-key thief if the owner had opted in). Parameters: fETH CF 50%, LT 60%, fair price P0, the victim V holds fUSD.
1. Days before: attacker sybil Y opens, raises its own borrow limit (48 h).
2. t0: thief calls `setLiquidatorMode(true)` on V with the strong key (instant) and `startSession`.
3. Whale A_C pumps fETH to m·P0 and holds until pO ≈ m·P0 (about `1800 · ln m / ln 1.1` s plus 30 min; ≈ 7.8 h for m = 4).
4. Y deposits Q fETH, enables it, borrows D fUSD at H_CF ≈ 1 against collateral valued at `min(spot, pO)` ≈ m·P0 (`_collV` kind 0; calm check passes because spot ≈ pO). D is capped by the collateral ceiling (`_ceilUpdate`: from `kMin7d` and `low7d`, which the pump does not raise; about 4,500 at the example depths), so Q ≈ 2D/(m·P0). Y sends D out over time (its own limits; it can wait).
5. The whale lets the price slide so that pO falls to λ·m·P0 with λ ≈ 0.8: Y's H_LT ≈ 1.2λ < 1. Anyone calls `noteUnhealthy(Y)`; 30 minutes later the thief, with V's wallet key, calls `liquidate(Y, fUSD, fETH, max, REPAY_AND_TAKE)`. V pays r fUSD and receives fETH worth `r(1+d)/(λ m)` at P0.
6. Repeat as pO slides (each slice re-notes); the whale keeps pO well above P0 throughout.

Loss to V at P0 per unit repaid: `1 − (1+d)/(λ m)`. With m = 4, λ from 0.8 down to 0.4 and d ≈ 2–4%, the average is about 0.55, so V loses about 0.55·D ≈ 2,500 of a 4,500 loan, **beyond** the 110 / 1,110 bounds, with V's borrow limit at 0 and V borrowing nothing. Y's owner nets `D − Q·P0 = D(1 − 2/m) = 0.5 D` minus the whale's cost; savers are made whole by V's repayment. Under the test's adversary (whale trades only through Keel, so it pays fees, not arbitrage) the whale's cost is about `2f · y(√m − 1)` ≈ 0.6% of 90,000 ≈ 540, so the play is profitable at the example depths. Keepers in mode B race for the same slices; the attacker controls the timing of the note and can be first at `noted + 30 min`.

The exact figures depend on `RiskLib.liqRepay` (repay to health 1.10, 25% seize cap per call, exit-value health) and on keeper competition. **This trace was not executed.** Section 13 names the test that would settle the figure. The qualitative result does not depend on the figures: mode A moves value at pO, pO can differ from fair value by the speed-limit lag times the manipulation, and nothing meters it.

T3 restricted (liquidator mode removed or held 48 h). For A_EQ + A_C + A_3 over [t0, t0 + 24 h), with V's borrow limit never raised and no other key-independent channel (C1, C7 excluded): the EQ channels are `send`/`withdraw`/`createLink` to strangers (ring qStranger at pHi), EQ `swap`/`addLiquidity`/`zapIn` (anchor loss against `min(low24, floor)`/`max(high24, peak)`, which contains P0 by Lemma A(b), charged to the same qStranger ring; IL of an add is `max over the two anchors of aq + b − 2√(abq)`, the maximum over the interval of a convex function, which therefore bounds the loss at P0), EQ `removeLiquidity` (Lemma B), `borrow` (refused: any debt ≥ `MIN_DEBT_FUSD` > 0 = limit, `_borrowLimit` → `LimitExceeded(5)`), `setCollateral` (no debt, so no liquidation: `KeelCredit._size` requires `debtAmt > 0`), held items (24 h, recoverable inside the window), `savePayee` (24 h), raises (48 h), `setSafeAccount` (72 h / 14 d, and the sheet refuses while pending). The session adds T2's channels. Hence `L_P0 ≤ 1,000 + 110` (Lemma A(a) holds) and `≤ 1,000 + 100 + 500` (any manipulation). **PROVED** for that restricted system.

### C1. Unsolicited position push. T1' is false; every account bound is incomplete

Code facts (read; the mechanics are executed by `accounts.sheet_move_refreshes_attribution`, `test/app/accounts/a3.test.js` lines 380–419, which moves a 1,500 fUSD debt into a separately keyed address that never agreed to anything):
- `KeelAccounts.open(sheetTip, safeAccount, a)`: the only checks on `safeAccount` are `_checkDest` (not zero, not self, not a Keel contract) and `QorePQC.registeredKey(safeAccount)` (has an ML-DSA key). Every Keel account passes. `KeelPolicy.setSafe` applies it at once on the first touch.
- `KeelAccounts.sheetMove(account, preimage)`: anyone may submit; `LEDGER.movePosition(account, safe)` adds the supply **and debt** to `safe`, ORs `_collateral[from]` into `_collateral[to]`, ORs debt bits; `POOLS.moveLP`; `refreshAttribution(safe)`. Nothing checks `safe`'s state, consent or limits (Amendment 10's table lists this path as "not checked, so recovery is never blocked").

Trace.
1. Attacker X opens with `safeAccount = V` (any open Keel account) and its own sheet tip.
2. X raises its own borrow limit (48 h), deposits Q fETH, enables it, and borrows.
3. Variant (a), net loss at P0: X borrows at a pumped price as in C2 step 4 (D ≈ 0.5·Q·m·P0 capped by the ceiling). X moves D out of Keel. X calls `sheetMove(X, x_1)`. V now holds Q fETH and D of debt: `ΔV_P0 = Q·P0 − D = −D(1 − 2/m)`, e.g. −1,500 for D = 4,500, m = 3.
4. Variant (b), no pump: X pushes a healthy position just before a whale-held crash. V's own fETH is now enabled as collateral (OR of mask bit 1) and backs X's debt; V is liquidated at the crashed price in pool sales, losing on its own fETH exactly as the F4 borrower table shows (up to the whole collateral).
5. In either variant V's sends, withdrawals and swaps now run the health rule (`_health` applies because `debtMask(V) ≠ 0`): EQ needs H_CF ≥ 1.00, E needs ≥ 2.00. V cannot exit without repaying a debt it never took.

Capacity: per push, D is bounded only by X's own borrow limit (≤ 1,000,000) and the global ceilings (Σ over volatile X of the remaining collateral ceiling, ratcheting ×1.25 per 7 days). Multiple attacker accounts can push into the same V. Victim keys: none.

### T4. Borrow limit L. Not a bound

The published table (MODEL_FINDINGS F10) is itself the counterexample to any reading "≤ 1,110 + L": at L = 5,000, ×0.3, 8,113.83 > 6,110. The best statement provable from the code is `L_P0 ≤ 1,110 + Σ_i V_P0(collateral-enabled holdings)`: liquidation can take only enabled collateral, and the both-keys thief can enable all of it. The structural reason no tighter bound exists: once an account has debt, the third-party transition "liquidation at pO with discount d" can take collateral at a price within the band reachable by A_C, and over 24 h the speed limit allows pO to move by `1.1^48 ≈ 97`. No allowance on the borrow itself can bound a loss that is a function of a later price path. Section 9 gives the fix (isolation).

### T5. Savers' maximum loss. EMPIRICAL

`statedMaxLoss` (`KeelCredit.statedMaxLoss`) sums `max(ceiling, used) − reserve`. It bounds bad debt only if every under-collateralised position is liquidated before its collateral is worth less than its debt. That needs: keepers present (A_L liveness), a pool deep enough that `saleMinOut` (0.97 of the quote at the reference) is met, no brake (≤ 12 h per 48 h), and tokens that behave (the listing policy is not enforced in code, AdminQuorum header item 5). None of these is a property of the code. The F3 deepen-and-drain table is a search result. C1 moves some of this loss off savers onto individual victims.

### T6. Honest borrower. Not bounded

Correctly published as a table (MODEL_FINDINGS section 3). Nothing to add except that C1 can make anyone a borrower.

### T7. Admin quorum

(a) Direct effects. `AdminQuorum._checkCalls` permits only `KeelParams.setMarketParams`, `setPoolParams`, `setDefaultLimits`, `listAsset`, `setPause(…, 0, …)`, `replaceMember`, `PriceBrake.setReporters`. None of these writes any balance, share, debt, LP unit, limit or held item. **PROVED** for accounts without debt and without lent exposure.
(b) "Cannot block exits": **FALSE (C6)**. `setMarketParams` allows a collateral-factor decrease of 5 points per call with no cooldown (`p.cfBps > old.cfBps` is the only CF condition in the cooldown test), and a proposal may hold several calls, so CF can reach 0 in one 7-day proposal. `KeelAccountsBase._health` then reverts every send, withdrawal and swap of an account with debt (H_CF = 0 < 1.00). Repay and deposits still work, so a borrower can exit only with outside money. No loss at P0; a liveness failure that contradicts the AdminQuorum header ("cannot … block an exit").
(c) Indirect loss by listing: a worthless token can leave bad debt up to its ceiling. EMPIRICAL (as T5). Duplicate symbols: C5.

### T8. Brake reporters. PROVED (delay only)

`PriceBrake` makes one state-changing call, `KeelParams.setBrake`, bounded to `now + 12 h` per call with a 12 h / 48 h budget (`BrakeBudget`, 49 buckets). `isBraked` is read only in `KeelCredit._size` (liquidation) and `KeelPools._pausedOrBraked` (everyday swaps). Indirect channel: a delayed liquidation can turn into bad debt, which reaches every saver through C7.

### C3 / T9. Tripwire exits. FALSE

- `Tripwire.fire` latches `KeelParams.tripwireFired` forever. Then `_authorize` (without `NO_TRIPWIRE`) and `execute` revert `TripwireFired`; `send`, `withdraw`, `swap`, every held outflow are dead. The exits named in the Tripwire header are repay, deposits, liquidation, cancels, the sheet and `sheetExit`. `sheetExit` needs `POLICY.consumeSheet`, which reverts `NoSafeAccount` for an account opened without a safe account (`open` makes it optional). **Such an account has no exit, ever.**
- `sheetExit(account, preimage, assets)` takes a caller-chosen asset list. The honest owner's transaction reveals `preimage` in the mempool (A11). A front-runner submits the same preimage with `assets = []`: `consumeSheet` advances the tip and decrements `usesLeft`, `clearOnMove` cancels pending outflows, `_sheetFreeze` freezes, nothing is paid. Repeating this for each of the 8 uses exhausts the sheet. Before the tripwire this is harmless (`sheetExit` reverts `Unauthorized`, and a copied `sheetMove` has the honest effect).
- An account with debt cannot `sheetExit` (`Unhealthy`), and cannot swap to obtain the debt asset after the tripwire.

### T10. Injectivity of the signed text. FALSE without unique symbols (C5); proof in section 8

### T11. Conservation. PROVED by inspection; section 5

### T12. Replay. PROVED inside Keel; assumption across protocols; section 11

---

## 4. The transition census: every storage write that can lower a victim's claim

Method: list each storage location whose change lowers `V_P(v)` for some P, then every code site that writes it, then who can reach that site and what check applies. This is the enumeration by storage write that the action-based searches did not do.

### 4.1 Supply shares `S_{i,v}` decrease (`KeelLedger._burn` and direct writes)

| Site | Reached from | Who triggers it for v | Check | Status |
|---|---|---|---|---|
| `transferValue(from = v)` | `KeelAccounts._deliver` (send) | v (E/EQ) | limits at pHi | covered |
| `transferValue(from = v)` | `KeelCredit._poolSale` keeper fee | anyone, v liquidatable | needs v's debt | covered by "no debt" |
| `moveShares(from = v)` | `_toDesk`, `_hold`, pool `_settle`/`_take` (swap, add) | v | limits / anchors | covered |
| `moveShares(from = v)` | `KeelCredit.liquidate` mode A seize | anyone, v liquidatable | debt | covered by "no debt" |
| `toReserve(holder = v)` | protocol fee in `_settle` | v | inside anchor loss (fee-inclusive, F9) | covered |
| `_withdraw(from = v)` | `withdraw`, held WITHDRAW, `sheetExit` | v / anyone with preimage | limits / sheet | covered (sheet: C3) |
| `_repay(payer = v)` | `repay`, auto-repay | v | Lemma C | neutral |
| `_repay(payer = v)` | **mode-A liquidation with v as liquidator** | **v's wallet key** | **none** | **C2** |
| `movePosition(from = v)` | `sheetMove` | anyone with v's preimage | sheet secret | covered (to v's safe) |

### 4.2 Debt `D_{i,v}` increase

| Site | Reached from | Check | Status |
|---|---|---|---|
| `KeelLedger.borrow` | `KeelCredit.borrow` ← `KeelAccountsExt.borrow` (EQ) | borrow limit at pHi | covered (L = 0) |
| `KeelLedger.movePosition(to = v)` | **`sheetMove` of any account naming v as its safe account** | **none** | **C1** |
| interest (`_accrue`, B grows) | anyone | only on existing debt | covered by "no debt" |

### 4.3 Collateral mask `cm_v` gains a bit (exposure without value change)

`KeelLedger.setCollateralBit` (via `KeelCredit.setCollateral`, EQ; covered), and **`movePosition`** (`_collateral[to] |= _collateral[from]`): **C1**.

### 4.4 LP units `lp_{p,v}` decrease, or the value per unit falls

`_burnUnits` (v's removal; Lemma B), `transferLP` (liquidation; needs debt), `moveLP` (sheet; to v's safe), `liquidationUnwind` (needs debt). Value per unit: Lemma D, non-decreasing except `onLoss` → **C7**.

### 4.5 Loss factor `LF_i` decreases

`KeelLedger.socialise` only, via `KeelCredit.socialise` (ANY, once the bad account has no collateral). Lowers every holder's claim in asset i, including pool holders, escrow and ClaimDesk. **C7: not covered by any account bound.**

### 4.6 Writes that lower what v can do (liveness, not value at P0)

`frozenUntil` (E freeze; `_sheetFreeze`; covered: owner unfreezes with EQ), cancel quota (3 per 30 days), `pHi`/`peak` growth (**C4**), CF cut by admin (**C6**), `tripwireFired` (**C3**), `_pausedUntil` and `_brakedUntil` (delay only), pool cash shortage (`InsufficientCash` at high utilisation: savers wait for repayments).

### 4.7 Writes that change prices used for v's limits

`OracleLib.poke` (anyone, through any swap or `poke`). Raises only tighten v's limits, but permanently (**C4**).

### 4.8 Census result

Uncovered writes: `movePosition(to = v)` debt and mask (C1); `_repay(payer = v)` under mode A (C2); `LF` decrease (C7). Everything else is covered for an account without debt, or is liveness.

---

## 5. Conservation laws and channel capacities

### 5.1 Per-asset conservation (ledger)

For each asset i, with h over every holder (accounts, pool holders, KeelPolicy, ClaimDesk, DEAD):

- I2: `token_i.balanceOf(KeelLedger) ≥ cash_i`.
- I1: `cash_i + ⌊D_i·B_i/Ray⌋ + 2 ≥ ⌈S_i·I_i·LF_i/Ray²⌉ + reserve_i` (KeelLedger header lines 34–38).

Source and sink terms, each with its rounding (from `KeelLedger`):

| Term | cash | S | D·B | reserve | LF | Rounding |
|---|---|---|---|---|---|---|
| `flush` (deposit) | +δ | +⌊δ/v⌋ | | | | shares down |
| `sweepToReserve` | +surplus | | | +surplus | | exact |
| `borrow` | | +⌊b/v⌋ | +⌈b⌉ | | | debt up, supply down |
| accrual | | | +interest | +⌊ρ·interest⌋ | | index up for debt, down for supply |
| `_repay` | | −⌈r/v⌉ | −r | | | payer pays up |
| `_withdraw` | −a | −⌈a/v⌉ | | | | burn up |
| `toReserve` | | −⌈a/v⌉ | | +a | | burn up |
| `transferValue` | | −⌈a/v⌉ + ⌊a/v⌋ | | | | dust leaves S |
| `moveShares`, `movePosition` | | 0 | 0 | | | exact |
| `socialise` | | | −⌈debt⌉ | −min(debt, reserve) | ↓ to `⌊LF(C − s)/(C+1)⌋` | strictly below |

Argument: each row preserves I1 and I2 given the rounding shown (debits rounded up, credits down; socialise's new LF makes new claims strictly below `C − s`). Status: **PROVED by inspection** of the sites listed; the fuzz runs (`node model/scenarios/run_fuzz.js`, MODEL_FINDINGS section 6, invariants I1–I5, I7, I9, I15–I17, 0 violations) are the supporting evidence. I did not re-derive the "+2" margin line by line; that is the one point where I rely on the fuzz.

Caveats (not code properties): fee-on-transfer, rebasing and hook tokens are excluded only by an unenforced listing policy. A negative rebase breaks I2.

Pools: `x_p ≤ v(σX_p)`, `y_p ≤ v(σU_p)` (I5), `x·y` non-decreasing on swaps. Escrow: `escrowTotal_i ≤ S_{i,KeelPolicy}` (I17, `setEscrow` checks).

The law that matters for victims follows: **a holder's claim changes only by (a) its own share balance, written at the sites of 4.1, or (b) LF**, because I is non-decreasing (accrual only adds) and every other term is market-wide. That is why the census of section 4 is exhaustive for the ledger.

### 5.2 Channel capacities (maximum value per day across the boundary victim → not victim, at L_P0)

Defaults; account without debt; owner's payees honest.

| Adversary | Direct channels | Indirect channels | Capacity per 24 h | Over 30 days |
|---|---|---|---|---|
| A_E^out | none | C1, C7 | C1: up to the global remaining ceilings per push; C7: v's share × bad debt | unbounded by Keel's account rules |
| A_E^in, liquidator off | eNew; eLoss (< 24 h) or eSwap (any) | C1, C7 | 110 / 600 + indirect | 550 / 3,000 + indirect |
| A_E^in, liquidator on | as above | **C2**: up to the liquidatable debt the attacker can manufacture × (1 − (1+d)·P0/pO) | thousands at example depths | same, repeatable weekly as ceilings ratchet |
| A_Q alone | none (strong-key value paths also check msg.sender) | freezeFor, cancelFor only protect | 0 | 0 |
| A_EQ, first 24 h | qStranger 1,000 + A_E^in | **C2** (instant liquidator mode), C1, C7 | 1,110 / 1,600 + C2 + indirect | no fixed bound after 24 h (holds leave if unanswered) |
| A_EQ, limit L | + borrowing | liquidation | ≤ all enabled collateral | — |
| A_C + A_3 (no key) | none | C1, C4 (liveness), C7 | as C1 | — |
| A_admin | none | C5 (signature reuse), C6 (liveness), listing bad debt via C7 | ≤ listed asset's ceiling via C7 | ceilings grow ×1.25 per week |
| A_brake | none | delay → C7 | delay ≤ 12 h per 48 h | — |

Interest, fees and LP dilution: interest only accrues to debt (no debt, no channel). Fees are inside the anchor loss (fee-inclusive, F9). LP dilution: mint and burn are pro rata with rounding against the actor (Lemma D), so dilution is not a channel.

---

## 6. Cost of attack in capital and time

Constant-product pool with fUSD-side depth y, X-side x, fee f = 0.30%, P0 = y/x.

- Capital to move the spot by a factor m > 1 (buy X): `C_buy(m) = y(√m − 1)/(1 − f)`. For 1/m (sell X): X worth `y(√m − 1)/(1 − f)` at P0.
- If the manipulator restores it himself: loss ≈ fees, `≤ 2f · y(√m − 1)/(1 − f)`.
- If others arbitrage it back once: loss `y(m^{1/4} − m^{−1/4})²` per restoration (the manipulator re-buys at each restoration to keep holding). Holding cost over T is this times the number of restorations. Keel pools have no external arbitrage except through Keel accounts; the tests' whale "trades only through Keel" with no arbitrageurs, so the tests' attacker pays only fees. That is the strongest attacker for victim-loss bounds, which is right, but it makes every *cost-based* claim (F1: "every attacker still loses") unreliable.
- Time for pO to follow: each poke moves ln pO by at most `ln(1.1)·dt/1800`, so reaching m needs `T_pO(m) ≥ 1800 · ln m / ln 1.1` s plus up to 1,800 s of TWAP lag: 4.1 h for m = 2, 7.8 h for m = 4, 12.6 h for m = 10, 36 h for m = 1,000 (`OracleLib` header, "Speed limit").
- Time to move the 24 h anchors: hold for 24 h after pO arrives. 7-day anchors: 7 days. Peak and floor: **one touch, permanent** (C4).
- Capital locked: `C_buy(m)` for `T_pO(m)` plus the hold.

Which bounds depend on cost:
- T2, T2', T3 (restricted) do **not**: they hold for any m and any hold time. Good.
- T5 (savers) depends on depth through `kMin7d` and on liquidations clearing, which needs depth at sale time.
- C4's damage is permanent while its cost is finite (∝ y). A thin pool makes it cheap; a new pool's first mint makes it free (`_firstMint` has no price check; total units need only exceed `MIN_LP_BURN`).
- `E_MAX_DEPTH_BPS` (2%) and `Q_MAX_DEPTH_BPS` (10%) are fractions of the reserve, so in a thin pool the absolute protection is small; the limits that bound loss are absolute (eLoss, qStranger), so the account bounds survive, but honest-user protection (fill rule) weakens.
- Liquidation proceeds: `saleMinOut` at 0.97 of the reference quote reverts in a pool too thin for the sale, so bad debt accumulates (C7) exactly when liquidity is thin. **The savers' bound silently assumes minimum liquidity at sale time.**

---

## 7. Entropy and exposure of every secret

Security levels: classical bits; quantum bits under Grover (half for preimage search) and Shor (secp256k1: 0 once the public key is known). ML-DSA-87 is NIST security category 5.

| Value | Source (code) | Min-entropy | Revealed, to whom, when | Classical | Quantum | Flag |
|---|---|---|---|---|---|---|
| ML-DSA-87 seed (Approver key) | `pqkey.randomSeed` = 32 bytes `getRandomValues` | 256 | never; public key at registration | cat. 5 | cat. 5; seed search 2^128 | ok |
| ML-DSA signing randomness | hedged or deterministic (both verify, W7) | 256 or 0 | never | n/a | n/a | ok: deterministic mode is still secure; hedged adds fault resistance |
| Wallet key (secp256k1) | `walletkey.js`, 32 random bytes, rejection-sampled | 256 | public key on chain at the first transaction (registration) | 128 | **0 (Shor)** | by design: treated as leaked |
| Wallet key at rest | AES-GCM-256 under a non-extractable WebCrypto key | 256 | any script on the origin can ask the browser to decrypt | n/a | 128 | origin compromise = key use |
| Approver passphrase, generated | `envelope.generatePassphrase`: 7 BIP-39 words (77 bits) or 6 EFF words (77.5) | 77 | never; envelope in IndexedDB and backup file | see below | see below | **below 128** |
| Approver passphrase, user-chosen | rule: ≥ 14 characters, ≥ 3 words (`checkPassphrase`) | unknown; realistically 25–45 | same | see below | see below | **weak** |
| Argon2id salt | 16 bytes | 128 | in the envelope | n/a | n/a | ok |
| AES-GCM key, IV | Argon2id output 32 bytes; IV 12 random bytes | 256 / 96 | IV in the envelope | 256 | 128 | ok (one encryption per salt) |
| Recovery sheet | 24 BIP-39 words = 256 bits; PBKDF2-SHA512 (2,048 iterations, empty passphrase); HKDF labels (`sheet.js`) | 256 | the paper | 256 | 128 | total-loss secret (seed phrase) |
| Sheet preimages x_k | `x_8 = HKDF(seed)`, `x_{k−1} = keccak256("KEEL/SHEET/v1" ‖ account ‖ x_k)` | 256 | x_k in the **mempool** when used | 256 | 128 (preimage) | revealed before inclusion: **C3** after the tripwire |
| Sheet use counter | `usesLeft = 8` on chain | public | public | n/a | n/a | burnable by C3 |
| Safe account keys | HKDF(seed, "KEEL/SAFE/SECP/v1" / "…/MLDSA/v1") | 256 | as for any account | 128 / cat. 5 | 0 / cat. 5 | ok |
| Pay-link secret | `Send.tsx`: 32 random bytes; `secretHash = keccak256(secret)` on chain | 256 | in the link URL (bearer), then in the mempool at `reveal` | 256 | 128 | **C8** race; the link is a bearer instrument |
| Pay-link commitment | `keccak256(abi.encode(id, secret, claimer))` | binds claimer | public | binding 2^128 collision classically, about 2^85 quantum (BHT) | ok |
| DepositBox address | CREATE2 salt = owner address (`DepositBoxFactory`) | 0 (public by design) | always | n/a | n/a | ok; Amendment 9 (closed account) |
| Nonces | signer-chosen bitmap | not secret | public | n/a | n/a | ok (replay control, not a secret) |
| Session, window ids | block numbers, chain records | public | public | n/a | n/a | ok |
| Approver request id | 16 random bytes (`approver/protocol.js`) | 128 | to the app origin | 128 | 64 if searched; it is not a key | ok |
| Pinned key hash | keccak256(pk) | n/a | public | second preimage 2^256 | 2^128 | ok |
| Admin tickets | hash-ticket tree height 16, keccak | 256 per ticket (not checked by me) | in the mempool when used | 256 | 128 | copying a ticket only replays the same approval |
| Tripwire NUMS key | hashed from a public label (`NumsKey.derive`) | no secret exists | public | n/a | n/a | C9 |
| KAT vectors | constructor arguments | public | public | n/a | n/a | ok |

Offline guessing of the Approver envelope (backup file stolen). Each guess costs one Argon2id evaluation with m = 64 MiB, t = 3, p = 1, which reads and writes about 3 × 64 MiB. A GPU with about 1 TB/s of memory bandwidth can therefore do at most roughly 5,000 guesses per second (an upper estimate from bandwidth, **not measured**; real throughput is likely lower). Then:
- 77 bits: `2^77 / 5,000 ≈ 3 × 10^19` s per GPU; with 10^6 GPUs about 10^6 years.
- 40 bits (a typical user-chosen three-word phrase): `2^40 / 5,000 ≈ 7` GPU-years; about one hour on 60,000 GPUs.
- Quantum: Grover gives a square-root count of oracle calls, `2^38.5` sequential Argon2id evaluations for 77 bits, each a quantum circuit needing on the order of 2^29 bits of coherent memory. Not a practical threat on any known path, but the **nominal** post-quantum level of the backup is far below 128 bits. The envelope is the weakest secret in the system, and a backup copied to cloud storage is harvestable now.

Values below 128-bit post-quantum strength: the wallet key (accepted by design), the Approver passphrase (both kinds), TLS certificates of the web origin (classical, section 11). Values revealed before they need to be: the sheet preimage (C3) and the link secret (C8). What a front-runner can do with a revealed sheet preimage, exactly: before the tripwire, only submit the same `sheetMove` (same destination, `accounts.sheet_frontrun_cannot_redirect`); after the tripwire, consume a sheet use through `sheetExit` with any asset list, including empty. With a revealed link secret: claim the link to itself only if the honest reveal misses its block.

---

## 8. What the signer authorises: injectivity of the signed text

Claim: for actions α ≠ β that the contract would execute differently, `render(α) ≠ render(β)`, and the text binds chain id, contract, account, nonce and deadline.

Binding (PROVED). `ClearText.begin` writes `KEEL v1 <TAG>`, `Chain <id> (<name>)` (reverts on any other chain), `App <EIP-55>`, `Account <EIP-55>`; `ClearText.finish` writes `Nonce <n>` and `Valid until block <b>`. `_strong` renders `RENDER.render(address(this), account, msg.data)` with `address(this)` = KeelAccounts also under the extension's delegatecall. Relayed calls (`freezeFor`, `cancelFor`) require the argument account to equal the rendered account (`_sameAccount`). The readers reject what Solidity's decoder rejects (dirty high bits, out-of-range enums and booleans, offsets outside the data: `_w`, `_addr`, `_u8`, `_u64`, `_dest`, `_bool`, `_auth`), so the text and the decoder read the same values. The signature bytes are never read (`_auth`), by design.

Field coverage per template (KeelRender): SEND prints amount (all digits, `putAmount`), token address, recipient, destination type, memo; WITHDRAW, CREATE PAY LINK, SAVE PAYEE, SET LIMITS, CANCEL, SET SAFE ACCOUNT, OPEN ACCOUNT, START SESSION, BORROW (token address printed), LIQUIDATOR MODE print every argument. `putAmount` prints every digit and trims only trailing zeros, so for a fixed number of decimals it is injective; `putSymbol` restricts symbols to 0x21–0x7E, so no symbol can forge a line. `CANCEL` is deliberately identical for `cancel` and `cancelFor` (same effect, same nonce).

Collision (C5, FALSE). SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY and ZAP INTO POOL print `Pool <SYM>/<fUSD SYM>` (`_poolLine`) and COLLATERAL prints `<SYM>` (`_collateralText`), with neither the pool or asset id nor the token address. `KeelLedger.listMarket` checks only `_tokenListed[token]` and the symbol's characters, not its uniqueness; `PriceBrake`'s header says so explicitly and prints the id for that reason. Concrete collision: assets 1 (fETH, 18 decimals) and 4 (a second token listed with symbol `fETH`, 6 decimals). `swap(p=0, buyX=false, amountIn=1.5e18, minOut=M)` and `swap(p=3, buyX=false, amountIn=1.5e6, minOut=M)` both render `Pool fETH/fUSD`, `Pay 1.50 fETH`, `Receive at least <M> fUSD`, same nonce and deadline: byte-identical texts, so one signature authorises both. Different decimals do not prevent it: the submitter scales `amountIn`. Who can exploit it: whoever submits the transaction for the owner's account (the wallet key, or a compromised app page in two-origin hosting, which builds the calldata and can change it after the Approver has signed). Precondition: a duplicate-symbol listing (admin).

Amounts below displayed precision: none, every digit is printed. Raw `pool units` integers are printed in full.

Not covered by the text, by design: the price at which a swap will execute (only the minimum), and the account's state (limits, health). The Approver shows these "not part of what you sign" (THREAT_MODEL 2.2).

---

## 9. Why per-action rules leaked, and a by-construction alternative

### 9.1 Diagnosis

1. **The meter is attached to call sites; value moves through state.** Each fix added a charge to an action (F5 pHi on sends, F6 refuse E adds, F8 IL on adds, F9 fee-inclusive loss, F10 borrow limit). But an action can create state that a third party later exercises at a price of its choosing: debt (liquidation), liquidator mode (repay-and-take), a safe-account pointer (push), a lent balance (socialisation), an LP position (IL). These are options written by the victim's key and exercised by someone else; the per-action charge saw only the premium, never the exercise. Section 4.8 found three such writes still open.
2. **One price instead of a band.** Several charges valued at a single price (24 h anchor, pO) when the adversary chooses the price within a band.
3. **The searches enumerated actions, not storage writes.** Every finding F5–F10 and C1–C2 is a storage write reachable by a path the search's move list did not contain.
4. **Bounds were stated before the loss definition.** L_P0 with a restored price and an honest-payee credit is a narrow definition; L_cf is what a user would call loss.

### 9.2 The by-construction meter (exact specification)

Definitions. For account v at the start and end of one KeelAccounts entry point, `W_P(v)` as in section 2 with LP at arbitrage value. Band `B_i(t) = [pLo_i(t), pHi_i(t)]` from `oracleExt`. For each asset i, write the change across the call as `ΔW_i(P) = α_i P + β_i √P + γ_i` (α from token and debt changes, β from LP changes, γ from fUSD), and

  `Δ(call) = Σ_i max_{P ∈ B_i} ( −ΔW_i(P) )`.

Each term is a one-variable maximum of `−(αP + β√P)` over an interval: at an endpoint, or at the interior stationary point `√P* = −β/(2α)` when it lies inside (closed form). Cost: two `oracleExt` reads per touched asset plus arithmetic.

Rule M1 (value). At the end of every call authenticated by key class κ ∈ {E, EQ}, charge `max(0, Δ(call))` to κ's single daily ring (E: one budget replacing eNew/eLoss; EQ: qStranger). If it does not fit, the call's outflowing inputs are escrowed as a 24 h held item, cancellable (hold, never refuse). Gains are never netted against later drops.

Rule M2 (exposure). The main account may hold no state that lets a third party lower W at a fixed price: no debt, no liquidator mode, no foreign position push, and (ideally) no lent balance. Debt, liquidation rights and lending live in isolated sub-accounts (9.3); moving value into one is an outflow under M1.

Theorem (what M1 + M2 give). For κ, any adversary composition with κ's key, any P0 with P0 ∈ B_i(t) at every call in [t0, t] (true for all-time floor/peak by Lemma A(b)), `L_P0(κ, W) ≤ allowance_κ(W)` for every window W. Proof: by M2 and Lemma D, third-party transitions do not lower `W_{P0}(v)` (prices moving change W only through P, which is fixed at P0; LP value per unit at P0 is non-decreasing; no debt means no liquidation; no push; no LF change if balances are not lent). Each own call lowers `W_{P0}` by at most `Δ(call)` because P0 ∈ B. The ring sums the charges without refunds. ∎

(a) Checkable on chain: yes. Gas about 2 × (touched pools) × one `oracleExt` read (OracleLib aggregates are cached per hour and day, so a read is a few storage loads; estimate 15k–30k each, **not measured**) plus arithmetic: roughly 50k–150k gas per action, against 218k–268k already spent on `pqcVerify` (W7). Code size: KeelAccounts has about 1.1 KB of headroom (23,455 of 24,576 bytes in the main checkout's artifacts), so the meter must be a separate module (estimate 5–8 KB) or live in KeelAccountsExt (about 13 KB free).
(b) Not bypassable by splitting: charges are per call and never refunded; across blocks the ring holds; across accounts each victim is metered on its own W.
(c) Not a denial of service: only if anything over the allowance is **held**, not refused, and the band is not absurd. With the all-time band the theorem holds for manipulations of any length, but after a large genuine move every honest action of size above `allowance / (relative band width)` waits 24 h, and C4 makes the band absurd by griefing. With a 7-day band the theorem holds only for manipulations shorter than 7 days (MODEL_FINDINGS F9: the 7-day anchor alternative was beaten at 7,442 by a longer manipulation). **There is no band that is both griefing-proof and valid for manipulations of unbounded length.** The best achievable statement is therefore: "for any manipulation shorter than W_band, loss ≤ allowance; beyond that, loss ≤ allowance plus whatever the owner leaves uncancelled in the hold queue", with W_band = 7 days and the hold as the backstop, plus a cap on how far the band may sit from pO (for example `pHi ≤ 4·pO`), which bounds C4's damage.

### 9.3 Isolation, which makes lending provable

Credit sub-account: a separate ledger holder per (account, credit position), created on demand. Collateral enters it only by a transfer from the main account, metered under M1 at pHi like a send. Debt, collateral bits, liquidation and mode A exist only inside sub-accounts; the main account's bounds then hold with lending deployed, with no borrow-limit parameter at all, because the maximum loss of the main account to anything that happens inside a sub-account is what was transferred into it. The borrower's own market risk (F4) stays inside the sub-account, as in Morpho Blue or Euler v2.

### 9.4 How others state their invariants

- **Morpho Blue.** One immutable market per (loan token, collateral token, oracle, IRM, LLTV), chosen at creation; no governance over a market. Invariant per position: `borrowed ≤ collateral · price · LLTV`, else liquidatable; bad debt is realised inside that market only. Keel's lesson: isolation and immutable parameters make the bound a per-market statement.
- **Liquity v1.** Immutable, no admin. One invariant (each trove ≥ 110% at the oracle price; recovery mode system-wide). Trust in one external oracle (with a fallback). No user-level spending limits; safety is entirely collateralisation.
- **Uniswap v2/v3 oracles.** They state a cost of manipulation, not a bound: moving a TWAP over window N costs holding the price for N blocks against arbitrage; v3 makes it a geometric mean. Keel's pO is similar but speed-limited, and its pools have no external arbitrage, so the cost argument is weaker.
- **MakerDAO.** The OSM delays the price by one hour so that governance and keepers can react; liquidations are Dutch auctions; heavy governance. The delay gives time, not a bound.
- **Aave isolation mode.** An isolated asset can back only stablecoin debt, up to a global debt ceiling: a system-level cap on loss from a risky asset, comparable to Keel's ceilings and `statedMaxLoss`.
- **Euler v2 (EVC).** Account and vault status checks are deferred to the end of a batch and must pass then: exactly the end-of-call invariant pattern of 9.2. Vaults are isolated, each with its own optional governor. This is the closest model for Keel's rebuild.

---

## 10. Trust, permissionlessness and the walkaway test

| Role | If malicious | If gone forever | Minimal-trust alternative | Recommendation |
|---|---|---|---|---|
| AdminQuorum (3 of 5, ML-DSA + tickets) | default limits for new accounts in [0, max]; rates and fees in bounds; CF to 0 at once (C6); LT cuts after 7 days (passive borrowers liquidated); ceilings up 25% a week (savers' exposure); list up to 4 tokens, worthless ones leave bad debt, duplicate symbols break texts (C5); pause everyday swaps and new borrows; replace reporters | parameters freeze at the last values: walkaway-safe; no new assets | immutable parameters per market at listing; listing either fixed or permissionless into isolated markets (Morpho) | **Delete** |
| PriceBrake reporters (2 of 3) | delay everyday swaps and liquidations ≤ 12 h per 48 h; delayed liquidation can become bad debt (C7) | brake never engages: fine | a fixed protocol delay (the 30-minute flag already exists) | **Delete** |
| Tripwire | anyone with a forgery latches exits-only forever; accounts without a sheet are locked (C3) | nothing | mandatory sheet + non-griefable exit; or no tripwire | **Delete or fix** (C3 fix is required either way if kept) |
| Keepers: `poke`, `pokeCeiling`, `noteUnhealthy`, mode-B liquidation, `flush`, `expire`, `refreshAttribution` | all permissionless; cannot take value | liquidations stop → bad debt; pO moves only when someone trades or pokes (views compute as if poked); deposits wait (owners can flush themselves) | already permissionless; mode-B fee (1%) is the incentive | **Keep** |
| Mode-A liquidators (liquidator mode) | C2 | none | permissionless mode B only | **Delete mode A** |
| Deployer | `wire` once (done); launch listings; **`KeelPools.listPool` while fewer than 3 pools exist, at any time** (C10); `initMembers`/`initReporters` before wiring; chooses KAT and first-mint prices | nothing after wiring | condition pool listing on `!live` like the ledger, or list all launch pools in the constructor | **Remove residual path** |
| Pool first minter (anyone) | sets the initial price, hence peak/floor forever (C4) | n/a | ignore oracle extremes before warm-up; or seed at listing | **Fix** |
| Fee and fUSD faucet (testnet) | delay only | nothing | none needed | test-only |
| Hosted web origin | single origin: both keys; two origins: phishing, calldata substitution after signing under C5 | users cannot reach the app; contracts still work (anyone can build calls) | content-addressed, reproducible Approver build distributed separately (extension or native), hash pinned by the user | **Move the Approver off the hosted origin** |
| Approver in the same browser | malware with the passphrase gets both keys | n/a | second device | Designed, not built; do it |
| RPC endpoint | censorship; cannot change what the Approver signs (it re-renders) | use another | multiple endpoints | keep |
| QoreChain validators and precompiles | everything | everything | none inside Keel | **Assumption** (A8) |

Walkaway test (developers and all privileged parties disappear forever): sends, withdrawals, holds, sheet, repay, liquidation and deposits keep working (every keeper path is permissionless; no upgrade, `deploy.local_full_system_wired_once`). It fails only if the tripwire has fired (C3). With AdminQuorum and PriceBrake deleted the system is strictly more walkaway-safe and loses nothing a user needs.

---

## 11. Post-quantum correctness

### 11.1 What rests on which primitive

| Property | Primitive | Code |
|---|---|---|
| Every strong-key action (EQ, QR), the session start, raises, payees, safe account | ML-DSA-87 (pure, empty context) via `pqcVerify`; key from `pqcKeyStatus`, pinned by keccak256 | `PQGate`, `QorePQC`, `_strong` |
| That a value-moving strong-key action comes from the account | **secp256k1** (msg.sender of the EVM transaction) | `_authorize` uses `msg.sender`; THREAT_MODEL 2.4 |
| Every wallet-key action | secp256k1 + session | `_authorize`, `_walletKey` |
| Window opening, key registration, rotation, Cosmos transactions | ML-DSA-87 + secp256k1 hybrid, chain-side | A1, A2 |
| Recovery sheet | keccak256 hash chain; the safe account's own keys | `KeelPolicy.consumeSheet`, `sheet.js` |
| Admin approvals | ML-DSA-87 AND keccak hash tickets | `AdminQuorum` |
| Brake reports | ML-DSA-87 (2 of 3) | `PriceBrake.postReport` |
| Tripwire | ML-DSA-87 verification of a NUMS key | `Tripwire.fire` |
| Approver key at rest | Argon2id + AES-256-GCM, passphrase | `envelope.js` |
| Delivery of the app and the Approver code | TLS (classical certificates) | hosting |

### 11.2 What a quantum adversary A_qc (Shor, not ML-DSA) can do

- **Harvest-now on chain.** Every account's secp256k1 public key is on chain after its first transaction. A_qc derives every wallet key: every account becomes A_E (bounded by T2/T2' while logged out it is 0 by A1). With C2 unfixed, opted-in accounts are exposed further.
- **Registration race (A9).** Between broadcast and inclusion of a fresh account's registration (its only classical-only transaction), A_qc could derive the key from the transaction and register its own ML-DSA key with a higher fee. Not measured; needs a fast CRQC. Mitigation: register from a key whose public key has never been broadcast (already true) and include registration in the funding transaction if the chain allows.
- **ML-DSA public keys** on chain are not harvestable (post-quantum).
- **TLS.** Classical certificate signatures let A_qc impersonate the web origin and serve a modified Approver: total loss for users who load it. Hybrid key exchange (X25519+ML-KEM in browsers) protects confidentiality of recorded traffic, not authenticity. This is the largest PQ gap and it is outside the contracts: distribute the Approver as a content-addressed, hash-pinned artefact.
- **Grover** halves hash and symmetric levels: keccak preimages 128, AES-256 128: fine. The passphrase envelope: section 7.
- **The sheet** survives A_qc and A_ml (hash chain), but its safe account uses ML-DSA and secp256k1 like any account.

### 11.3 If ML-DSA itself breaks (A_ml)

Forging alone gives only the relayed `freezeFor`/`cancelFor` (value paths also need msg.sender); combined with A_qc it is total. The tripwire detects only forgeries **demonstrated** against the NUMS key. Because the NUMS key `(ρ, t1)` is hashed from a label, with overwhelming probability no short `(s1, s2)` exists with `t1 = HighBits(A s1 + s2)` (the space of t1 values, 2^(10·8·256), dwarfs the 5^(15·256) short secrets), so an attacker who breaks ML-DSA by **key recovery** (solving MLWE for real keys) cannot fire it. It detects SIS-style universal forgery and verifier faults only (C9).

### 11.4 The signed-message format, precisely

- Domain separation inside Keel: user texts `KEEL v1 <TAG>`; admin `KEEL v1 ADMIN PROPOSE|APPROVE|CANCEL|PAUSE` (`AdminQuorum._proposalText`, `_pauseText`); brake `KEEL PRICE v1`; tripwire `KEEL v1 TRIPWIRE` (NUMS key only). Each verifying contract prints its own address in `App`, so a text valid for one contract fails in every other. Tags are distinct per selector except CANCEL (intended). **PROVED.**
- Replay: per-account nonce bitmap set before verification (`_useNonce` before `verifyKey` in `_strong`); deadline in `[block.number, block.number + 2,520]` (`MAX_DEADLINE_AHEAD`; admin 60,500); chain line fixed at deployment (`KeelRender.CHAIN_ID`; `ClearText.begin` reverts on other chains); deployment address in `App` (each milestone is a fresh deployment, D52). **PROVED.**
- Malleability: replay control keys on the nonce, never on signature bytes, so a second valid signature on the same text (hedged signing produces many) gains nothing.
- Cross-protocol: ML-DSA is called with an **empty FIPS 204 context** and the key is the account's chain key, which also signs its Cosmos transactions and window openings. Separation therefore rests on message format: Keel texts begin with 0x4B ('K'); a protobuf SignDoc begins with 0x0A (field 1, length-delimited). If QoreChain's hybrid scheme signs the raw SignDoc bytes or a hash of them, no Keel text can be a valid chain message and vice versa. **NOT MEASURED**: QoreChain's exact ML-DSA signing preimage for hybrid transactions is not documented in this repository. Other dApps that verify `pqcVerify(registeredKey(user), sig, msg)` with a parser that would accept a string beginning `KEEL v1 ` are outside Keel's control. Recommendation: when the precompile accepts a context string, use `ctx = "KEEL/v1/" ‖ chainId ‖ "/" ‖ app`.
- Key rotation: rotating the chain key makes every strong-key path revert `KeyChanged` (C11) until key adoption is built.

---

## 12. Ranked recommendations

Sizes are in bytes of deployed code, from the main checkout's artifacts (they may lag `43d71f2` slightly): KeelAccounts 23,455; KeelAccountsExt 11,417; KeelCredit 24,357; KeelPools 24,287; KeelPolicy 18,559; KeelLedger 16,128; KeelRender 11,149; KeelParams 11,566; AdminQuorum 15,991. The limit is 24,576.

### (a) The smallest set of changes after which T1', T2, T3 become provable

| # | Change | Fixes | Contracts | Size |
|---|---|---|---|---|
| 1 | Safe-account consent: `KeelPolicy` stores `acceptsFrom[safe][account]`, set only by `safe` itself (msg.sender, or EQ when `safe` is a Keel account); `setSafe` and `sheetMove` require it. `movePosition` refuses to merge collateral bits into a destination that already holds a position (or requires the destination to have none) | C1 | KeelPolicy, KeelAccounts, KeelLedger | +300 to 500 (KeelAccounts has about 1.1 KB) |
| 2 | Delete mode-A liquidation and liquidator mode from the account surface (keep permissionless mode B) | C2 | KeelAccountsExt, KeelCredit, KeelRender | −1 to −2 KB |
| 3 | Mandatory safe account at `open`; `sheetExit` without an asset list (pay every listed asset) | C3 | KeelAccounts | about ±150 |
| 4 | Unique symbols at listing (`KeelLedger` mapping), and print the asset id or token address in SWAP, ADD, REMOVE, ZAP, COLLATERAL | C5 | KeelLedger, KeelRender, `sdk/keel/render.js` | +200 / +300 |

With 1–4, T1' holds except for C7, and T2/T3 are PROVED as stated in section 3 (the restricted T3).

### (b) What to cut or isolate

| # | Change | Fixes | Size |
|---|---|---|---|
| 5 | Lending as isolated credit sub-accounts funded by a metered outflow (9.3); the borrow limit disappears | T4 becomes a theorem; F10 class closed by construction | KeelAccountsExt + a holder scheme in KeelCredit: about 3 to 5 KB new; KeelCredit has only 219 bytes free, so its additions must be minimal (it already treats any holder address uniformly) |
| 6 | Balances not lent by default ("savings" opt-in); pools hold non-lent balances | C7 for non-savers | KeelLedger: a second balance kind, about 2 to 4 KB; large change |
| 7 | Bounded-memory band (7 days) plus a cap `pHi ≤ c · pO`, extremes ignored before the TWAP warm-up after the first mint; hold instead of refuse for strong-key swaps and adds | C4 | OracleLib in KeelPools: KeelPools has 289 bytes free, so move the pool's oracle views into a library contract or split KeelPools |
| 8 | The meter of 9.2 as one module, replacing the per-action charges | by-construction T2/T3 | new module 5 to 8 KB; +50k to 150k gas per action (estimate) |
| 9 | Delete AdminQuorum and PriceBrake; KeelParams without setters | C6, C5's precondition, trust | −28 KB deployed; KeelParams smaller |
| 10 | Condition `KeelPools.listPool`'s deployer path on "no deposit yet" | C10 | +20 |
| 11 | Pay links claimed by signature (the secret is a key; the claimer signs its own address) instead of commit-reveal | C8 | ClaimDesk +about 500 (with ECDSA; ML-DSA would cost a precompile call) |

### (c) What cannot be fixed and must be stated as an assumption

1. Validators, consensus and the precompiles behave (A8); the window gates measured in LIVE_GATES (A1–A7).
2. ML-DSA-87 and keccak256 are secure; the tripwire does not detect key-recovery breaks (C9).
3. fUSD is worth 1 (A10).
4. A borrower in a held crash can lose the whole collateral (F4): inherent to any on-chain oracle whose price an attacker can move.
5. Same-device malware with the passphrase gets both keys; the user who reads and approves a harmful text is not protected.
6. Delivery of the Approver code over classical TLS (until it is content-addressed).
7. The registration race (A9).
8. Bounds that are valid for manipulations of unbounded length either cause griefable denial of service or need the hold queue plus an owner who reacts (9.2 c).

---

## 13. Experiments that would settle the open points

1. **C2 figure.** Add to `test/app/accounts/thief_m3.test.js` a both-keys play: `qLiqMode` at t0; a sybil pre-armed with a raised borrow limit; whale pump ×4 held until pO follows; sybil borrows to the remaining ceiling; slow release; the victim's wallet key liquidates in mode A at each eligibility; keepers in mode B as now. Report Taken. Expected: well above 1,110.
2. **C1 figure.** Extend `accounts.sheet_move_refreshes_attribution` to a destination that is an open, funded Keel account with no debt, after a pump-and-borrow by the source; report the destination's ΔV at P0, then crash and report its liquidation loss.
3. **C3.** After `Tripwire.fire` (local mock precompile), submit `sheetExit(account, x_1, [])` and show `usesLeft` decrements with nothing paid; and show an account opened without a safe account has no successful exit path.
4. **C4.** First-mint a newly listed pool at spot 1e19 × the fair price, arbitrage it back, and show `pHi` and that a 1-unit withdrawal of the asset exceeds the daily total.
5. **C5.** List a second asset with symbol `fETH`; show `render` returns identical bytes for swaps in the two pools and that one signature executes either.
6. **Cross-protocol ML-DSA.** Obtain QoreChain's hybrid-signing preimage (SignDoc bytes, hash, or a prefixed form) from the chain source or by verifying a hybrid transaction's ML-DSA signature with `pqcVerify` against candidate preimages; confirm no Keel text can equal one.
7. **Argon2id throughput.** Measure guesses per second for m = 64 MiB, t = 3 on a current GPU to replace the bandwidth estimate in section 7.
8. **Meter gas.** Prototype `Δ(call)` over two pools and measure gas, to replace the 50k–150k estimate.
