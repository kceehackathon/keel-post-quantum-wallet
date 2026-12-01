# Audit

Record of the two-stage QCAI audit. **Both stages have been run: stage 1 on 29 Nov 2026, stage 2 on 30 Nov 2026.** Every score is reported, including the drop from 72 to 65. The rule for this file is that a finding is never edited or deleted after the fact.

Rules for this file:
- Each finding is triaged against the contract it names; fixes go through the normal change and test process, never directly into the audited files.
- A finding is closed in exactly one of three ways: **fixed** (fix commit and a regression test name that fails without the fix), **false positive** (a written reason), **by design** (a pointer to the document that states the design, for example `docs/THREAT_MODEL.md` or `docs/ARCHITECTURE.md`).
- A test name is quoted exactly as the test is titled in the code.

## Stage 1

| Field | Value |
|---|---|
| Status | **Run** |
| Date run | 29 Nov 2026 (QCAI audit tool on the QoreChain dashboard, Testnet) |
| Input | `docs/audit/Keel-M1-flattened.sol` (455,994 bytes; the M1 contracts and their libraries). It does not contain `KeelPools`, `KeelAccountsExt`, `KeelCredit` or the governance contracts; stage 2 covers the whole system. |
| Setting | Ethereum (EVM/Solidity) |
| Report (PDF) | `docs/audit/stage-1-qcai-2026-11-29.pdf` |
| Score reported by the tool | **72 / 100, risk MEDIUM, 5 findings** |

Line numbers below are the tool's, in the flattened file.

Findings:

| ID | Severity | Tool's finding | Our verdict | Fix commit | Regression test |
|---|---|---|---|---|---|
| S1-1 | High | "Missing Authorization Check in sheetMove" (KeelAccounts, line 1077) | **Partly right; fixed.** The caller is authorised by design: `sheetMove` is the rescue path and is authorised by revealing a one-time code, not by a key. But our own formal review (`docs/FORMAL_SAFETY.md`, counterexample C1) and executed test showed a real fault on the same function: the destination ("safe") account never agreed to receive, and a move could carry debt into it. | 0882caa (safe account must accept; a move carries balances only) | `invariants.c1_fixed_*` in `test/app/invariants/counterexamples.test.js` |
| S1-2 | Medium | "Potential Overflow in _autoRepay" (KeelLedger, line 502) | **False positive.** Compiled with Solidity 0.8.28, where arithmetic reverts on overflow; `_autoRepay` has no `unchecked` block and uses full-precision `mulDiv`. An overflow would revert the deposit, not corrupt a balance. | n/a | n/a |
| S1-3 | Medium | "Unchecked Return Values in SafeERC20" (lib/SafeERC20.sol, line 100) | **False positive.** This is OpenZeppelin's unmodified `SafeERC20`, whose purpose is to check the return value (it reverts when a token returns false, and accepts tokens that return nothing). | n/a | n/a |
| S1-4 | Low | "Potential Front-Running in Price Reporting" (PriceBrake) | **Fixed by deletion:** `PriceBrake`, the reporter role, the brake state in `KeelParams` and every brake branch in `KeelPools` and `KeelCredit` were deleted with `AdminQuorum` (`docs/FORMAL_SAFETY.md` C6). There is no price report left to front-run. | 44c10b4 | `pools.everyday_paths_have_no_switch`, `credit.liquidation_only_waits_the_automatic_30min_flag`, `sealed.every_function_of_every_contract_deployer_equals_stranger` |
| S1-5 | Low | "Unbounded Loop in Pending Outflows" (KeelPolicy, line 730, `pendingOutflowsOf`) | **False positive.** The list is bounded: `MAX_PENDING_OUTFLOWS = 8` per account, enforced when an item is queued (`LimitExceeded`). The function is a view that returns the array. | n/a | n/a |

## Stage 2

| Field | Value |
|---|---|
| Status | **Run** |
| Date run | 30 Nov 2026, a different day from stage 1 (QCAI audit tool on the QoreChain dashboard, Testnet, with the dashboard wallet connected; the tool showed a cost of 150 QOR) |
| Input | `docs/audit/Keel-full-flattened.sol` as of commit `9e9014f` (every contract under `contracts/app` and what they import; the same source that is deployed and sealed as `deployments/diana-m4.json`) |
| Setting | Ethereum (EVM/Solidity) |
| Report (PDF) | `docs/audit/stage-2-qcai-2026-11-30.pdf` |
| Score reported by the tool | **65 / 100, risk MEDIUM, 7 findings.** This is lower than stage 1 (72). The input is larger: stage 1 saw the M1 contracts only; stage 2 saw the whole system. The tool reported "Quantum safe: not scored". |

Findings:

