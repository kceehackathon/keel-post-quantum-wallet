// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId} from "../../../app/interfaces/KeelTypes.sol";
import {IClaimDesk} from "../../../app/interfaces/IClaimDesk.sol";
import {MockKeelLedger} from "./MockKeelLedger.sol";

/// @notice Stand-in for KeelAccounts (P14 tests only): reports isOpen from a configurable set and forwards the
///         create/cancel/request calls to the ClaimDesk. Like the real one, it moves the shares into the desk's
///         holder before calling createClaimable/createLink.
contract MockClaimAccounts {
    IClaimDesk public desk;
    MockKeelLedger public ledger;
    mapping(address => bool) public isOpen;

    constructor(MockKeelLedger l) { ledger = l; }

    function setDesk(IClaimDesk d) external { desk = d; }
    function setOpen(address a, bool b) external { isOpen[a] = b; }

    function createClaimable(address from, address to, AssetId asset, uint256 shares, uint256 amount) external returns (uint256) {
        ledger.mint(AssetId.unwrap(asset), address(desk), shares);
        return desk.createClaimable(from, to, asset, shares, amount);
    }

    function createLink(address from, AssetId asset, uint256 shares, uint256 amount, bytes32 secretHash) external returns (uint256) {
        ledger.mint(AssetId.unwrap(asset), address(desk), shares);
        return desk.createLink(from, asset, shares, amount, secretHash);
    }

    function cancelBySender(address from, uint256 id) external { desk.cancelBySender(from, id); }

    function createRequest(address r, address p, AssetId a, uint256 amt, bytes32 m) external returns (uint256) {
        return desk.createRequest(r, p, a, amt, m);
    }

    function settleRequest(address payer, uint256 id, uint256 heldId) external returns (address, AssetId, uint256) {
        return desk.settleRequest(payer, id, heldId);
    }
}
