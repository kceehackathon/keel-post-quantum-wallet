# Threat model

Who might attack Keel, what each attacker can and cannot do, which rule stops them, and what proves it. Read the one-line table first, then the section for the attacker you care about. The honest statements that matter most are collected verbatim in section 3; what we inferred from reading code instead of measuring is in section 4.

**How every claim is labelled.** Each "cannot" carries its proof in one of these forms:

| Label | Meaning |
|---|---|
| **Live** | Real transactions or queries on QoreChain Diana. The hash or the document section is given (`docs/LIVE_GATES.md`, `docs/LIVE_APP_RUN.md`, `docs/LIVE_DEPLOYMENT.md`). |
| **Local test** | A named test in this repository, run on a local Hardhat chain. There the post-quantum precompile is a stand-in (`MockPqcPrecompile`) that answers true only for signatures verified off chain with real ML-DSA-87. It checks Keel's logic, not the chain's verifier. |
| **Model** | The reference model in `model/` (`docs/MODEL_FINDINGS.md`). |
| **Inferred** | Read from the code, not run. Marked so. |
| **Not measured** | Nobody ran it. |

Deployed today (`diana-m4`, sealed 2026-11-30): holding, sending, limits, holds, freeze, recovery sheet and safe account (with `acceptAsSafe`), swaps and liquidity, and borrowing and liquidation (`KeelCredit`). Run live in a browser: everything except borrowing, liquidation and anything that needs days to pass (`docs/LIVE_APP_RUN.md`); those are tested locally only. Guardians are not built (README status table).

Terms: the **wallet key** is the everyday ECDSA key in the browser. The **Approver key** is the ML-DSA-87 key held by the Approver screen. A **window** is QoreChain's scoped EVM authorisation window; logging in opens one. The **recovery sheet** is 24 words from which a safe account's keys derive.

## 1. The one-line table

| Attacker | Worst case, in one line | Proof status |
|---|---|---|
| Wallet-key thief (leaked, phished, or derived by a quantum computer) | Logged out: 0. Logged in: at most 110 a day, 550 per 30 days (100 a day of it measured live); 600 a day if a price push was held over 24 hours | Live for logged out and for the 100 a day; Local test and Model for the rest |
| Phishing page | Cannot make the Approver sign text the contract will not execute; can still trick a user who reads and approves a harmful text | Local test |
| Both keys stolen | At most 1,110 in the first 24 hours (1,600 if a price push was already held over 24 hours), for an account whose borrow limit was never raised (the default). With a borrow limit L that the owner set: 1,110 plus the measured exposure of that borrowing (`docs/MODEL_FINDINGS.md` F10). After the first 24 hours, no fixed bound | Local test and Model; not run on Diana |
| Malware on the same machine | If it also captures the passphrase, both keys | Stated, not a proof |
| Compromised Keel web build | Single origin: both keys. Two origins: it can only send requests, which the Approver shows as contract text | Local test; the browser's own origin isolation was not tested by us |
| Price manipulator with large capital | Bounded loss to wallet-key and both-keys victims (same numbers as above); savers and borrowers: deployed but not exercised live; the figures are local and model results | Local test and Model |
| Compromised admin or deployer | There is none: no admin role exists and the deployer has no power after `KeelLedger.seal()` (section 2.8). The price of that: a wrong parameter cannot be corrected | Local test (every function of every deployed contract, deployer against stranger) |
| QoreChain validators | Trusted. Not defended against | Not applicable |
| A break of ML-DSA itself | Combines with a wallet-key leak into the both-keys case; the hash-based recovery sheet does not depend on ML-DSA | Inferred |

## 2. Attacker by attacker

### 2.1 The wallet-key thief

Includes a quantum computer that derives the wallet key from the public key. Keel treats that exactly like a leaked key: it is the case Keel is built around.

