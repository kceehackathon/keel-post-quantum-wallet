"use strict";
/**
 * Keel reference model: a CommonJS, BigInt-only model of ARCHITECTURE A5-A8 and A6.3, used as the
 * independent oracle for differential tests of the Solidity contracts and as the evidence for the project's figures.
 *
 *   const { Keel } = require("./model");
 *   const k = new Keel();                       // cfg: { lpNotionalPrice: "max"|"spot"|"pO", ... }
 *   k.addMarket("fUSD"); k.addMarket("fETH");   // launch parameters of A9 (DEFAULT_MARKETS), overridable
 *   k.listPool(1);                              // pool 0 = fETH/fUSD
 *   const r = k.apply({ type: "send", account: "ada", by: "E", to: "bola", asset: 0, amount: 10n ** 18n });
 *   // r = { ok: true, result, events } or { ok: false, error: "LimitExceeded", args: [1] } (state unchanged)
 *
 * Units: amounts are bigint base units of the asset (all launch assets 18 decimals in the model); prices are Wad
 * (fUSD base units per X base unit x 1e18); health is bps (10_000 = 1.00); time is seconds, blocks are numbers.
 * Error names are the custom errors of contracts/app/interfaces/KeelErrors.sol.
 *
 * ---- Action schema (model.apply) ------------------------------------------------------------------------------
 * Every action is a plain object { type, ...fields }. `by` is the presented authority: "E" (wallet key inside a
 * session; the model checks O, F, S), "EQ" (strong-key signature assumed valid; the model checks O and F), "M"
 * (msg.sender only, no session), or absent for ANY. Signatures, nonces and rendering are outside the model.
 *
 *  time / genesis (no authority; for setting up worlds):
 *   advance        { seconds, blocks? }            blocks default ceil(seconds / 1.433), at least 1
 *   mint           { to, asset, amount }            tokens appear at an outside address
 *   open           { account, safe?, sheetTip? }    KeelAccounts.open; a safe account given here is set instantly (it must have accepted the account)
 *   acceptAsSafe   { safe, account, on? }           sent by the safe account itself: accept (or stop accepting) the account
 *   listPool       { asset, cfg? }                  -> pool id
 *   seedReserve    { from, asset, amount }          deployer seeds a reserve (D63)
 *   setParam       { asset, key, value }            world configuration only (another deployment's fixed value); the
 *   setPoolParam   { pool, key, value }            contracts have no setter and no pause (KeelParams is constants)
 *  permissionless (ANY):
 *   deposit        { account, asset, amount, from? }  flush of a deposit box; auto-repay if set
 *   poke / fold    { pool }
 *   execute        { heldId }
 *   noteUnhealthy  { account }                      -> bool
 *   liquidate      { caller, account, debtAsset, coll: { id, isPool }, mode?: "B", maxRepay? }  pool sale only
 *                  (mode A and liquidator mode were deleted, FORMAL_SAFETY C2); returns { r, q, dBps, repaid, proceeds?, fee?, hAfter }
 *   socialise      { account, asset }               -> { total, fromReserve, socialised }
 *   claim          { claimer, claimId }             claimable, only by the named recipient
 *   commitLink     { claimer, linkId } ; revealLink { claimer, linkId, secret }  (reveal in a later block)
 *  account actions:
 *   startSession   { account, untilBlock }  EQ      endSession { account } M
 *   freeze         { account }  M                   unfreeze   { account } EQ
 *   send           { account, by, to, asset, amount, dest: "NEW"|"SAVED_PAYEE" }  -> { delivered | claimId | held }
 *   withdraw       { account, by, to, asset, amount, dest }                        -> { withdrawn | held }
 *   createLink     { account, by, asset, amount, secret }                          -> { linkId }
 *   cancelClaimable{ account, claimId }  M
 *   swap           { account, by, pool, buyX, amountIn, minOut? }  -> { amountOut, notionalUsd, anchorLossUsd }
 *   addLiquidity   { account, by, pool, maxX, maxU, minLP? }       -> { lp, amountX, amountU, notionalUsd }
 *   removeLiquidity{ account, by, pool, lp, minX?, minU? }         -> { amountX, amountU, notionalUsd }
 *   borrow         { account, by, asset, amount }
 *   repay          { account, asset, amount }  M
 *   setCollateral  { account, by, asset | pool, on }
 *   savePayee      { account, payee }  EQ (active 24 h later, 7-day ramp)   removePayee { account, payee } M
 *   setLimits      { account, by, limits: { eNew?, ePayee?, eSwap?, eBorrowMax?, dailyTotal? } }  lower: M, raise: EQ+48 h
 *   setAutoRepay   { account, on }                 E
 *   cancel         { account, heldId, by }          E uses one of 3 cancels per 30 days
 *   setSafeAccount { account, safe, sheetTip }  EQ  held 72 h if none set, 14 days if set (cfg.safeRule "d28": instant while unset)
 *   sheetMove      { account, preimage }        W   next preimage of the sheet chain: balances and pool units (never debt or collateral switches) to the safe account, refused while the account has debt; frozen 72 h
 *
 * Views (no writes): k.mk(a), k.rates(a), k.supplyOf(h, a), k.debtOf(h, a), k.oracle(p), k.health(h),
 * k.exitV / exitC / exitVLP, k.ceilingUsd(a), k.debtCeilingX(a), k.statedMaxLoss(a), k.allowances(h), k.lpValue.
 * k.exec(action) runs an action without the rollback snapshot (only for steps that cannot be refused).
 *
 * ---- Readings of ambiguous rules (each is a single place in the code) -------------------------------------------
 *  A1 U cap on "projected cash": U_after = (debt + amount) / (cash - amount + debt + amount); buffer
 *     cash - amount >= 30% of pool-owned supply; each borrow call is checked alone (credit.js borrow step 8).
 *  A2 Swap band "pre-trade spot": the spot just before this swap (not the block's first spot).
 *  A3 X-leg value of a liquidity change for the eSwap bucket: max(spot, pO, high24) (D10's rule), configurable.
 *  A4 Liquidation seize amount: collateral worth r(1+d) at pO (marginal); mode B pays the keeper fee first, then
 *     repays min(r, proceeds - fee) (all proceeds under the dust rule); X1-collateral-for-X2-debt is not modelled.
 *  A5 (deleted: the price brake and its budget no longer exist)
 *  A6 Socialise needs every *enabled* collateral balance to be zero; other balances of the same account (including
 *     the borrowed fUSD itself) are not used (A8.6 as written).
 *  A7 Swap protocol fee: the 0.05% is taken as the share difference ceil(in) - ceil(in - fee); the reserve is credited
 *     at most the value of those shares, so I1 and I5 hold exactly.
 *  A8 First LP mint: sqrt(x * y) units, 1,000 to DEAD.
 *  A9 Ceiling usage is a global sum of per-account snapshots (debt value at the borrow reference), attributed to every
 *     enabled volatile collateral, refreshed only when the account is touched.
 *  A10 Reserve is a junior claim: interest and swap fees add to it with no tokens arriving (token check: balanceOf >=
 *     cash); solvency I1 counts it after the suppliers; socialise consumes it first.
 *  A11 Safe account (revised rule): instant only at open(); afterwards SET_SAFE is held 72 h when unset, 14 days when set.
 *     The sheet hash is sha256 standing in for keccak256("KEEL/SHEET/v1" || account || preimage).
 *
 * ---- Rule versions (cfg.rules) -------------------------------------------------------------------------------
 *  "v1" (default): ARCHITECTURE as written. "v2": the fixes of docs/MODEL_FINDINGS.md - pHi valuation with the
 *  listing peak, fee-inclusive strong-key loss against the listing floor/peak (cfg.eqAnchor "7d" for the 7-day
 *  extremes instead), strong-key swaps/adds beyond qStranger held 24 h (kinds SWAP, ADD_LIQUIDITY), wallet key may
 *  not add liquidity, borrow or toggle collateral, ceilings from kMin7d/low7d with a x1.25-per-7-days ratchet, and
 *  a live stated maximum loss.
 */
const math = require("./math");
const buckets = require("./buckets");
const { Keel, DEFAULT_MARKETS, BLOCK_TIME } = require("./keel");
const world = require("./world");

module.exports = { Keel, DEFAULT_MARKETS, BLOCK_TIME, math, buckets, world };
