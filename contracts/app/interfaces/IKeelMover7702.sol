// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IKeelMover7702
/// @notice (M5, only if W16 works) Delegation target for "move in everything": an old wallet authorises this code
///         once through MsgAuthorizeEVMDelegation (hybrid consent, so a leaked old key cannot delegate to a
///         drainer) and a type-4 transaction, then moves every listed token balance into the user's Keel deposit
///         box in one call.
/// @dev Runs as the old wallet's code (address(this) == the old wallet). Callable only by the wallet itself
///      (msg.sender == address(this)); the destination is always DepositBoxFactory.boxOf(keelAccount), never an
///      arbitrary address. Stores nothing in the delegating account.
interface IKeelMover7702 {
    /// @notice Tokens moved into a box.
    event MovedIn(address indexed wallet, address indexed keelAccount, address token, uint256 amount);

    /// @notice Transfer the whole balance of each token to the deposit box of `keelAccount`.
    /// @custom:authority the delegating wallet itself (self-call in its type-4 transaction)
    /// @param keelAccount the Keel account whose box receives the tokens.
    /// @param tokens tokens to move.
    function moveAllInto(address keelAccount, address[] calldata tokens) external;
}