**Can**, only while the owner is logged in:
- send up to 100 fUSD a day (500 per 30 days) to new people, counting pay links, and up to 500 a day (2,500 per 30 days) to payees the owner had already saved;
- (swaps, deployed; run live once) swap and remove liquidity inside the everyday limits: 500 a day notional, loss 10 a day;
- log the owner out, freeze the account, lower limits, remove payees, and cancel the owner's held items (at most 3 per 30 days). These only take power away: an inconvenience, not a loss. The owner needs the Approver to log in or unfreeze again.

**Cannot**:
- do anything at all while logged out;
- start a session, save a payee, raise a limit, or withdraw to an unsaved address;
- (swaps) add liquidity or zap in;
- open a window, register, rotate or migrate the account's chain key, or consent to an EIP-7702 delegation.

| Rule | Proof |
|---|---|
| Every wallet-key action checks that a session is open; only an Approver-signed `START SESSION` can open one (`NoSession`, `PhoneKeyRequired`) | Live: the Thief view logged out took 0.00 of 450.00, and 55.00 of 505.00 logged in, which is exactly the 100 a day minus 45 already used (`docs/LIVE_APP_RUN.md` run 1 steps 20 and 22, two-origin run steps 13 and 15). Local test: `accounts.e_without_session_refused_every_function`; `accounts.e_after_session_expiry_refused`; `accounts.session_start_needs_strong_key`; `accounts.authority_table_every_function_x_authority`; `e2e.real.logged_out_wallet_key_refused (ADV)`; `e2e.real.thief_view_total_never_exceeds_daily_allowance (ADV)` |
| QoreChain's own window: logged out, the chain refuses every EVM transaction from the account at admission, by both routes (RPC and LCD), and charges nothing | Live: `docs/LIVE_GATES.md` W2 (MEASURED: PASS); run 1 step 22 (two refusals by the chain) |
| The classical key alone cannot open a window, register, rotate or migrate the key, or consent to a 7702 delegation | Live: `docs/LIVE_GATES.md` W3 (22 attempts refused at CheckTx, 0 charged; a sponsored EIP-7702 delegation refused) |
| Rolling limits over 25 hourly and 31 daily buckets, so no sliding 24-hour or 30-day window exceeds its limit | Local test: `buckets.no_sliding_window_exceeds_limit`; `policy.e_new_100_day_500_month`; `policy.e_payee_500_day_2500_month`; searches of 31 simulated days: `policy.thief_search_wallet_key_110_day_550_month`, `accounts.thief_session_search_seed_11`, `accounts.thief_session_search_seed_12`; Model: `model.fixed.wallet_key_30_days_550` |
| Withdrawal to an unsaved address needs the Approver (`OutsideNeedsPayee`); a new payee is usable only after 24 hours and needs the Approver | Live: run 1 steps 9 and 10. Local test: `accounts.withdraw_e_to_unsaved_refused`; `policy.payee_usable_only_after_24h` |
| Adding liquidity needs the Approver key | Local test: `accounts.lp_add_wallet_key_refused`; `accounts.authority_table_A2_every_function_x_authority` |
| Colluding saved payee adds at most 500 a day | Local test: `policy.thief_search_colluding_payee_610_day_3050_month` (610 a day, 3,050 per 30 days in all) |

Two things to know. First, the 10 of the 110 is swap loss; in the live run of 2026-12-01 the Thief view took 55.11 of 504.87 (the 100 a day for new payees minus what the user had already sent, plus a small pool sale), so the measured figure is not yet a clean 110. Second, **a signed transaction is not bound to the window it was signed in** (section 3): a transaction signed before logout can run in the next session. The contract's own session check is what binds.

**The registration race.** Registration of the Approver key is the one transaction an account may send classical-only. Whoever holds a fresh account's wallet key before its registration lands could register their own ML-DSA key. Keel's onboarding makes registration the account's first transaction and the page refuses to continue unless `pqcKeyStatus` returns the Approver's key. The race itself was **not measured** (`docs/LIVE_GATES.md`, "Not measured").

