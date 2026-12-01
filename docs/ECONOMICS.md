# Economics: where earnings come from, and what the rules cost

Short version. Savers earn only when borrowers pay interest or traders pay swap fees. Swap fees exist on `diana-m4` (pools are deployed and a swap and liquidity add ran live), but nobody has borrowed there, so **the balance on Diana earns no borrower interest today.** The figures below are model results under stated assumptions, not promises, and no yield is fixed. Where a part is deployed but was not exercised on the chain it is labelled so.

Sources: `docs/MODEL_FINDINGS.md` (every number about thieves, savers and borrowers), `docs/ARCHITECTURE.md` section 5.2 and 8, `contracts/app/KeelParams.sol`, `docs/LIVE_DEPLOYMENT.md`.

## 1. Where earnings come from

| Source | Who pays | Who gets it | Status today |
|---|---|---|---|
| Borrower interest | Borrowers, at a rate that rises with how much of the pool is lent | Savers (and, through the pool, liquidity providers), after a share to the reserve | Deployed in `diana-m4` (`KeelCredit`), tested locally, **not exercised live**: every account's borrow limit starts at 0 and no loan was taken. The interest rate on savings is therefore 0 on Diana today |
| Swap fees | Traders | Liquidity providers (0.25% of each swap stays in the pool) and the reserve (0.05%) | Deployed in `diana-m4`; tested locally (`pools.fee_split_25_lp_5_reserve`). Swaps ran live; fee income over time was not observed |
| Interest on pool-held balances | Borrowers | Liquidity providers: a pool's reserves are ledger balances, so they earn the lenders' interest too | Built locally (`pools.lp_reserves_are_ledger_shares_and_earn_interest`); the interest part needs borrowing |

The design names no other source of earnings: no token emissions and no subsidy.

**The rate rule** (`docs/ARCHITECTURE.md` section 5.2; launch values in `KeelParams`, test `params.launch_values_table`). With utilisation U = debt / (cash + debt) and the fUSD launch values R1 = 6%, kink U* = 80%, R2 = 100%, reserve share 10%:

- below the kink, the borrow rate is R1 x U / U*; above it, R1 + R2 x (U - U*) / (1 - U*);
- savers receive the borrow rate x U x (1 - reserve share).

One worked case, checked by the model test `model.rates_fusd_u60_2_43`: at U = 60% the borrow rate is 4.50% and savers receive 2.43%. That is a point on a curve, not a forecast. At U = 0, which is the deployed state, savers receive 0.

## 2. What liquidity providers might earn (model, not a promise)

`docs/MODEL_FINDINGS.md` section 4: **11.28%** a year at 20,000 fUSD of daily volume on a pool 90,000 a side. Of that, 10.06% is swap fees valued at the pool's own price and 1.22% is interest. The design had assumed 11.38%; the model corrects it for two reasons: LPs keep 0.25% of the input but sells are worth about 0.8% less than their fUSD leg at the pool's price, and the design's 10% fETH utilisation is unreachable because the fETH debt ceiling is 1.5 fETH. The figure scales with volume. At zero volume the fee part is zero. It is also shown at 11.30% if the unreachable fETH debt is injected. Model test: `model.lp_yield_11_38` (the title keeps the old number; the assertions check 11.28%).

The figure is fees plus interest. It does not subtract impermanent loss, which `docs/MODEL_FINDINGS.md` (F6, F8) describes as a real loss on a pool deposit when the price moves.

## 3. Savers' maximum loss

Lenders can lose money. When a borrower's collateral is crashed by a manipulator and liquidation cannot cover the debt, the shortfall is taken first from a reserve (seeded with 2,000 fUSD at deployment, a deployment-script constant) and then shared pro rata among savers.

**The figure the app is designed to show** is "the live figure": the sum over each volatile asset of the larger of its collateral ceiling and the debt attributed to it, minus the reserve (`docs/MODEL_FINDINGS.md` F3). At the example depths (pools of 30 fETH / 90,000 fUSD and 45,000 for WQOR) it is **8,125 fUSD** (4,500 + 4,500 + 1,125 - 2,000; model test `model.stated_max_loss_8125`). Three properties:

- the ceiling follows measured depth and price downwards at once, and upwards by at most x1.25 per 7 days, so deepening a pool for a day does not raise it much;
- the figure never understates debt already outstanding, so it does not fall while debt it covers is outstanding;
- under the original rules savers lost 5,853 against a stated 2,500. Under the current rules the worst case is within the stated figure at borrow time: deepened for 1 day, ceiling 4,500, stated 2,500, savers' worst loss 1,955; for 8 days, 4,615 / 2,615 / 2,056; for 22 days, 7,211 / 5,211 / 4,311 (`model.fixed.f3_deepen_drain_within_stated_max_loss`).

A patient attacker can still raise the stated figure by 25% a week by deepening a pool; it is shown live and is a true bound. Bad debt was 0 in all 42 pump-and-borrow cases tried, and every attacker lost money (best case -111) (`model.fixed.f1_pump_and_borrow_no_bad_debt`).

All of this is **Model only**. `KeelCredit` is deployed in `diana-m4` but no loan was taken, so nothing in this section has run on a chain.

## 4. Borrowers' loss in a crash (model; computed before the price brake was deleted)

Copied from `docs/MODEL_FINDINGS.md` section 3. A borrower at health 2.0 with 5 fETH and debt of 3,857 fUSD, in a pool of 30 / 90,000. The whale holds the crash; keepers liquidate by selling into the pool (the former "mode B", now the only liquidation path). The loss is at the restored price (P0 = 3,000).

