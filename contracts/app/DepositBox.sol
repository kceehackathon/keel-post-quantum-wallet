// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDepositBox} from "./interfaces/IDepositBox.sol";
import {Unauthorized} from "./interfaces/KeelErrors.sol";

/// @notice What a box reads from its factory while it is being constructed.
interface IDepositBoxParams {
    /// @notice Owner of the box being deployed (set by the factory for the duration of the CREATE2).
    /// @return owner the account.
    function deployingOwner() external view returns (address owner);
    /// @notice KeelLedger.
    /// @return ledger address.
    function ledger() external view returns (address ledger);
    /// @notice WQOR.
    /// @return wqor address.
    function wqor() external view returns (address wqor);
}

/// @notice The part of WQOR a box uses.
interface IWrapNative {
    /// @notice Wrap msg.value into WQOR for msg.sender.
    function deposit() external payable;
}

/// @title DepositBox
/// @notice "Your deposit address": a per-account contract that receives tokens from outside wallets. It holds no key,
///         approves nothing and can send its tokens to exactly one place, KeelLedger, when the ledger asks (flush).
/// @dev Constructed only by DepositBoxFactory with a constant init code (owner, ledger and WQOR are read from the
///      factory during construction), so the address is CREATE2(factory, salt = owner, keccak(creationCode)).
contract DepositBox is IDepositBox {
    using SafeERC20 for IERC20;

    /// @notice The Keel account credited for this box.
    address public immutable owner;
    /// @notice The only caller of sweep and the only destination of tokens.
    address public immutable ledger;
    /// @notice Wrapped QOR, the token native QOR is wrapped into.
    address public immutable wqor;

    constructor() {
        IDepositBoxParams f = IDepositBoxParams(msg.sender);
        owner = f.deployingOwner();
        ledger = f.ledger();
        wqor = f.wqor();
    }

    /// @notice Accept native QOR (wrap it with wrapNative, then flush WQOR).
    receive() external payable {}

    /// @inheritdoc IDepositBox
    /// @custom:authority KeelLedger only
    function sweep(address token) external returns (uint256 amount) {
        if (msg.sender != ledger) revert Unauthorized();
        amount = IERC20(token).balanceOf(address(this));
        if (amount != 0) IERC20(token).safeTransfer(ledger, amount);
    }

    /// @inheritdoc IDepositBox
    /// @custom:authority ANY (the WQOR stays in this box until the next flush)
    function wrapNative() external returns (uint256 amount) {
        amount = address(this).balance;
        if (amount != 0) IWrapNative(wqor).deposit{value: amount}();
    }
}