### 2.2 A phishing page

A page that is not Keel's origin, or a hostile page that talks to the real Approver.

**Can**: show a fake interface; send real Keel calls to the Approver; try to get a user to approve a harmful but readable text.

**Cannot**: make the Approver sign text that differs from what the contract will execute.

| Rule | Proof |
|---|---|
| The Approver signs only the text the contract renders (`KeelAccounts.render`), re-rendered from the call's own arguments; it ignores the signature bytes; every function has its own tag, chain id, contract address, account, nonce and deadline | Local test: `render.parity_100k`; `render.ignores_sig_bytes (ADV)`; `render.tags_unique_per_function (ADV)`; `accounts.render_equals_verified_bytes`; `accounts.eq_amount_tamper_refused`; `accounts.eq_signature_of_other_account_refused`; `accounts.eq_replay_refused_by_nonce`; `accounts.eq_expired_refused` |
| The Approver checks the app contract against its own bundled manifest, fetches the text itself, renders the same calldata with its own encoder, and refuses on a one-byte difference | Local test: `approver.rejects_app_not_in_manifest (ADV)`; `approver.render_mismatch_nothing_signed (ADV)`; `client.no_signature_if_render_mismatch (ADV, stubbed RPC returns altered text)`; `e2e.approver_shows_contract_text_not_app_text`; `e2e.approver_mismatch_blocks_signing` |
| A request carries only the chain, contract, account and calldata, never "text to display"; the Approver pins the requesting origin | Local test: `approver.rejects_wrong_origin (ADV)`; `approver.facts_protocol_origin_and_window_pinned (ADV)` |

**Not covered.** A user who reads a harmful text and approves it. The Approver shows a lookalike warning against saved payees and history (same first 4 and last 4 characters: `unit.lookalike_warning_first4_last4`), and shows today's remaining limits below a line "not part of what you sign". A fake Approver page that collects the passphrase also needs the encrypted backup file; that case is social engineering and is not defended against.

### 2.3 Both keys stolen

The thief holds the wallet key and the Approver key (copied, not just guessed: the owner still has a copy).

**Can**: in the first 24 hours, send up to 1,000 a day instantly to new people with the Approver key (above that the whole send is held 24 hours), withdraw to unsaved addresses within the same allowance, plus the wallet key's 100 and 10. That is where **1,110** comes from. With a price manipulation already held over 24 hours, the wallet key's own 500 of everyday buys at a bad price is a real loss on top: **1,600**.

**Cannot (borrowing, M3)**: borrow against the account unless its owner switched borrowing on earlier. Every account's borrow limit starts at 0, and raising it waits 48 hours (cancellable), so a thief who starts at t0 cannot create any debt before t0 + 48 h. Before this rule, a strong-key borrow followed by a whale-held price move and liquidation took 3,578 to 5,635 in the first 24 hours (`docs/MODEL_FINDINGS.md` F10). **If the owner set a borrow limit L**, the thief can borrow up to L, bring the account close to health 1.00, and let a held price move liquidate it: the loss on top of 1,110 is the F10 table (it grows with L and with the size of the move).

**After the first 24 hours there is no fixed bound.** Newly saved payees are usable after 24 hours and can then receive 2,000 a day each for 7 days; limits can be raised after a 48-hour hold. Every one of these is a held item the owner can cancel with the Approver, but anything nobody reacts to leaves. The recovery sheet can move every balance to the safe account at any moment the account has no debt (with debt: repay first).

