// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {InsufficientBalance, BadDestination} from "../interfaces/KeelErrors.sol";

/// @title WQOR
/// @notice Wrapped native QOR, 1:1, for listing in KeelLedger (market 3 from M2). Deposit native QOR, receive WQOR;
///         burn WQOR, receive native QOR.
/// @dev Deliberately WITHOUT approve / allowance / transferFrom: Keel never uses token approvals (I12, claim C16), and
///      leaving them out keeps the transferFrom selector out of every Keel bytecode (test
///      ledger.no_transferFrom_selector_in_any_keel_bytecode). balanceOf / transfer / totalSupply / decimals follow
///      ERC-20, so wallets display and send it normally.
contract WQOR {
    /// @notice Token name.
    string public constant name = "Wrapped QOR";
    /// @notice Token symbol.
    string public constant symbol = "WQOR";
    /// @notice Decimals (as native QOR).
    uint8 public constant decimals = 18;

    /// @notice Balances.
    mapping(address => uint256) public balanceOf;
    /// @notice Total WQOR in existence (== native QOR held by this contract, barring forced sends).
    uint256 public totalSupply;

    /// @notice ERC-20 transfer event (mint: from = 0; burn: to = 0).
    event Transfer(address indexed from, address indexed to, uint256 value);
    /// @notice Native QOR wrapped.
    event Deposit(address indexed account, uint256 amount);
    /// @notice WQOR unwrapped.
    event Withdrawal(address indexed account, uint256 amount);

    /// @notice Wrap native QOR sent without calldata.
    /// @custom:authority ANY
    receive() external payable {
        _deposit();
    }

    /// @notice Wrap msg.value into WQOR for msg.sender.
    /// @custom:authority ANY
    function deposit() external payable {
        _deposit();
    }

    /// @notice Unwrap: burn `amount` WQOR of msg.sender and send as much native QOR to msg.sender.
    /// @custom:authority the holder (msg.sender)
    /// @param amount amount.
    function withdraw(uint256 amount) external {
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = bal - amount;
            totalSupply -= amount;
        }
        emit Transfer(msg.sender, address(0), amount);
        emit Withdrawal(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert BadDestination();
    }

    /// @notice ERC-20 transfer.
    /// @custom:authority the holder (msg.sender)
    /// @param to recipient.
    /// @param amount amount.
    /// @return ok true.
    function transfer(address to, uint256 amount) external returns (bool ok) {
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = bal - amount;
        }
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function _deposit() private {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
        emit Transfer(address(0), msg.sender, msg.value);
        emit Deposit(msg.sender, msg.value);
    }
}