| Crash (fETH sold by the whale) | Price drop | Hold needed | Borrower's loss | fETH sold | Health after the first slice |
|---|---|---|---|---|---|
| 13.5 | 52% | 3.9 h | 924 | 0.575 | 1.126 |
| 15 | 56% | 4.3 h | 1,683 | 0.984 | 1.141 |
| 18 | 61% | 5.0 h | 3,610 | 1.914 | 1.005 (25% cap binds) |
| 24 | 69% | 6.2 h | 8,596 | 4.003 | 0.713 |
| 30 | 75% | 7.3 h | 11,581 | 5 (all) | 0.540 |
| 45 | 84% | 9.6 h | 12,790 | 5 (all) | 0.315 |

Plain statement: a whale able to hold the pool crashed for hours can make a borrower lose up to the whole collateral. The loss is about 900 at the smallest crash that liquidates and rises with the crash size. The price brake that used to delay the first sale was deleted (`docs/FORMAL_SAFETY.md` C6), so the first sale now comes after the automatic 30-minute flag; the table above was computed before that deletion and has not been re-derived since. No mechanism removes this loss; it is inherent, and it is published instead.

Source: `model.fixed.f4_borrower_loss_table`. The test prints the table and asserts only that the loss never exceeds the collateral and that health after the first slice at the smallest liquidating crash is between 1.10 and 1.15; the other rows are the logged model output. Not exercised on a chain.

## 5. What the rules cost honest users

Every rule that stops a thief also costs an honest user something. These are the costs, with the same sources.

| Cost | Detail | Source and status |
|---|---|---|
| More approvals | Adding liquidity needs one Approver approval. Borrowing and collateral toggles will need one (the "borrow 250 with the wallet key" line of the original design is gone). Anything that leaves Keel to a new address needs the Approver | `docs/MODEL_FINDINGS.md` F6, F7; `accounts.lp_add_wallet_key_refused` (Local). Borrowing: Designed |
| Everyday swaps refused in trending markets | Everyday swaps are checked against a 24-hour anchor. In the model's 30-day run (a 40 fUSD buy and a 40 fUSD sell every 6 hours), refusals were: flat, buys 24%, sells 28%; +30% a month, buys 70%, sells 19%; -30% a month, buys 28%, sells 94%. A larger swap needs the Approver key and then falls under that key's own allowance (see the next two rows and `docs/LIMITS.md`) | `docs/MODEL_FINDINGS.md` F5; model test `model.fixed.trending_refusal_v2` logs these rates and asserts only that each is between 0 and 1. Local/Model |
| A seven-day anchor for everyday swaps was tried and rejected | It raised buy refusals to 95-97% in a +10-30% monthly trend | `docs/MODEL_FINDINGS.md` F5 |
| Record-price valuation | After a genuine fall below the all-time peak, the wallet key's daily sends and sells of fETH buy fewer fETH, because each fETH counts at the peak price. The Approver key is unaffected | F5; `accounts.nonfusd_outflow_valued_at_pHi` (Local) |
| Large liquidity adds are refused when their loss to the listing floor or peak is over 1,000 | Example in the model: after the price has doubled since listing, about 4.3% of the deposit counts, so deposits above about 23,000 fUSD hit the allowance. In the model these wait 24 hours; **in the merged contract code they are refused** (`LimitExceeded`) rather than held, and the owner can retry the next day or split | F8 and the NatSpec of `contracts/app/KeelAccountsExt.sol` ("There is no held swap"); `accounts.lp_add_strong_loss_counts_stranger` (Local) |
| Strong-key swaps above about 1,000 divided by the price move since the listing extreme | After a 30% move that is about 3,333 fUSD. Small swaps (40 fUSD) were held 0 times in the model's 30-day runs. Same difference as above: the code refuses rather than holds | F9; `accounts.swap_eq_anchor_loss_counts_stranger` (Local) |
| Borrowing capacity grows at most 25% a week when real liquidity grows | | F3; Designed |
| Large sends to new people wait 24 hours (above 1,000 a day with the Approver key) | The whole send is held with its money escrowed (it keeps earning when earning exists) and can be cancelled | `docs/DECISIONS.md` D9; `e2e.real.big_send_to_new_person_is_held_24h_then_executes`; held send on Diana in `docs/LIVE_APP_RUN.md` run 1 step 11. Live |
| Raising a limit waits 48 hours; a new payee is usable after 24 hours | | `docs/LIMITS.md`. Live |
| Network fees | 0.003 to 0.054 QOR per action, about 0.03 on average, measured on Diana. One test QOR is about 25 to 30 actions after a one-off registration (about 0.06 to 0.09 QOR) and window (about 0.04 to 0.06 QOR) fee. A whole scripted story, registration and login included, cost one user 0.464 QOR | `docs/LIVE_DEPLOYMENT.md` ("Gas and session budget"), `docs/LIVE_APP_RUN.md`. Live, testnet prices |
| Keeper dependence | Deposits are credited by a keeper script our team runs. If it stops, deposits stay "waiting" | `docs/LIVE_APP_RUN.md`, "Still rough". Live |

## 6. What is not claimed here

- No fixed yield, and no yield at all in the deployed system.
- The 11.28% is a model figure at an assumed volume.
- The model's numbers are results of the reference model on the stated assumptions (pool depth 30 fETH / 90,000 fUSD, default limits). Different depths give different figures.
- Test fUSD has no value. Nothing here has run on mainnet.