| Rule | Proof |
|---|---|
| The instant allowance to strangers (1,000 a day) is shared by strong-key sends, unsaved withdrawals and the anchor loss of strong-key swaps and liquidity adds; above it, sends are held 24 hours with the shares escrowed | Local test: `policy.q_stranger_1000_then_hold`; `accounts.send_new_eq_over_1000_held_and_escrowed`; `accounts.swap_eq_anchor_loss_counts_stranger`; `accounts.lp_add_strong_loss_counts_stranger`; `policy.total_25000_counts_held_at_queue` |
| Searches with both keys for the first 24 hours | Local test: `policy.thief_search_both_keys_first24h_le_1110`; `policy.thief_search_both_keys_no_safe_account_first24h_le_1110`; `accounts.thief_m2_both_keys_first_24h_le_1110_normal_market`; `accounts.thief_m2_both_keys_first_24h_le_1110_x10_held_lt_24_h`; with a manipulation already held: `accounts.thief_m2_both_keys_first_24h_le_1600_preheld_x10_pre_held_gt_24_h` and `..._x0_1_pre_held_gt_8_d`. Model: `model.fixed.f8_f9_both_keys_first_24h`; `model.fixed.both_keys_no_safe_account_v2` |
| A thief cannot set its own safe account and use the sheet: after `open` a first safe account is held 72 hours, replacing one 14 days, and the sheet cannot move while one is pending | Local test: `accounts.safe_account_after_open_is_held_72h`; `accounts.no_post_open_call_reaches_instant_set_safe`; `policy.safe_instant_only_at_open`; `policy.both_keys_no_safe_account_sheet_path_held_72h_and_cancellable` |
| Payee ramp and raise holds | Local test: `policy.payee_ramp_2000_for_7d`; `policy.lower_instant_raise_48h` |

**A thief with both keys can also rotate the account's chain key** (FORMAL_SAFETY C11, open by design until key adoption exists). After a rotation every strong-key path refuses with `KeyChanged`, so the owner cannot approve anything with the old key; the wallet-key cancel, `freeze` and the recovery sheet remain. A thief with both keys can cause this lockout of the owner's Approver path.

**Freeze alone does not stop this thief.** `unfreeze` needs only the Approver key, which this thief has. Freeze protects against wallet-key-only and Approver-only theft. This is read from the code (`KeelAccounts.unfreeze` is a strong-key action); it was not attacked in a test of its own, so it is **Inferred**.

Not run on Diana: the both-keys searches. The Diana evidence covers the wallet key only.

### 2.4 Approver key or its backup file alone, and the recovery sheet

- **Approver key alone.** Every strong-key action that moves value or raises authority is also checked for `msg.sender == account`, so it cannot run without the wallet key. The exceptions are the two relayed paths (`freezeFor`, `cancelFor`), which can be sent by anyone and only protect the owner: a cancel returns escrowed money to its owner. Local test: `accounts.qr_relayed_by_stranger_freeze_and_cancel`; `accounts.authority_table_every_function_x_authority`.
- **The encrypted backup file alone** (Argon2id, 64 MiB, AES-256-GCM). Local test: `envelope.wrong_passphrase_fails (ADV)`; `envelope.aad_binds_account_and_key (ADV)`; `envelope.weak_params_refused_on_import (ADV, m < 64 MiB or t < 3)`. The passphrase is the weak link; the Approver offers a generated 6-word passphrase.
- **The recovery sheet: a stolen sheet is total loss.** The safe account's keys derive from the 24 words, so whoever holds them holds the safe account, as with any seed phrase (`docs/DECISIONS.md` D27). The sheet moves every balance and pool unit to the safe account in one step (never debt: refused while the account has any) and freezes the account for 72 hours. The safe account must have accepted the account beforehand (`KeelAccounts.acceptAsSafe`, sent by the safe account itself), so nobody can name someone else's account as a safe account; and a move never writes anything of the safe account except its balances (`accounts.sheet_move_refused_with_debt_moves_balances_only`, `invariants.c1_fixed_*`). Local test: `accounts.sheet_moves_whole_position_freezes_72h`; `accounts.sheet_frontrun_cannot_redirect`; `policy.sheet_8_uses_then_refused`. The move was not run on Diana.

