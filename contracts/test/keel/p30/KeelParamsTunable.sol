// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelParams} from "../../../app/interfaces/IKeelParams.sol";
import {AssetId, PoolId, MarketParams, PoolParams, Limits} from "../../../app/interfaces/KeelTypes.sol";

/// @notice TEST ONLY. A KeelParams stand-in whose values start as a copy of a real KeelParams and can then be set by
///         anyone, so unit tests of KeelCredit / KeelPools can explore parameter values (a CF of 0, a buffer of 100%,
///         another ceiling). The deployed system has no such contract: KeelParams has no setter, and no deploy script
///         or fixture of the deployed system uses this one.
contract KeelParamsTunable is IKeelParams {
    mapping(uint8 => MarketParams) internal _m;
    mapping(uint8 => PoolParams) internal _p;
    Limits internal _l;
    uint256 internal immutable _unit;

    constructor(IKeelParams real) {
        for (uint8 i; i < 8; ++i) {
            _m[i] = real.marketParams(AssetId.wrap(i));
            _p[i] = real.poolParams(PoolId.wrap(i));
        }
        _l = real.defaultLimits();
        _unit = real.fusdUnit();
    }

    function setMarketParams(AssetId a, MarketParams calldata p) external { _m[AssetId.unwrap(a)] = p; }
    function setPoolParams(PoolId id, PoolParams calldata p) external { _p[PoolId.unwrap(id)] = p; }
    function setDefaultLimits(Limits calldata l) external { _l = l; }

    function marketParams(AssetId a) external view returns (MarketParams memory) { return _m[AssetId.unwrap(a)]; }
    function poolParams(PoolId id) external view returns (PoolParams memory) { return _p[PoolId.unwrap(id)]; }
    function defaultLimits() external view returns (Limits memory) { return _l; }
    function fusdUnit() external view returns (uint256) { return _unit; }
}
