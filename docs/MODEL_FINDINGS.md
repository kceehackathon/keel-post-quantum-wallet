# Model findings and the rule changes that make the published bounds true

> **History note (2026-11-30).** This file was written while the price brake, the admin quorum and liquidator mode (mode A) still existed. They were later deleted (`docs/FORMAL_SAFETY.md` C2, C6). Sentences below that mention them describe the model at the time; the model was changed in the same commits, but the figures in this file were not all re-derived. Current limits: `docs/LIMITS.md`. The both-keys figure with borrowing (F10) is a measured table, not a bound; see FORMAL_SAFETY T4.

The reference model (`model/`) found nine holes in the rules of `docs/ARCHITECTURE.md`. This file gives, for each hole, the smallest rule change that closes it, and the model's worst case before and after. The old rules are `rules: "v1"` in the model and the new ones are `rules: "v2"`. Both stay runnable. The old-rule tests (`test/model/thief.adv.test.js`, `credit.adv.test.js`) remain as the evidence of each hole. The new-rule tests are in `test/model/fixed.test.js`, named `model.fixed.*`.

Every figure below comes from the model's own worst-case search:
- the price paths: no manipulation; a push held until the oracle follows but less than 24 h; held more than 24 h; held more than 7 days;
- every extraction path, then the best path of each limit group combined;
- the whale trades only through Keel, with sybil accounts.

"Taken" is the victim's loss at the pre-attack price after the whale restores it.

## 1. The bounds we may publish

All values are in fUSD. They are the default limits, at the design depths (fETH/fUSD 30 / 90,000).

