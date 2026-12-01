// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, MarketState, MarketParams} from "../../../app/interfaces/KeelTypes.sol";
import {IKeelLedger} from "../../../app/interfaces/IKeelLedger.sol";
import {InsufficientBalance, InsufficientCash, UnknownAsset, BadAmount} from "../../../app/interfaces/KeelErrors.sol";

/// @notice Configurable stand-in for KeelLedger (P14 tests only). Supply shares per (asset, holder), one value-per-share
///         rate per asset (WAD, starts 1e18; raise it to simulate interest), configurable cash and decimals. Tokens
///         "leave" by being recorded in `tokensOut`. No module authority is enforced. Everything the ClaimDesk does
///         not call reverts "unused".
contract MockKeelLedger is IKeelLedger {
    mapping(uint8 => mapping(address => uint256)) public sharesOf;
    mapping(uint8 => uint256) public rateWad; // value of one share, WAD; 0 = unset (treated as 1e18)
    mapping(uint8 => uint256) public cash;
    mapping(uint8 => uint8) public decimalsOf;
    mapping(uint8 => bool) public listed;
    mapping(uint8 => mapping(address => uint256)) public tokensOut;
    bool public busy;

    constructor() {
        listed[0] = true;
        decimalsOf[0] = 6;
        rateWad[0] = 1e18;
        cash[0] = type(uint128).max;
    }

    // ---- test configuration
    function list(uint8 a, uint8 dec) external {
        listed[a] = true;
        decimalsOf[a] = dec;
        if (rateWad[a] == 0) rateWad[a] = 1e18;
        if (cash[a] == 0) cash[a] = type(uint128).max;
    }

    function setRate(uint8 a, uint256 r) external { rateWad[a] = r; }
    function setCash(uint8 a, uint256 c) external { cash[a] = c; }
    function setInTokenCall(bool b) external { busy = b; }

    /// @notice Give `holder` shares out of thin air (simulates KeelAccounts having moved value in).
    function mint(uint8 a, address holder, uint256 shares) external { sharesOf[a][holder] += shares; }

    // ---- used by ClaimDesk
    function moveShares(AssetId asset, address from, address to, uint256 shares) external {
        uint8 a = AssetId.unwrap(asset);
        if (sharesOf[a][from] < shares) revert InsufficientBalance();
        sharesOf[a][from] -= shares;
        sharesOf[a][to] += shares;
    }

    function withdrawSharesTo(AssetId asset, address from, address to, uint256 shares) external returns (uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        if (sharesOf[a][from] < shares) revert InsufficientBalance();
        amount = (shares * rateWad[a]) / 1e18;
        if (cash[a] < amount) revert InsufficientCash();
        sharesOf[a][from] -= shares;
        cash[a] -= amount;
        tokensOut[a][to] += amount;
    }

    function toAmount(AssetId asset, uint256 shares) public view returns (uint256) {
        return (shares * rateWad[AssetId.unwrap(asset)]) / 1e18;
    }

    function toShares(AssetId asset, uint256 amount, bool roundUp) public view returns (uint256) {
        uint256 r = rateWad[AssetId.unwrap(asset)];
        uint256 q = (amount * 1e18) / r;
        if (roundUp && q * r < amount * 1e18) q++;
        return q;
    }

    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount) {
        shares = sharesOf[AssetId.unwrap(asset)][holder];
        amount = toAmount(asset, shares);
    }

    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals) {
        uint8 a = AssetId.unwrap(asset);
        if (!listed[a]) revert UnknownAsset();
        return (address(0), "MOCK", decimalsOf[a]);
    }

    function inTokenCall() external view returns (bool) { return busy; }

    // ---- unused by ClaimDesk
    function wire(address, address, address, address, address, address, address) external pure { revert("unused"); }
    function listMarket(address, string calldata) external pure returns (AssetId) { revert("unused"); }
    function seal() external pure { revert("unused"); }
    function isSealed() external pure returns (bool) { return false; }
    function flush(address, AssetId) external pure returns (uint256) { revert("unused"); }
    function sweepToReserve(AssetId) external pure { revert("unused"); }
    function transferValue(AssetId, address, address, uint256) external pure returns (uint256) { revert("unused"); }
    function toReserve(AssetId, address, uint256) external pure { revert("unused"); }
    function withdrawTo(AssetId, address, address, uint256) external pure { revert("unused"); }
    function borrow(AssetId, address, uint256) external pure { revert("unused"); }
    function repay(AssetId, address, address, uint256) external pure returns (uint256) { revert("unused"); }
    function setCollateralBit(address, uint8, bool) external pure { revert("unused"); }
    function socialise(AssetId, address) external pure returns (uint256) { revert("unused"); }
    function movePosition(address, address) external pure { revert("unused"); }
    function marketCount() external pure returns (uint8) { revert("unused"); }
    function market(AssetId) external pure returns (MarketState memory) { revert("unused"); }
    function debtOf(AssetId, address) external pure returns (uint256, uint256) { revert("unused"); }
    function collateralMask(address) external pure returns (uint16) { revert("unused"); }
    function debtMask(address) external pure returns (uint8) { revert("unused"); }
    function hasPosition(address) external pure returns (bool) { revert("unused"); }
    function rates(AssetId) external pure returns (uint256, uint256, uint256) { revert("unused"); }
    function poolOwnedSupply(AssetId) external pure returns (uint256) { revert("unused"); }
    function marketParams(AssetId) external pure returns (MarketParams memory) { revert("unused"); }
}
