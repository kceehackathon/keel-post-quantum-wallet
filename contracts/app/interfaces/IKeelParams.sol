// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, MarketParams, PoolParams, Limits} from "./KeelTypes.sol";

/// @title IKeelParams
/// @notice Every Keel parameter, fixed at deployment. Views only: there is no setter, no pause and no brake, so no
///         address can change a parameter after deployment (FORMAL_SAFETY C6). A mistake in a value cannot be
///         corrected either.
/// @dev Launch values (ARCHITECTURE section 9): fUSD R1 6%, U* 80%, R2 100%, rho 10%, CF 80%, LT 85%, ceiling 0,
///      U cap 85%, buffer 30%; fETH and fBTC R1 4%, U* 70%, R2 150%, rho 10%, CF 50%, LT 60%, ceiling 5%, U cap 75%,
///      buffer 30%; WQOR R1 4%, U* 60%, R2 200%, rho 10%, CF 40%, LT 50%, ceiling 2.5%, U cap 75%, buffer 30%.
///      Pools 0..2: fee 30 Bps, protocol share 5 Bps, LP CF 60%, LP LT 70%. Other ids: the zero struct.
interface IKeelParams {
    /// @notice Market parameters (fixed; the zero struct for an id that is not a launch market).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return p parameters.
    function marketParams(AssetId asset) external view returns (MarketParams memory p);

    /// @notice Pool parameters (fixed; the zero struct for an id that is not a launch pool).
    /// @custom:authority ANY (view)
    /// @param pool pool.
    /// @return p parameters.
    function poolParams(PoolId pool) external view returns (PoolParams memory p);

    /// @notice Default limits for new accounts (fixed).
    /// @custom:authority ANY (view)
    /// @return l limits.
    function defaultLimits() external view returns (Limits memory l);

    /// @notice 10 ** fUSD decimals (scale of every *_FUSD constant).
    /// @custom:authority ANY (view)
    /// @return unit one fUSD in base units.
    function fusdUnit() external view returns (uint256 unit);
}
