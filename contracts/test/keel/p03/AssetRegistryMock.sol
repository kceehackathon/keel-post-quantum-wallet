// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId} from "../../../app/interfaces/KeelTypes.sol";
import {UnknownAsset} from "../../../app/interfaces/KeelErrors.sol";

/// @title AssetRegistryMock
/// @notice TEST ONLY. Stands in for KeelLedger's append-only asset registry (IKeelLedger.assetInfo / marketCount)
///         until P10 lands. Only the two views KeelRender reads are implemented, with the frozen signatures; the
///         rest of IKeelLedger is not needed by the renderer. Unlisted ids revert UnknownAsset like the ledger.
///         `poke` changes unrelated storage, so tests can show the text does not depend on ledger state.
contract AssetRegistryMock {
    struct Info {
        address token;
        string symbol;
        uint8 decimals;
    }

    Info[] private _assets;
    /// @notice Unrelated state, changed by {poke}.
    uint256 public counter;

    /// @notice Append an asset (append-only, like KeelLedger.listMarket).
    /// @custom:authority ANY (test)
    function list(address token, string calldata symbol, uint8 decimals) external returns (AssetId asset) {
        _assets.push(Info(token, symbol, decimals));
        return AssetId.wrap(uint8(_assets.length - 1));
    }

    /// @notice Change unrelated state.
    /// @custom:authority ANY (test)
    function poke() external {
        ++counter;
    }

    /// @notice IKeelLedger.marketCount.
    /// @custom:authority ANY (view)
    function marketCount() external view returns (uint8 n) {
        return uint8(_assets.length);
    }

    /// @notice IKeelLedger.assetInfo.
    /// @custom:authority ANY (view)
    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals) {
        uint8 a = AssetId.unwrap(asset);
        if (a >= _assets.length) revert UnknownAsset();
        Info storage i = _assets[a];
        return (i.token, i.symbol, i.decimals);
    }
}
