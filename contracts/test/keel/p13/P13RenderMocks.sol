// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, PoolState} from "../../../app/interfaces/KeelTypes.sol";
import {UnknownAsset, NoLiquidity} from "../../../app/interfaces/KeelErrors.sol";

/// @notice TEST ONLY (render R2). KeelLedger's asset registry (assetInfo, marketCount) plus the `pools()` variable
///         KeelRender R2 reads; `poke` changes unrelated state.
contract P13RenderRegistry {
    struct Info {
        address token;
        string symbol;
        uint8 decimals;
    }

    Info[] private _assets;
    address public pools;
    uint256 public counter;

    function list(address token, string calldata symbol, uint8 decimals) external {
        _assets.push(Info(token, symbol, decimals));
    }

    function setPools(address p) external {
        pools = p;
    }

    function poke() external {
        ++counter;
    }

    function marketCount() external view returns (uint8) {
        return uint8(_assets.length);
    }

    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals) {
        uint8 a = AssetId.unwrap(asset);
        if (a >= _assets.length) revert UnknownAsset();
        Info storage i = _assets[a];
        return (i.token, i.symbol, i.decimals);
    }
}

/// @notice TEST ONLY (render R2). KeelPools.pool(p): only `x` matters to the renderer; the curve fields can be
///         changed with `setCurve` to show the text does not depend on them.
contract P13RenderPools {
    mapping(uint8 => uint8) internal _x; // pool -> asset + 1
    uint256 public curve;

    function listPool(uint8 p, uint8 asset) external {
        _x[p] = asset + 1;
    }

    function setCurve(uint256 c) external {
        curve = c;
    }

    function pool(PoolId p) external view returns (PoolState memory s) {
        uint8 v = _x[PoolId.unwrap(p)];
        if (v == 0) revert NoLiquidity();
        s.x = AssetId.wrap(v - 1);
        s.curveX = curve;
        s.curveU = curve * 3;
        s.lpTotal = curve + 1;
    }
}
