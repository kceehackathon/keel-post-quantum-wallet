// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {
    AssetId,
    PoolId,
    MarketParams,
    PoolParams,
    Limits,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {OutOfBounds} from "./interfaces/KeelErrors.sol";

/// @title KeelParams
/// @notice Every Keel parameter, fixed in code. There is no setter, no pause, no brake and no owner: the contract has
///         no storage at all (only the fUSD unit, an immutable set in the constructor), so no address can change a
///         collateral factor, a liquidation threshold, a rate, a fee, a ceiling or the default limits after deployment
///         (FORMAL_SAFETY C6). A mistake in these values cannot be corrected either: correcting one needs a new
///         deployment.
/// @dev Launch markets: id 0 fUSD, 1 fETH, 2 fBTC, 3 WQOR. Launch pools: ids 0..2, all with the same parameters. Any
///      other id returns the zero struct (not listed: collateralEnabled and borrowEnabled are false). KeelLedger and
///      KeelPools list at most these ids, and only before KeelLedger.seal.
contract KeelParams is IKeelParams {
    uint8 internal constant LAUNCH_ASSETS = 4;
    uint8 internal constant LAUNCH_POOLS = 3;

    uint256 internal immutable _fusdUnit;

    /// @param fusdDecimals decimals of fUSD (scale of every *_FUSD constant), at most 18.
    constructor(uint8 fusdDecimals) {
        if (fusdDecimals > 18) revert OutOfBounds();
        _fusdUnit = 10 ** uint256(fusdDecimals);
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function marketParams(AssetId asset) external pure returns (MarketParams memory p) {
        uint8 id = AssetId.unwrap(asset);
        if (id >= LAUNCH_ASSETS) return p;
        if (id == K.FUSD) return _m(600, 8_000, 10_000, 1_000, 8_000, 8_500, 0, 8_500, 3_000); // fUSD
        if (id == 3) return _m(400, 6_000, 20_000, 1_000, 4_000, 5_000, 250, 7_500, 3_000); // WQOR
        return _m(400, 7_000, 15_000, 1_000, 5_000, 6_000, 500, 7_500, 3_000); // fETH, fBTC
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function poolParams(PoolId pool) external pure returns (PoolParams memory p) {
        if (PoolId.unwrap(pool) >= LAUNCH_POOLS) return p;
        return PoolParams({feeBps: 30, protocolFeeBps: 5, lpCfBps: 6_000, lpLtBps: 7_000});
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function defaultLimits() external view returns (Limits memory l) {
        uint256 unit = _fusdUnit;
        return Limits({
            eNewPerDayUsd: uint128(K.DEF_E_NEW_FUSD * unit),
            ePayeePerDayUsd: uint128(K.DEF_E_PAYEE_FUSD * unit),
            eSwapPerDayUsd: uint128(K.DEF_E_SWAP_FUSD * unit),
            eBorrowMaxUsd: uint128(K.DEF_BORROW_LIMIT_FUSD * unit),
            dailyTotalUsd: uint128(K.DEF_DAILY_TOTAL_FUSD * unit)
        });
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function fusdUnit() external view returns (uint256 unit) {
        return _fusdUnit;
    }

    function _m(
        uint16 r1,
        uint16 uStar,
        uint32 r2,
        uint16 rho,
        uint16 cf,
        uint16 lt,
        uint16 ceiling,
        uint16 capU,
        uint16 buffer
    ) private pure returns (MarketParams memory) {
        return MarketParams({
            r1Bps: r1,
            uStarBps: uStar,
            r2Bps: r2,
            reserveFactorBps: rho,
            cfBps: cf,
            ltBps: lt,
            ceilingBps: ceiling,
            borrowCapUBps: capU,
            bufferBps: buffer,
            collateralEnabled: true,
            borrowEnabled: true
        });
    }
}