### 2.5 Malware on the same machine

**Can**: use the wallet key (it is an everyday key, non-extractable but usable), record the passphrase, read an unlocked Approver's memory. If it captures the passphrase it gets both keys, and section 2.3 applies. Mitigations are partial: the Approver locks after 5 minutes idle and overwrites its buffer (`unit.approver_idle_lock_5min`). Whether a browser really scrubs the memory is **Inferred**, not measured. A second device for the Approver (a phone) would remove this case; it is **Designed, not built**.

### 2.6 A compromised Keel web build

| Hosting | Result |
|---|---|
| **One origin** (app and Approver share an origin; the default for local development) | Any script on the app origin can open the Approver's browser storage and, while it is unlocked, reach its memory: both keys. The Safety page says so whenever the build is single-origin (`apps/web/README.md`). |
| **Two origins** (recommended; run on Diana, `docs/LIVE_APP_RUN.md` run 2) | A compromised app page can only send requests, which the Approver renders from the contract. Local test: `unit.app_bundle_never_imports_approver_modules`; `approver.rejects_wrong_origin (ADV)`; `approver.refuses_open_or_set_safe_with_a_sheet_it_did_not_make (ADV)` (the app cannot have the Approver accept a recovery sheet the Approver did not make). That an origin cannot read another origin's storage is the browser's own rule, **not tested by us**. |
| A compromised **Approver** build | Total: it holds the key. The page shows its build hash; reproducible builds are **not claimed**. |

### 2.7 A price manipulator with large capital

Relevant to swaps (deployed) and to borrowing (deployed, not exercised live). Against a wallet-key or both-keys victim:

| Rule | Proof |
|---|---|
| Non-fUSD value leaving counts at the highest recent price (`pHi`, including the peak since listing), so a crash cannot make a large amount count as small | Local test: `accounts.nonfusd_outflow_valued_at_pHi`; `pools.peak_pump_only_tightens_wallet_key_limits`; `policy.value_nonfusd_at_max_spot_po_high24` |
| The wallet key cannot add liquidity, which closes the "add at a pushed price" path | Local test: `accounts.lp_add_wallet_key_refused` |
| Strong-key swaps and adds are measured against the listing low and high (the floor and peak of the oracle price since listing) | Local test: `pools.strong_anchor_uses_listing_extremes`; `pools.adv_manipulation_search_strong_key` |
| Everyday swaps need spot within 0.5% of the oracle price, fill of at least 99% of the 24-hour anchor, and at most 2% of depth | Local test: `pools.e_band_0_5pct`; `pools.e_fill_99pct_of_anchor`; `pools.e_depth_2pct` |
| Searches with a whale who pushes and holds the price: wallet key over 31 days in 7 price regimes, both keys in the first 24 hours in 7 regimes | Local test: `accounts.thief_m2_wallet_key_31d_x10_held_gt_24_h` (bound 600 a day, 3,000 per 30 days) and the other regimes of that name; `accounts.thief_m2_both_keys_first_24h_*`. Model: `model.fixed.f5_f6_f7_wallet_key_bounds` |

A skipped test, `pools.A13_manipulated_bound_holds (FAILING CLAIM: skipped unless KEEL_STRICT_CLAIMS=1)`, is kept in the repository unloosened. It asserts the manipulated-price bound as the original design wrote it, which did not hold; the rules that replaced it (`docs/MODEL_FINDINGS.md`) are the ones tested above.

**Savers and borrowers** are exposed to this attacker once anyone borrows. Borrowing is deployed but was **not exercised live**. The model's results are: bad debt 0 in 42 pump-and-borrow cases (`model.fixed.f1_pump_and_borrow_no_bad_debt`); savers' loss within the stated maximum even after a deepen-borrow-drain-crash attack (`model.fixed.f3_deepen_drain_within_stated_max_loss`); and an honest borrower in a held crash can lose up to the whole collateral (table in `docs/ECONOMICS.md`, `model.fixed.f4_borrower_loss_table`). These are Model results only.

