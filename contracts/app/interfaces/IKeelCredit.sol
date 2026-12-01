// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, Authority, CollateralRef, Health} from "./KeelTypes.sol";

/// @title IKeelCredit
/// @notice Borrowing and liquidation. Owns: ceiling usage per asset (collateral side and volatile-debt side),
///         each account's ceiling attribution snapshot, the liquidation "first noted unhealthy" timestamps.
///         Computes exit value, health and liquidation size with RiskLib (ARCHITECTURE section 8.5).
/// @dev Reads oracle values from KeelPools.oracle() and positions from KeelLedger. Calls KeelLedger.borrow /
///      repay / setCollateralBit / socialise and KeelPools.liquidationSale / liquidationUnwind / transferLP.
interface IKeelCredit {
    /// @notice A borrow executed.
    event Borrowed(address indexed account, AssetId asset, uint256 amount, Authority by, uint256 hCfBpsAfter);
    /// @notice A collateral flag changed.
    event CollateralSet(address indexed account, uint8 id, bool isPool, bool on);
    /// @notice An account was first noted unhealthy (H_LT < 1 at the liquidation reference).
    event UnhealthyNoted(address indexed account, uint64 at, uint256 hLtBps);
    /// @notice A liquidation slice executed.
    event Liquidated(
        address indexed account,
        address indexed liquidator,
        AssetId debt,
        uint8 collateralId,
        bool isPool,
        uint256 repaid,
        uint256 seized,
        uint256 hLtBpsAfter
    );

    // ------------------------------------------------------------------ KeelAccounts only
    /// @notice Borrow after all checks (ARCHITECTURE 8.5): E: eDebt + value <= eBorrowMax and H_CF after >= 2.00;
    ///         EQ: H_CF after >= 1.00; both: listed and borrowEnabled, calm market on every pool of the
    ///         account's enabled collateral and debt, collateral ceilings, volatile-debt ceiling, utilisation cap and
    ///         buffer on projected cash, debt after >= 50 fUSD equivalent.
    /// @custom:authority KeelAccounts only (after E or EQ)
    /// @param account borrower.
    /// @param asset asset.
    /// @param amount amount.
    /// @param by E or EQ.
    function borrow(address account, AssetId asset, uint256 amount, Authority by) external;

    /// @notice Enable or disable a collateral. Disabling requires H_CF after >= 2.00 (E) or >= 1.00 (EQ).
    /// @custom:authority KeelAccounts only (after E or EQ)
    /// @param account account.
    /// @param c collateral.
    /// @param on value.
    /// @param by E or EQ.
    function setCollateral(address account, CollateralRef calldata c, bool on, Authority by) external;

    /// @notice Require that `account` is healthy enough after a value-reducing action, and refresh its ceiling
    ///         attribution. No-op if the account has no debt.
    /// @custom:authority KeelAccounts only
    /// @param account account.
    /// @param minHCfBps 20,000 (E) or 10,000 (EQ).
    function requireHealthAfter(address account, uint256 minHCfBps) external;

    /// @notice Liquidate one slice (ARCHITECTURE 8.6). Eligible: H_LT < 1 at the liquidation reference, noted at
    ///         least 30 minutes ago and still < 1. Size: enough to reach
    ///         H_LT = 1.10 at the marginal oracle price of the seized slice, at most 25% of that collateral per
    ///         call, 100% if the debt is below 100 fUSD. The only mode is a pool sale: the seized collateral is sold
    ///         into the pool with minOut = quote x 0.97 and the proceeds repay the debt; the caller is paid 1% of the
    ///         repaid value, at least 0.50 fUSD. No account's balance ever repays another account's debt (the
    ///         repay-and-take mode and liquidator mode were deleted: FORMAL_SAFETY C2).
    /// @custom:authority KeelAccounts only
    /// @param liquidator msg.sender of KeelAccounts.liquidate.
    /// @param account borrower.
    /// @param debt debt asset.
    /// @param c collateral.
    /// @param maxRepay bound.
    /// @return repaid amount repaid.
    function liquidate(address liquidator, address account, AssetId debt, CollateralRef calldata c, uint256 maxRepay)
        external
        returns (uint256 repaid);

    /// @notice Repay with an agent swap's proceeds (M5): the swap was done by KeelAccounts in AGENT mode.
    /// @custom:authority KeelAccounts only
    /// @param account account.
    /// @param asset debt asset.
    /// @param amount amount.
    /// @return repaid amount repaid.
    function repayFor(address account, AssetId asset, uint256 amount) external returns (uint256 repaid);

    // ------------------------------------------------------------------ permissionless
    /// @notice Record that `account` is unhealthy now (H_LT < 1 at the liquidation reference), or clear the record
    ///         if it is healthy. Never reverts on either outcome.
    /// @custom:authority ANY
    /// @param account account.
    /// @return unhealthy true if H_LT < 1 now.
    function noteUnhealthy(address account) external returns (bool unhealthy);

    /// @notice Socialise the remaining debt of an account that has no collateral left.
    /// @custom:authority ANY
    /// @param account account.
    /// @param asset debt asset.
    /// @return socialised amount that lowered the loss factor.
    function socialise(address account, AssetId asset) external returns (uint256 socialised);

    // ------------------------------------------------------------------ views
    /// @notice Health now (borrow reference for hCf, liquidation reference for hLt).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return h health.
    function healthOf(address account) external view returns (Health memory h);

    /// @notice How much more fUSD-equivalent the account can borrow with EQ (to H_CF = 1) and with E (to 2.00 and
    ///         the eBorrow limit), ignoring ceilings and caps.
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return eqUsd strong-key capacity.
    /// @return eUsd wallet-key capacity.
    function borrowCapacity(address account) external view returns (uint256 eqUsd, uint256 eUsd);

    /// @notice Ceiling and usage for asset `a` (collateral side and volatile-debt side), fUSD base units.
    /// @custom:authority ANY (view)
    /// @param a asset.
    /// @return collateralCeilingUsd ceiling for debt backed by `a`.
    /// @return collateralUsedUsd attributed usage.
    /// @return debtCeiling ceiling for debt IN `a` (token base units; 0 for fUSD = none).
    /// @return debtUsed outstanding debt in `a`.
    function ceilings(AssetId a)
        external
        view
        returns (uint256 collateralCeilingUsd, uint256 collateralUsedUsd, uint256 debtCeiling, uint256 debtUsed);

    /// @notice When the account was first noted unhealthy (0 = not noted).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return at timestamp.
    function notedAt(address account) external view returns (uint64 at);

    /// @notice Savers' stated maximum loss from manipulation in market `a` (bad debt in a market is socialised only
    ///         in that market). fUSD: sum over volatile X of the collateral ceiling of X, minus the fUSD reserve.
    ///         Volatile X: the debt ceiling of X, minus X's reserve. Floored at 0.
    /// @custom:authority ANY (view)
    /// @param a market.
    /// @return maxLoss the bound shown on the Earn screen, in token base units of `a`.
    function statedMaxLoss(AssetId a) external view returns (uint256 maxLoss);
}
