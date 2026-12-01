// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, AccountView, MarketState, PoolState, OracleView, HeldItem} from "./KeelTypes.sol";

/// @title IKeelLens
/// @notice Read-only aggregation for the web app, the Approver's "not part of what you sign" lines and the indexer.
///         Never called inside a transaction and never in a window. Split freely if it outgrows 24,576 bytes.
interface IKeelLens {
    /// @notice Everything the main screen needs about an account.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return v the view.
    function accountView(address account) external view returns (AccountView memory v);

    /// @notice Market state with rates.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return m state.
    /// @return supplyRateBps r_s.
    /// @return borrowRateBps r_b.
    function marketView(AssetId asset) external view returns (MarketState memory m, uint256 supplyRateBps, uint256 borrowRateBps);

    /// @notice Pool state with the oracle.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return s state.
    /// @return o oracle.
    function poolView(PoolId p) external view returns (PoolState memory s, OracleView memory o);

    /// @notice Pending held items of an account (paged, newest first).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param offset items to skip.
    /// @param limit max items.
    /// @return ids item ids.
    /// @return items the items.
    function heldOf(address account, uint256 offset, uint256 limit) external view returns (uint256[] memory ids, HeldItem[] memory items);

    /// @notice Exit value of `q` units of X right now at the borrow reference and at the liquidation reference.
    /// @custom:authority ANY (view)
    /// @param x asset.
    /// @param q units.
    /// @return borrowRefUsd value for borrowing.
    /// @return liqRefUsd value for liquidation.
    function exitValue(AssetId x, uint256 q) external view returns (uint256 borrowRefUsd, uint256 liqRefUsd);

    /// @notice What a stolen wallet key could still move today (the "WITHOUT YOUR PHONE, TODAY" box, here
    ///         "WITHOUT YOUR APPROVER"), in fUSD base units.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return toNewPeople remaining eNew today.
    /// @return toPayees remaining ePayee today.
    /// @return swaps remaining eSwap today.
    /// @return borrow remaining wallet-key borrowing.
    function walletKeyToday(address account) external view returns (uint256 toNewPeople, uint256 toPayees, uint256 swaps, uint256 borrow);
}