### 2.8 Privileged roles: there are none after the seal

The admin quorum (`AdminQuorum`), the price reporters (`PriceBrake`) and every setter, pause and brake flag of `KeelParams` were deleted (`docs/FORMAL_SAFETY.md` C6), as the tripwire was before them (C3, C9). Every parameter (default limits, market parameters, collateral factors and thresholds, the interest curve, fees, ceilings) is a constant in `KeelParams`' code; the contract has no storage and no non-view function. The deployer wires the modules once, lists the launch markets and pools, and calls `KeelLedger.seal()` as the last step of the deployment; after it `listMarket`, `listPool`, every `wire` and `seal` revert for everyone, the deployer included (C10).

After sealing, no address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either (correcting one needs a new deployment, and users would have to move to it themselves).

| Former power | Now | Test |
|---|---|---|
| Change default limits, rates, collateral factors, thresholds, ceilings, fees | No function exists; the values are constants | `params.no_function_can_change_anything (ABI and bytecode)`, `params.values_identical_after_a_year_and_any_calls` |
| Cut a collateral factor to make borrowers fail the health rule (C6) | No function exists that changes it: only price and interest move a borrower's health | `invariants.c6_fixed_nobody_can_make_a_healthy_borrower_unhealthy` |
| Pause new borrows and everyday swaps; delay liquidations by a brake | No pause and no brake; liquidations wait only for the automatic 30-minute flag | `credit.liquidation_only_waits_the_automatic_30min_flag`, `pools.everyday_paths_have_no_switch` |
| List a new asset (and with it bad debt or a duplicate symbol) | No listing after the seal | `deploy_full.c10_fixed_no_residual_launch_slots`, `invariants.c10_fixed_sealed_deployer_has_no_power` |
| Deployer's residual listing slots and one-shot wiring | All revert after the seal | `sealed.every_function_of_every_contract_deployer_equals_stranger` (every non-view function of every deployed contract, deployer against stranger) |

What this costs: there is no emergency stop. If a parameter turns out wrong, or a launch token misbehaves, nothing can pause or retune the system; users exit with the ordinary paths (withdraw, sheet), which nothing can switch off. The price brake used to delay everyday swaps and liquidations by up to 12 hours in 48 when a 2-of-3 reporter set saw a deviation; its measured effect on the honest borrower case was to push the first liquidation to 12 hours or later. Without it the first liquidation comes after the 30-minute flag (`credit.honest_partial_906`); no measured bound of `docs/MODEL_FINDINGS.md`, `docs/LIMITS.md` or the invariant campaign used the brake.

### 2.9 QoreChain validators and the chain itself

Trusted. Keel does not defend against validators or consensus. They could halt or censor the chain, or change what the precompiles return. Keel's contracts fail closed when a precompile fails in the ways we simulated (empty answer, zero word, revert, malformed length, too little gas): strong-key actions revert and nothing is taken as valid. Local test: `accounts.failclosed_all_precompile_modes`; `pqgate.failclosed_Empty_Short31_Long64_NonBoolWord_ZeroWord_Revert (ADV, L5)`; `pqgate.lowgas_below_260k (ADV)`. A precompile that answers "valid" to everything is checked once, at deployment, by the known-answer test (`accounts.kat_refuses_verifier_accepting_tampered_vector`; the test on the real precompile is in `docs/LIVE_DEPLOYMENT.md`). The contract's session check is independent of the chain window, so a window that failed to stop a wallet-key transaction would still meet the wallet-key limits. Wired once, no upgrade: `deploy.local_full_system_wired_once`.

### 2.10 A break of ML-DSA

