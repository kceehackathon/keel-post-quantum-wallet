# Limits, holds and delays

Every default limit, hold and delay in one place. Each number was checked against the code, not only against `docs/ARCHITECTURE.md`; the constant or function that holds it is named so you can check it too. Amounts are in fUSD ("whole fUSD", scaled by the token's decimals). Contract constants live in `contracts/app/interfaces/KeelTypes.sol` (`KeelConstants`), `contracts/app/KeelPolicy.sol`, `contracts/app/KeelParams.sol` and `contracts/app/ClaimDesk.sol`.

**Status column.** Same labels as the README: **Live** (deployed on Diana as `diana-m4`, sealed), **Local** (tested locally; deployed in `diana-m4` but not exercised on chain), **Designed** (the constant exists in code, or only in the design, but the contract that uses it is not built).

**Who can change it.** "Owner" means the account holder. In every case below, "lower" means a change that gives a thief less power, and it is instant; "raise" always needs the Approver key and a delay. "Nobody" means a constant in code. In the deployed system (`diana-m4`) nobody holds admin rights: there is no admin role, and after `KeelLedger.seal()` the deployer has no special power either, so every parameter in sections 3 to 5 stays at its launch value for ever.

## 1. Wallet-key limits (per account)

Rolling windows: a "per day" limit is enforced over 25 hourly buckets, a "per 30 days" limit over 31 daily buckets, so no sliding 24-hour or 30-day window can exceed it (`buckets.no_sliding_window_exceeds_limit`). The 30-day limit is 5 times the daily limit (`MONTH_MULTIPLIER = 5`). New accounts take a snapshot of the defaults the first time they are touched, so later changes to the defaults do not reach existing accounts (`policy.limits_snapshot_defaults_at_first_touch`).

| Limit | Default per day | Per 30 days | Who can change it, and how fast | Hard maximum per day | Status |
|---|---|---|---|---|---|
| To new people (a Keel account, a new address as a claimable, a pay link). Bucket 1 `eNew` | 100 (`DEF_E_NEW_FUSD`) | 500 | Owner: lower at once with no signature and no session; raise needs the Approver key and waits 48 hours (cancellable) | 500 (`MAX_E_NEW_FUSD`) | Live |
| To saved payees, all together. Bucket 2 `ePayee` | 500 (`DEF_E_PAYEE_FUSD`) | 2,500 | as above | 2,500 (`MAX_E_PAYEE_FUSD`) | Live |
| Everyday swap and liquidity-removal notional. Bucket 3 `eSwap` | 500 (`DEF_E_SWAP_FUSD`) | 2,500 | as above | 5,000 (`MAX_E_SWAP_FUSD`) | Local |
| Everyday swap loss against the 24-hour anchor. Bucket 4 `eLoss` | 10 (2% of `eSwap`, `E_LOSS_OF_SWAP_BPS = 200`) | 50 | Follows `eSwap`; no separate setting | 100 (2% of 5,000, derived) | Local |
| **Borrow limit** (any key): the most debt the account may carry after a borrow, all its debts together, each non-fUSD debt valued at `pHi` (the highest price Keel has recorded for it; fUSD at face). A borrow that would end above it is refused with `LimitExceeded(5)`. Field `eBorrowMaxUsd` of `Limits` (the ABI name is kept; it used to be the unused wallet-key stock) | **0** (`DEF_BORROW_LIMIT_FUSD`): borrowing is off until the owner switches it on | not a rolling bucket | Owner: lower at once with no signature; raise needs the Approver key and waits 48 hours (cancellable), like every raise. **Nobody can change the default** (`KeelParams` is constants; `MAX_DEFAULT_BORROW_LIMIT_FUSD = 0`). A recovery-sheet move is refused while the account has any debt (repay first), never carries debt, and changes no limit of either account. `KeelAccountsExt._borrowLimit` | 1,000,000 per account (`MAX_BORROW_LIMIT_FUSD`) | Deployed; borrowing not exercised live (raise requested and cancelled live) |
| All outflows by any key, held items counted when queued. Bucket 8 `total` | 25,000 (`DEF_DAILY_TOTAL_FUSD`) | not tracked | as above | 250,000 (`MAX_DAILY_TOTAL_FUSD`) | Live |

Tests: `policy.e_new_100_day_500_month`, `policy.e_payee_500_day_2500_month`, `policy.total_25000_counts_held_at_queue`, `policy.lower_instant_raise_48h`, `policy.raise_above_hard_max_refused`, `policy.lowering_voids_pending_raise`, `params.default_limits_within_maxima`. Borrow limit: `accounts.borrow_limit_default_0_refuses_every_borrow`, `accounts.borrow_limit_raise_held_48h_cancellable_then_enforced`, `accounts.borrow_limit_lowering_instant_voids_pending_raise`, `accounts.borrow_limit_counts_volatile_debt_at_pHi`, `accounts.sheet_move_refreshes_attribution`, `model.fixed.borrow_limit_default_0_raise_held_48h`.

## 2. Limits that are constants

Nobody can change these; they are fixed in the deployed bytecode.

| What | Value | Constant | Status |
|---|---|---|---|
| Instant allowance of the Approver key to non-payees (new addresses, unsaved withdrawals, and the loss of strong-key swaps and adds). Above it, a send is held. Bucket 6 `qStranger` | 1,000 a day | `Q_STRANGER_PER_DAY_FUSD` | Live (sends); Local (swap and add loss) |
| Approver-key sends to one payee in its first 7 days after activation. Bucket 7 `payeeRamp` | 2,000 a day per payee | `PAYEE_RAMP_PER_DAY_FUSD` | Live |
| Held send or withdrawal: wait before it can run | 24 hours | `HOLD_OUTFLOW` | Live |
| Held outflow: it expires if not run this long after it is ready; the escrow then returns to the owner | 7 days after ready | `HOLD_OUTFLOW_EXPIRY` | Live |
| Held outflows pending at once, per account | 8 | `KeelPolicy.MAX_PENDING_OUTFLOWS` | Live |
| Cancels of held items by the wallet key | 3 per rolling 30 days (the Approver key has no quota) | `E_CANCELS_PER_30D`, `KeelPolicy.useECancel` | Live |
| A saved payee becomes usable | 24 hours after it is saved | `HOLD_PAYEE` | Live |
| Payee ramp period | 7 days after activation | `PAYEE_RAMP` | Live |
| Raising any limit | held 48 hours | `HOLD_RAISE` | Live |
| Setting a safe account after `open` | instant only inside `open`; later held 72 hours when none was set (`SAFE_FIRST_DELAY`), 14 days when replacing one (`HOLD_SAFE`) | | Live |
| Recovery sheet uses; freeze after a sheet move | 8 uses; 72 hours | `SHEET_USES`, `SHEET_FREEZE` | Live (move tested locally only) |
| An unclaimed claimable or pay link returns to its sender after | 30 days | `ClaimDesk.CLAIM_LIFETIME` | Live |
| A pay link is claimed in two steps: commit, then reveal in a later block | at least 1 block apart | `ClaimDesk.commit`, `reveal` | Live |
| Dust and seed amounts | 1,000 base units per market seeded to the dead address; 1,000 pool units burned at the first mint | `SEED_UNITS`, `MIN_LP_BURN` | Live (markets); Local (pools) |
| Reserve seed at deployment | 2,000 fUSD, a deployment-script constant (no contract checks it) | `scripts/deploy/index.js`, D63 | Live |

## 3. Sessions, windows and signing deadlines

| What | Value | Who can change it | Source | Status |
|---|---|---|---|---|
| Longest session one `START SESSION` can start | 17,280 blocks (about 6.9 hours at 1.433 seconds a block) | Nobody | `MAX_SESSION_BLOCKS`; `KeelAccounts.startSession` | Live |
| How far ahead a signed Approver text may set its deadline | 2,520 blocks (about 1 hour) | Nobody | `MAX_DEADLINE_AHEAD` | Live |
| Default chain login window | 15,000 blocks, 120 transactions, 12 QOR of fee cap | The user, per login, within the bounds below | `sdk/keel/session/provider.js` `WINDOW_DEFAULTS` | Live |
| Largest window the Approver will sign | 17,280 blocks, 200 transactions, 20 QOR | Nobody (code in the Approver) | `WINDOW_BOUNDS`; `unit.approver_refuses_window_over_bounds` | Live |
| Approver locks after being idle | 5 minutes | Nobody | `unit.approver_idle_lock_5min` | Live |
| Longest signed text | 1,024 bytes | Nobody | `MAX_TEXT_BYTES` | Live |

## 4. Pool guards (swaps and liquidity)

All **Local**: tested locally and deployed in `diana-m4`; a swap (approved in the Approver), add and remove were run live (`docs/LIVE_APP_RUN.md` steps 20 to 22), and a small wallet-key swap inside the Thief view (step 25); a zap was not.

| Guard | Value | Who can change it | Constant |
|---|---|---|---|
| Everyday swap: spot price must be within | 0.5% of the oracle price | Nobody | `E_BAND_BPS` |
| Everyday swap: fill must be at least | 99% of the 24-hour anchor output, net of the fee | Nobody | `E_FILL_BPS` |
| Everyday swap: size at most | 2% of the input-side reserve | Nobody | `E_MAX_DEPTH_BPS` |
| Approver-key swap: size at most | 10% of the input-side reserve | Nobody | `Q_MAX_DEPTH_BPS` |
| Everyday liquidity removal: spot within the 24-hour range widened by | 1% | Nobody | `E_LP_BAND_BPS` |
| Oracle: time-weighted average window; warm-up of a new pool before everyday swaps | 30 minutes | Nobody | `TWAP_WINDOW` |
| Oracle price speed limit | at most 10% per 30 minutes towards the average | Nobody | `SPEED_LIMIT_BPS` |
| Swap fee | 0.30% (0.25% stays in the pool, 0.05% to the reserve) | Nobody (a constant in `KeelParams`; the former admin proposal was deleted) | `KeelParams.poolParams`: `feeBps 30`, `protocolFeeBps 5` |

## 5. Parameters (`KeelParams`): fixed in code

Nobody can change these. `KeelParams` holds every value as a constant (no storage, no setter, no pause, no brake); the admin quorum and the price brake were deleted (`docs/FORMAL_SAFETY.md` C6), and the deployment ends with `KeelLedger.seal()`, after which the deployer has no power either (C10). After sealing, no address has special powers; parameters cannot be changed; a mistake in them cannot be corrected either. Tests: `params.launch_values_table`, `params.no_function_can_change_anything (ABI and bytecode)`, `params.fixed_values_inside_the_deleted_setters_bounds` (every value still sits inside the bounds the deleted setters enforced).

| Parameter | Value | Bound the deleted setters enforced (still satisfied) |
|---|---|---|
| fUSD borrow rate at the kink (R1), utilisation kink (U*), steep slope (R2), reserve share | 6%, 80%, 100%, 10% | R1 at most 10%; U* between 50% and 95%; R2 at most 300%; reserve share at most 20% |
| fETH and fBTC: R1, U*, R2, reserve share | 4%, 70%, 150%, 10% | same bounds |
| WQOR: R1, U*, R2, reserve share | 4%, 60%, 200%, 10% | same bounds |
| Collateral factor / liquidation threshold: fUSD | 80% / 85% | at most 80% / 85% |
| Collateral factor / liquidation threshold: fETH, fBTC | 50% / 60% | at most 60% / 70%; threshold at least 8 points above the factor |
| Collateral factor / liquidation threshold: WQOR | 40% / 50% | same |
| Collateral ceiling (share of the pool's depth), fETH and fBTC / WQOR | 5% / 2.5% | at most 10% |
| Borrow utilisation cap | 85% fUSD, 75% others | at most 95% |
| Cash buffer after a borrow | 30% | at least 10% |
| Liquidity-pool collateral factor / threshold | 60% / 70% | at most 70% / 80% |
| Swap fee / protocol share | 30 / 5 Bps | fee 5 to 100 Bps, share at most a third |
| Default wallet-key limits for new accounts | section 1 | the hard maxima in section 1 (default borrow limit 0) |
| Pause, brake | none: deleted | (there is nothing to bound) |

Rates, collateral factors and ceilings apply to borrowing, which is built and tested locally (README status table). In `diana-m4` borrowing is deployed, but the default borrow limit is 0 and no loan was taken on Diana.

## 6. Designed, constants present in code

These constants are in `KeelConstants`. `KeelCredit` reads the liquidation ones (built and tested locally); `Guardians` is not built. (`PriceBrake` and `AdminQuorum` were deleted with their constants, `docs/FORMAL_SAFETY.md` C6; the `Tripwire` earlier, C3, C9.)

| What | Value | Constant |
|---|---|---|
| Liquidation closes a position only to health | 1.10 | `LIQ_TARGET_BPS` |
| At most this share of the collateral seized per liquidation call | 25% (the limit lifts below 100 fUSD of remaining collateral) | `LIQ_MAX_SEIZE_BPS`, `SMALL_DEBT_FULL_FUSD` |
| An unhealthy position must stay unhealthy this long after first noted | 30 minutes | `LIQ_FLAG_DELAY` |
| Liquidation discount | 2% to 10% | `LIQ_MIN_DISCOUNT_BPS`, `LIQ_MAX_DISCOUNT_BPS` |
| Keeper fee for a pool-sale liquidation | 1% of the repayment, at least 0.50 fUSD | `KEEPER_FEE_BPS`, `KEEPER_FEE_MIN_CENTS` |
| Smallest debt | 50 fUSD (or zero) | `MIN_DEBT_FUSD` |
| Guardians: set size; change hold; recovery hold (with k guardians); lost-key hold (with one guardian / alone); key adoption (old key / guardians); freeze length and cooldown | 2 to 7 guardians with k at least 2; 72 hours; 7 days; 72 hours / 14 days; 72 hours / 7 days; 72 hours and 30 days per guardian | `GUARDIANS_MIN_K`, `GUARDIANS_MAX_N`, `HOLD_GUARDIANS`, `HOLD_RECOVERY_G`, `HOLD_LOST_KEY_G`, `HOLD_LOST_KEY_ALONE`, `HOLD_ADOPT_OLD`, `HOLD_ADOPT_G`, `GUARDIAN_FREEZE`, `GUARDIAN_FREEZE_COOLDOWN` |

## 7. How the 110 and 1,110 come from these numbers

- Wallet key, logged in: `eNew` 100 + `eLoss` 10 = 110 a day, and 5 times that over 30 days (550). The saved-payee limit adds 500 a day only if one of the owner's own payees colludes.
- Both keys, in the first 24 hours: 100 + 10 + `qStranger` 1,000 = 1,110. A price manipulation already held over 24 hours adds the wallet key's own 500 of everyday buys: 1,600.
- If an owner raises a limit, the matching bound rises with it. The bounds in the README are for the defaults.
- Borrowing: with the borrow limit at its default of 0, nothing can be borrowed, so 1,110 / 1,600 hold with borrowing deployed. An owner who sets a borrow limit L adds the measured exposure of `docs/MODEL_FINDINGS.md` F10 (no formula: it grows with L and with the size of a held price move).
