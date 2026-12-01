// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IDepositBoxFactory} from "./interfaces/IDepositBox.sol";
import {BadDestination} from "./interfaces/KeelErrors.sol";
import {DepositBox} from "./DepositBox.sol";

/// @title DepositBoxFactory
/// @notice Deploys one DepositBox per account at CREATE2(this, salt = bytes32(uint256(uint160(owner))),
///         keccak256(type(DepositBox).creationCode)). The init code is the same for every owner, so any client can
///         compute a box address offline (BOX_CODE_HASH) before the box exists; tokens sent there early are swept
///         after deployment.
contract DepositBoxFactory is IDepositBoxFactory {
    /// @notice KeelLedger (the only address a box ever sends tokens to).
    address public immutable ledger;
    /// @notice WQOR (what a box wraps native QOR into).
    address public immutable wqor;
    /// @notice keccak256 of the box init code.
    bytes32 public immutable BOX_CODE_HASH;

    mapping(address => bool) internal _isBox;
    address transient _deploying;

    /// @param ledger_ KeelLedger.
    /// @param wqor_ WQOR.
    constructor(address ledger_, address wqor_) {
        ledger = ledger_;
        wqor = wqor_;
        BOX_CODE_HASH = keccak256(type(DepositBox).creationCode);
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY (view)
    function boxOf(address owner) public view returns (address box) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(uint256(uint160(owner))), BOX_CODE_HASH));
        return address(uint160(uint256(h)));
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY
    function deploy(address owner) external returns (address box) {
        box = boxOf(owner);
        if (box.code.length != 0) return box;
        if (owner == address(0)) revert BadDestination();
        _deploying = owner;
        new DepositBox{salt: bytes32(uint256(uint160(owner)))}();
        _deploying = address(0);
        _isBox[box] = true;
        emit BoxDeployed(owner, box);
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY (view)
    function isBox(address box) external view returns (bool yes) {
        return _isBox[box];
    }

    /// @notice Owner of the box under construction (read by the DepositBox constructor; zero otherwise).
    /// @custom:authority ANY (view)
    /// @return owner the account.
    function deployingOwner() external view returns (address owner) {
        return _deploying;
    }
}