**Inferred**, not measured. An attacker who could forge Approver signatures still has to send transactions from the account for most strong-key actions, so a forgery alone gives only the relayed freeze and cancel paths. Combined with a leaked wallet key it is the both-keys case, section 2.3. QoreChain's own window and registration rely on ML-DSA too. The recovery sheet is a hash chain (keccak256) and does not rely on ML-DSA. There is no tripwire: one that would switch off every ML-DSA path was built, then deleted (`docs/FORMAL_SAFETY.md` C3, C9). Its NUMS-key canary could not detect a break that recovers keys, and after it fired accounts without a safe account had no exit. No global switch disables exits; a user who suspects a break can use the recovery sheet (`sheetMove`) to a safe account they set up and that accepted them.

### 2.11 Services we run

| Service | Trust | Proof |
|---|---|---|
| Deposit keeper (credits deposits) | Liveness only. It can credit only the owner of a deposit box. If it stops, deposits stay "waiting" | Local test: `ledger.box_flush_credits_owner_only`; `box.sweep_only_by_ledger` |
| Test fee and fUSD faucet helper | Delay only. Testnet only | `docs/LIVE_APP_RUN.md` |
| The RPC endpoint and the `/lcd` rewrite | A lying endpoint cannot make the Approver show text that differs from the calldata: with one endpoint the Approver compares the contract's text with its own encoder; a second endpoint can be added (`docs/DECISIONS.md` D53). A hostile endpoint can censor | Local test: `approver.render_mismatch_nothing_signed (ADV)` |

## 3. Honest statements, verbatim

1. Browser-first means malware on the same machine that also captures the passphrase gets both keys.
2. Single-origin hosting lets any script on the app origin reach the Approver's storage. Two-origin hosting is the fix.
3. A stolen recovery sheet is total loss.
4. With both keys, the 1,110 bound is for the first 24 hours (1,600 if a price manipulation was already in place). After that, everything is cancellable but leaves if nobody reacts. (`docs/ARCHITECTURE.md`, Amendment 5.)
5. `pqcVerify` works only on the testnet today. On mainnet both precompile addresses answer with success and empty data (`docs/BASE.md` section 1, from probe notes not re-run here), so every strong-key action in Keel reverts.
6. Validators and the chain's consensus are trusted.
7. A transaction signed before logout can run in the next session; the contract's own session check is what binds (`docs/LIVE_GATES.md` W5; `docs/ARCHITECTURE.md` Amendment 6). Measured: a transaction signed in an earlier session, with a later nonce, was admitted after the window was re-opened (`0x5aedf753…8528`, block 10,924,497).

## 4. What was inferred from reading code rather than measured

- ClaimDesk in the login window gives a wallet-key thief nothing new. The window lists KeelAccounts and ClaimDesk (`deployments/diana-m4.json`); each ClaimDesk function was read for what it can move and to whom (`docs/LIVE_DEPLOYMENT.md`). Not attacked on chain.
- Classical-only Cosmos messages other than the one tested (`MsgSend` and the PQC module messages) are refused. The refusal comes from a check that runs before messages are routed, and fired for every message type tried; the others are **not measured** (`docs/LIVE_GATES.md`).
- Standard precompiles (staking, bank, distribution) reached through a window: **not measured**. A transaction already in the mempool when the close lands in the same block: **not measured**.
- Freeze not stopping a both-keys thief (section 2.3), and the effect of a break of ML-DSA (section 2.10).
- Everything about swaps was run on a local chain with a stand-in for the precompile, and in the model. None of it ran on Diana.
- The wait of a 24-hour hold was not run on Diana (`docs/LIVE_APP_RUN.md`, "Still rough"). It is tested with a local clock.
- Whether the organisers' project page shows Keel as "Verified" (`docs/LIVE_GATES.md` W15): not measured.
- An open issue: deposits sent to the deposit box of a closed account cannot be credited (`docs/ARCHITECTURE.md` Amendment 9; undecided, no code).
- The cost to a thief of any attack is not modelled; every bound above is a loss to the victim.