| Who holds what | Bound (v2) | Old rules (v1) found | Proving test |
|---|---|---|---|
| Wallet key, logged out | **0** | 0 | `session_limits.json` replay (`model.scenario_files_replay`); contract tests `thief.loggedout.*` |
| Wallet key, logged in, normal market | **≤ 110 a day, ≤ 550 a 30 days** (model: 106.46; 532 in the worst 30-day window) | 106.46 | `model.fixed.f5_f6_f7_wallet_key_bounds`, `model.fixed.wallet_key_30_days_550` |
| … price manipulated, held < 24 h | **≤ 110 a day** (model: 100) | 401 (liquidity add), 3,931 (borrow + liquidation) | `model.fixed.f5_f6_f7_wallet_key_bounds` |
| … price manipulated, held > 24 h, any length | **≤ 600 a day, ≤ 3,000 a 30 days** (model: 550 at ×10) | 5,559 a day (×0.1 crash) | `model.fixed.f5_f6_f7_wallet_key_bounds` |
| Both keys, first 24 h `[t0, t0+24 h)`, normal or manipulated < 24 h, with or without a safe account | **≤ 1,110** (model: 1,106.46) | 1,167 (churn), 19,159 (strong-key liquidity add) | `model.fixed.f8_f9_both_keys_first_24h`, `model.fixed.both_keys_no_safe_account_v2` |
| Both keys, first 24 h, a manipulation already held > 24 h | **≤ 1,600** (100 + 1,000 + the wallet key's 500 of buys) (model: 1,551 at ×10) | 27,298 | `model.fixed.f8_f9_both_keys_first_24h` |
| Both keys, first 24 h, the owner never raised the borrow limit (the default), borrow-and-liquidate plays included | **≤ 1,110** (≤ 1,600 pre-held) | 3,578 to 5,635 (contract), 8,125 (model, ×0.3) before the borrow limit | F10; `model.fixed.both_keys_borrow_then_move_never_raised_le_1110`; contract `accounts.thief_m3_both_keys_borrow_then_liquidation_*` |
| Both keys, first 24 h, the owner set borrow limit L | **1,110 plus the exposure of the borrowing the owner switched on**: the table in F10 (no formula; it grows with the crash depth) | | `model.fixed.both_keys_borrow_limit_table`; contract `accounts.thief_m3_both_keys_borrow_limit_*` |
| Savers' maximum loss | **the live figure shown**, Σ_X max(ceiling_X, debt attributed to X) − reserve. It is 8,125 at the example depths, can rise by at most ×1.25 per 7 days, and does not fall while debt it covers is outstanding | 5,853 lost against a stated 2,500 | `model.fixed.f3_deepen_drain_within_stated_max_loss`, `model.fixed.f1_pump_and_borrow_no_bad_debt`, `model.crash_table_ceiling5_cf50` |
| Honest borrower (health 2.0, 5 fETH, debt 3,857) | **the table in section 3** (loss rises with the crash, up to the whole collateral) | ≈906 was claimed as the figure | `model.fixed.f4_borrower_loss_table` |

## 2. Findings and rule changes

### F5. Wallet key, price held more than 24 h
**Attack.** A whale crashes the pool and holds it for more than a day, so the 24 h anchors follow. The stolen wallet key then sells the victim's fETH, or sends it, at the crashed price. Swaps are counted by their fUSD leg and sends at the crashed valuation, so ten times the counted value leaves.

**Old worst case.** 5,559 a day: a ×0.1 crash, an fETH send plus everyday sells.

**Rule change.**
- *KeelPools* keeps the highest and lowest pO since listing (`peak`, `floor`) and a 7-day anchor (8 daily buckets of min/max pO and min k: `low7d`, `high7d`, `kMin7d`).
- It exposes the conservative price `pHi = max(spot, pO, high24, high7d, peak)`.
- For a sale, `SwapResult.notionalUsd = max(fUSD out, X in × pHi)`. For a buy it stays the fUSD paid, since a buy can lose at most what it pays.
- *KeelAccounts* `valueUsd` values every non-fUSD outflow (send, claimable, link, withdrawal, any authority) at `pHi`.
- The everyday fill rule is unchanged: 24 h anchor, 99%.

**New worst case.**
- 100 a day for any manipulation held less than 24 h.
- 550 a day for one held longer (buys at a ×10 pump: the eSwap notional, lost). Sells and sends of fETH stay within 100 + 500 in value, whatever the crash.

**Cost to honest users.** After a genuine fall below the peak, the wallet key's daily sends and sells of fETH buy fewer fETH: each fETH counts at the peak price. The Approver key is unaffected.

The everyday refusal rates are unchanged from v1, because the everyday fill keeps the 24 h anchor:

| Trend | Buys refused | Sells refused |
|---|---|---|
| Flat, ±0.5% hourly noise | 24% | 28% |
| +30% a month | 70% | 19% |
| −30% a month | 28% | 94% |

A 7-day anchor on everyday fills was tried and rejected: it raised buy refusals to 95–97% in a +10–30% monthly trend.

### F6. Wallet key adds liquidity under a push held less than 24 h
**Attack.** The whale pushes the price and holds it until pO follows, which takes hours, not a day. The wallet key then adds the victim's balance as liquidity at the pushed price. When the whale reverses the push, the deposit's impermanent loss is the theft, and nothing counted it.

**Old worst case.** 401 a day with the X leg valued at max(spot, pO, high24). Unbounded with the X leg at spot.

**Rule change.** *KeelAccounts*: `addLiquidity` and `zapIn` with authority E revert `PhoneKeyRequired`. Removal by E stays (an exit), and its X leg counts against eSwap at `pHi`.

**New worst case.** 0 by this path (`lpAddE` refused in every search row).

**Cost to honest users.** Adding liquidity needs one Approver approval.

### F7. Wallet key borrows 250, then a crash liquidates the victim
**Attack.** The wallet key enables the victim's fETH as collateral and borrows 250, which health 2.00 allows. A crash held less than 24 h then makes the account liquidatable, and pool sales at the crashed price sell the victim's fETH to the whale.

**Old worst case.** 3,931 (2 fETH, ×0.05 crash held 15.8 h).

**Rule change.** *KeelAccounts*: `borrow` and `setCollateral` (on or off) with authority E revert `PhoneKeyRequired`. The wallet key may still `repay`, which needs only msg.sender. KeelPolicy's eBorrow stock becomes unused; the `eBorrowMax` limit field stays and should be shown as 0.

**New worst case.** 0 (`borrowRefusal = PhoneKeyRequired` in every case).

**Cost to honest users.** Borrowing and collateral toggles need one Approver approval. The design's "borrow 250 with the wallet key" line disappears.

### F8. Both keys: strong-key liquidity add counted nowhere
**Attack.** The same push as F6, but the thief adds the victim's whole balance with the Approver key. EQ adds were counted against no limit, so the whole deposit's impermanent loss is taken inside the first 24 h.

**Old worst case.** 19,159 (×0.05, held 15.8 h). 27,298 with a push pre-held more than 24 h.

**Rule change.**
- *KeelPools* `addLiquidity` returns `anchorLossUsd`: the deposit's impermanent loss if the price goes to either strong-key anchor q (the floor or the peak of pO since listing, widened by the 24 h extremes). With `a` = X in and `b` = fUSD in, the loss is `max_q (a·q + b − 2·sqrt(a·b·q))`.
- *KeelPolicy* charges it to **qStranger**, like the anchor loss of an EQ swap (D12).
- *KeelAccounts*: if it does not fit, the add is **held 24 h** (kind ADD_LIQUIDITY, both inputs escrowed, cancellable, expires 7 days after ready), exactly like a large send to a new person. Execution reruns the add under the STRONG rules.

**New worst case.** 1,100–1,106 in the first 24 h for every push held less than 24 h. With a push pre-held more than 24 h, ≤ 1,600 (see F9).

**Cost to honest users.** Liquidity adds whose loss to the listing floor or peak exceeds 1,000 wait 24 h. Example: after the price has doubled since listing, about 4.3% of the deposit counts, so deposits above about 23,000 fUSD wait.

### F9. Both keys: churn, because the counted loss excludes the fee
**Attack.** Strong-key swaps have no size cap, and the anchor loss counted against qStranger excluded the 0.30% fee. The thief round-trips the victim's balance in small chunks: each trip pays two fees but uses up allowance only for the buy leg's price impact.

**Old worst case.** 1,167 with no manipulation (churn 323 plus sends).

**Rule change.**
- *KeelPools*: `anchorLossUsd` becomes fee-inclusive, `max(0, amountIn at the anchor − out)` without netting the fee.
- For STRONG swaps the anchors are the floor and peak of pO since listing, widened by low24/high24.
- *KeelAccounts*: an EQ swap whose loss does not fit qStranger is **held 24 h** (kind SWAP, input escrowed, signed minOut kept, cancellable) instead of refused.

**New worst case.** Churn plus sends: 1,004. Both keys, normal market or any push held less than 24 h: 1,106.46.

With a manipulation pre-held more than 24 h: ≤ 1,600. The 1,000 of qStranger can no longer be beaten, but the wallet key's 500 of everyday buys at a pumped price is a real loss on top (100 + 1,000 + 500). This part cannot be removed without counting everyday buys against an all-time floor, which would refuse nearly every everyday buy after any rise. So 1,600 is the honest figure for this case.

An alternative, measuring strong-key swaps against the 24 h and 7-day extremes (`eqAnchor: "7d"`), is beaten by a manipulation pre-held more than 7 days (7,442 at ×0.5 and rising with the crash depth). It is not recommended.

**Cost to honest users.** A strong-key swap executes instantly while its loss against the listing floor or peak is at most 1,000 a day. After the price has moved d from that extreme, that is a swap of about 1,000 / d: 3,333 fUSD after a 30% move. Larger swaps wait 24 h. Small swaps are never held: in the 30-day trending runs, strong-key swaps of 40 fUSD were held 0 times.

### F10. Both keys: strong-key borrow, then a crash or pump and liquidation
**Attack.** Found by the contract search on the real M3 system (`test/app/accounts/thief_m3.test.js`), missed by this model's both-keys search, which had no strong-key borrow move. A strong-key borrow is instant. The thief enables the victim's collateral, borrows as much as health 1.00 and the ceilings allow, brings the account's health close to 1.00 (liquidity adds, strong-key swaps or a held send of the collateral, whose escrow is recoverable), and takes the stranger allowance. A whale then moves the price for less than 24 h and keepers liquidate the victim at the moved price. The borrowed money that leaves is capped by qStranger; the liquidation loss was counted against nothing.

**Old worst case.** Contract plays: 3,895.53 (S1: fUSD borrowed against fETH, crash ×0.5) and 3,577.70 (S2: fETH borrowed against fUSD, pump ×1.8); with the held-send shrink, 5,635.32 (S1). An earlier search gave 3,578–4,096. Model plays with no borrow limit: 5,405.51 (S1, ×0.5), 3,752.06 (S2, ×1.8), 8,124.72 (S1, ×0.3).

**Rule change.** A per-account **borrow limit**, the `eBorrowMaxUsd` field of `Limits`, default **0**, raised only like every other limit (Approver key, held 48 h, cancellable; a lowering is instant and voids pending raises). A borrow by any key is refused (`LimitExceeded(5)`) if the account's whole debt after it, debts valued at `pHi`, exceeds the limit. The admin cannot change the default (pinned at 0). The model applies it under rules v2 (`requireBorrowLimit`), and its both-keys search now has the group `eqBorrow` (moves `eqBorrowCrash`, `eqBorrowCrashHeld`, `eqBorrowPump`, `eqBorrowPumpHeld`).

**New worst case.** An account whose owner never raised the limit: nothing can be borrowed in the first 24 h (a raise queued at t0 is ready at t0 + 48 h), so the plays take nothing beyond the 1,110 (1,600 with a manipulation pre-held more than 24 h). Asserted always: `accounts.thief_m3_both_keys_borrow_then_liquidation_*`, `accounts.thief_m3_both_keys_first_24h_never_raised_*`, `model.fixed.both_keys_borrow_then_move_never_raised_le_1110`, and the both-keys search (`model.fixed.f8_f9_both_keys_first_24h`, which now includes `eqBorrow`).

An owner who has set a limit L has, in the first 24 h with both keys, the exposure below **on top of** nothing else changing (the plays include the stranger allowance; the wallet key's 100 + 10 are not in these figures). This is a measured table, not a formula: the loss grows with the depth of the crash, and at ×0.3 it is more than L.

Model (`model.fixed.both_keys_borrow_limit_table`; victim 20,000 fUSD + 10 fETH; worst of the two shrink variants, "held" = a held send of the collateral, "swap" = strong-key swaps out of it, then the held send):

| L | S1, crash ×0.5 | S2, pump ×1.8 | S1, crash ×0.3 |
|---|---|---|---|
| 500 | 1,515.31 | 1,286.88 | 1,715.89 |
| 1,000 | 2,047.64 | 1,579.28 | 2,449.48 |
| 5,000 (debt capped at 4,500 by the collateral ceiling) | 5,405.51 | 3,752.06 | 8,124.72 |

Contract, real M3 system (`accounts.thief_m3_both_keys_borrow_limit_*`; victim 20,000 fUSD + 10 fETH with 2 fETH in the pool and an honest payee; the thief borrows 99% of L; whale through Keel with sybils; keepers in mode B and a mode-A liquidator; worst of the two shrink variants; in brackets, the part lost in liquidations). These figures were measured while a mode-A liquidator also ran. Mode A and liquidator mode were later deleted (`docs/FORMAL_SAFETY.md` C2), the pool sale is the only liquidation, and the test now runs pool sales only; the figures below have not been updated for that:

| L | S1, crash ×0.5 | S2, pump ×1.8 | S1, crash ×0.3 |
|---|---|---|---|
| never raised (0) | 984.57 (0) | 986.88 (0) | — |
| 500 | 1,494.34 (510.10) | 1,271.50 (284.77) | 1,682.02 (709.20) |
| 1,000 | 2,020.37 (1,036.45) | 1,563.20 (576.67) | 2,408.73 (1,436.15) |
| 5,000 (debt 4,454.89 in S1, capped by the collateral ceiling; 4,200.22 in S2, the fETH debt ceiling) | 5,882.05 (4,898.44) | 3,551.76 (2,563.63) | 8,113.83 (7,143.79) |

The part outside liquidations (about 985) is the stranger allowance, which the 1,110 already counts. Read plainly: with both keys, an owner who set borrow limit L can lose, in the first 24 hours, the 1,110 plus roughly L in a crash to half the price, less in a pump of ×1.8, and more than L (about 1.4 to 1.6 × L in these runs) in a crash to 0.3 of the price. These are measured points, not a bound.

**Cost to honest users.** Borrowing needs one Approver approval to switch it on, then 48 hours. The recovery sheet moves no debt: a sheet move is refused while the account has debt, and it carries only balances and pool units (`accounts.sheet_move_refused_with_debt_moves_balances_only`).

### F3. Deepen, borrow, drain, crash
**Attack.** An attacker doubles the pool's depth for a day, so the depth-tied ceiling doubles. He borrows the doubled ceiling, removes his liquidity, and crashes the shallow pool. The stated maximum loss then fell back to 2,500 while 9,000 of debt was outstanding.

**Old worst case.** Savers lost 5,853 against a stated 2,500.

**Rule change**, all in *KeelCredit* (reading the KeelPools view):
- (a) The collateral ceiling uses the 7-day minimum depth and price: `raw_X = ceilingBps × sqrt(kMin7d × min(low7d, pO))`. The volatile-debt ceiling becomes `ceilingBps × sqrt(kMin7d / max(high7d, pO))`.
- (b) A ratchet: the effective ceiling follows `raw` down at once and up by at most ×1.25 per 7 days (`expWad(ln 1.25 × Δt / 7 d)`). It is updated on every pool poke and initialised at the pool's first mint.
- (c) The Earn screen's figure is `Σ_X max(effective ceiling_X, debt attributed to X) − reserve_fUSD`, so it never understates debt already outstanding.

**New worst case.**

| Deepened for | Ceiling at borrow | Stated at borrow | Savers' worst loss |
|---|---|---|---|
| 1 day | 4,500 | 2,500 | 1,955 |
| 8 days | 4,615 | 2,615 | 2,056 |
| 22 days | 7,211 | 5,211 | 4,311 |

After the drain the stated figure stays at the borrow-time value.

**Cost to honest users.** Borrowing capacity grows at most 25% a week when real liquidity grows.

### F1. Pump-and-borrow griefing
**Attack.** Sybils buy fETH to pump the pool, hold until pO follows, and borrow at the pumped exit value. The ceiling grew with sqrt(pO), to 13,500 at ×9, and a market maker's restore left bad debt.

**Old worst case.** Bad debt 4,849 (beyond the 2,000 reserve), at an attacker cost of about 144,000.

**Rule change.** The same as F3(a) and (b): the ceiling uses `low7d` and the ratchet, so a pump cannot raise it.

**New worst case.** Bad debt 0 in all 42 cases. Total borrowing never above 4,500. Every attacker still loses (best −111).

**Cost to honest users.** None beyond F3.

### F4. Honest borrower in a held crash (inherent)
**Attack.** A whale crashes the pool and holds it until the oracle follows, so a healthy borrower becomes liquidatable. The whale then buys the liquidated fETH back cheaply. Partial liquidation to 1.10 works as specified at the threshold (health after the first slice 1.126), but a deeper crash keeps the account below 1.00 and further slices follow.

**Decision.** No mechanism. Publish the table below. (At the time the brake delayed the first liquidation from 4.4 h to 15.9 h; the brake was deleted later, FORMAL_SAFETY C6.)

## 3. Borrower loss table (to publish)

Borrower at health 2.0, 5 fETH, debt 3,857, pool 30 / 90,000. The whale holds the crash; keepers sell in mode B. The loss is at the restored price (P0 = 3,000).

| Crash (fETH sold by the whale) | Price drop | Hold needed | Borrower's loss | fETH sold | Health after the first slice |
|---|---|---|---|---|---|
| 13.5 | 52% | 3.9 h | 924 | 0.575 | 1.126 |
| 15 | 56% | 4.3 h | 1,683 | 0.984 | 1.141 |
| 18 | 61% | 5.0 h | 3,610 | 1.914 | 1.005 (25% cap binds) |
| 24 | 69% | 6.2 h | 8,596 | 4.003 | 0.713 |
| 30 | 75% | 7.3 h | 11,581 | 5 (all) | 0.540 |
| 45 | 84% | 9.6 h | 12,790 | 5 (all) | 0.315 |

Plain statement: a whale able to hold the pool crashed for hours can make a borrower lose up to the whole collateral. The loss is about 900 at the smallest crash that liquidates and rises with the crash size. With the brake engaged the first sale is about 12 h later.

## 4. Corrected figures

- **LP yield**: 11.28% at 20,000 a day of volume on 90,000 a side (fees 10.06% at the pool's own price + interest 1.22%), not 11.38%. The fETH utilisation of 10% that the design assumed is unreachable (fETH debt ceiling 1.5 fETH).
- **Health with 1,500 against 2 fETH**: the model computes 2.2499…, displayed 2.24 when rounded down, not 2.25. The cause is pO landing a few wei under spot: the TWAP of a constant price (exp of ln) comes out slightly low. Either show the figure rounded to the nearest 0.01, or make the TWAP of a constant price exact.
- **Brake**: with 48 hourly buckets a sliding 48 h window can hold 12.25 h of braking. Use **49 buckets** (current hour + previous 48): the model's worst is then 12.00 h (`model.brake_budget_sliding_48h`).
- The reserve is a junior claim (token check `balanceOf ≥ cash`). No figure above changes under that reading.

## 5. What each contract must do (v2)

- **KeelPools:**
  - 7-day buckets (8 daily) and `low7d`, `high7d`, `kMin7d`;
  - `peak` and `floor` of pO since listing;
  - `pHi`;
  - fee-inclusive `anchorLossUsd`, with STRONG anchors `min(floor, low24)` / `max(peak, high24)`;
  - EVERYDAY fill unchanged (24 h);
  - sale notional `max(out, in × pHi)`;
  - `addLiquidity` returns the impermanent-loss `anchorLossUsd`, with notional `a × pHi + b`.
- **KeelAccounts:**
  - E `addLiquidity` / `zapIn` / `borrow` / `setCollateral` revert `PhoneKeyRequired`;
  - an EQ swap or add that exceeds qStranger is queued as a 24 h held item with its inputs escrowed;
  - `valueUsd` uses `pHi`;
  - safe account as revised (instant only at `open`).
- **KeelPolicy:** charges EQ add loss to qStranger. New held kinds SWAP and ADD_LIQUIDITY (outflow-like: 24 h, expiry 7 days after ready, cancel as row 10, refused while frozen).
- **KeelCredit:** ceilings from `kMin7d` / `low7d` / `high7d` with the ×1.25-per-7-days ratchet; `statedMaxLoss` = Σ max(ceiling, used) − reserve.
- ~~**PriceBrake:** 49 hourly buckets.~~ (PriceBrake was deleted, FORMAL_SAFETY C6.)

## 6. Runs recorded

Default grids run in `npm test`.

**Full grids** (`KEEL_MODEL_FULL=1 npx mocha test/model/fixed.test.js`, run once, about 3 h): every figure in sections 1–3 reproduced.
- Wallet key worst per category: 106.46 (normal) / 100 (< 24 h) / 550.24 (> 24 h) / 550.24 (> 7 days).
- Both keys, listing anchor: 1,106.46 / 1,100 / 1,550.24 / 1,550.24.
- Both keys, 7-day anchor alternative: > 7 days 27,367 (×0.1 crash).
- Churn plus sends: 1,004.31. Pump-and-borrow: bad debt 0.
- Borrower table: 33 crash sizes; the first liquidation is at 13.5 fETH (health after the first slice 1.126); the whole collateral is sold from 27 fETH.
- The both-keys test overran mocha's 1 h timeout after printing results that meet its assertions; the full-mode timeout is now 6 h.

**Fuzz**, seeded, invariants I1–I5, I7, I9, I15–I17 after every step:
- v1: 200,000 steps, seed 0x4b45454c, 110,240 accepted, 0 violations.
- v1 with whale-crash steps: seeds 1, 2, 3 at 20,000 steps each, 0 violations.
- v2: 50,000 steps, seed 0x4b45454c, with whale-crash steps: 31,393 accepted, 11 liquidations, 214 held items executed, 0 violations (9,621 s).

Reproduce with `node model/scenarios/run_fuzz.js <steps> <seed> <v1|v2>`.

## 7. Still open

- Both keys after a manipulation pre-held more than 24 h: 1,600, not 1,110 (F9).
- Both keys on an account whose owner switched borrowing on: 1,110 plus the F10 exposure, which grows with L and with the crash depth.
- The model still holds a strong-key swap or liquidity add that exceeds qStranger for 24 h (v2); the contracts refuse it (`LimitExceeded(6)`) instead. The model is the more permissive of the two here.
- A patient attacker can still raise the savers' stated maximum loss by 25% a week by deepening a pool. It is stated live, and it is a true bound.
- The borrower's loss in a deep crash is inherent (section 3).