| ID | Severity | Tool's finding | Our verdict | Fix commit | Regression test |
|---|---|---|---|---|---|
| S2-1 | High | "Potential Reentrancy in KeelLedger.flush": the call to `IDepositBox(box).sweep(token)` could call back before state is updated | **False positive.** `box` is not caller-supplied: it is the address returned by `DepositBoxFactory.deploy(owner)`, whose code is the fixed `DepositBox`, and `sweep` only transfers the token to the ledger. `flush` is under the ledger's reentrancy guard (`guarded`), and the credit is the measured balance change after the call, so a callback could not be credited twice. | n/a | n/a |
| S2-2 | High | "Missing Access Control in KeelAccounts.open": no check that the caller is the address whose key is pinned | **By design.** Authority in Keel comes from the ML-DSA-87 signature over the rendered text (checked by `pqcVerify` against the key the chain has registered for that account), not from `msg.sender`; that is what lets a relayer submit. Nobody can open an account for an address without that address's registered post-quantum key. See `docs/ARCHITECTURE.md` (authority table) and `docs/FORMAL_SAFETY.md` T12 (no replay). | n/a | n/a |
| S2-3 | Medium | "Potential Overflow in KeelPools.addLiquidity" (`_lpFor`) | **False positive.** Solidity 0.8.28 reverts on overflow; the products use full-precision `mulDiv`. An extreme input reverts the call; it cannot mint wrong units. | n/a | n/a |
| S2-4 | Medium | "Unchecked Return Values in KeelLedger" (the `sweep` call in `flush`) | **False positive.** `flush` does not rely on the returned amount: it credits the ledger's measured token balance change and reverts with `NothingToFlush` if that is zero. Token transfers go through OpenZeppelin `SafeERC20`. | n/a | n/a |
| S2-5 | Low | "Potential Front-Running in KeelPolicy": held items become executable by timestamp | **By design.** A held item can only do what its owner signed, to the destination that was signed; who submits `execute` after the hold does not matter, and the owner can cancel at any time before. Front-running an execution changes nothing for the owner. | n/a | n/a |
| S2-6 | Low | "Potential Unbounded Loop in KeelPolicy" (`pendingOutflowsOf`) | **False positive** (same as S1-5). The list is capped at `MAX_PENDING_OUTFLOWS = 8` per account when an item is queued. | n/a | `policy.pending_outflows_capped` |
| S2-7 | Info | "Missing ERC-20 Metadata" on WQOR | **Accepted, not changed.** Informational; the deployment is sealed and WQOR is only the wrapper used by deposit boxes. | n/a | n/a |

What the tool did not report: none of the faults our own formal review found and fixed between the two stages (`docs/FORMAL_SAFETY.md` C1, C2, C3, C5, C6, C10) appeared in either report, apart from the partial overlap of S1-1 with C1.

## Before stage 1: static analysis

The plan calls for a static-analysis pass (Slither or Aderyn, and solhint) with every finding triaged before stage 1. **Not recorded in the repository.** Tool, version, date and triage go here when it is run.

## Common findings addressed beforehand

Tests that already exist for the issues automated audits usually raise. This lists tests, not audit results. A "pending" entry means the code is not built.

| Common finding | Tests that exist today |
|---|---|
| Access control on every external function | `accounts.authority_table_every_function_x_authority`; `accounts.authority_table_A2_every_function_x_authority`; `ledger.only_modules_mutate`; `pools.only_modules_mutate`; `policy.only_accounts_guardians_credit_mutate`; `params.no_function_can_change_anything (ABI and bytecode)`; `sealed.every_function_of_every_contract_deployer_equals_stranger` |
| Replay and nonce uniqueness across action types | `accounts.eq_replay_refused_by_nonce`; `render.tags_unique_per_function (ADV)`; `accounts.eq_signature_of_other_account_refused` |
| Key replaced and restored (A to B to A) | `accounts.keychange_stops_eq_qr_and_new_sessions`. Key adoption and its retired-key rule are Designed, not built: tests pending |
| Precompile unavailable, wrong or low gas | `accounts.failclosed_all_precompile_modes`; `pqgate.lowgas_below_260k (ADV)`; `accounts.kat_refuses_verifier_accepting_tampered_vector`; `accounts.refuses_chain_9801` |
| Reentrancy | `ledger.hook_token_cannot_reenter`; `accounts.entry_points_not_reentrant`; `pools.reentrancy_refused_during_token_call` |
| No `transferFrom`, no approvals | `ledger.no_transferFrom_selector_in_any_keel_bytecode`; `box.sweep_only_by_ledger` |
| Bounded loops and strings | `policy.pending_outflows_capped`; `cleartext.too_long_reverts`; `render.dirty_calldata_refused (ADV)`; `params.list_refuses_bad_symbol (ADV)` |
| Events for state changes | `accounts.interface_conformance` (checks every selector and event against the interface) |
| Contract size limit | `size.all_app_contracts_under_eip170` |
| Share-price inflation by the opening depositor, donations, rounding | `ledger.first_depositor_inflation_fails`; `ledger.donation_is_inert`; `ledger.round_trip_never_gains_fuzz` |
