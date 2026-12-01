// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title KeelAccountsPlaceholder
/// @notice TEST ONLY. Stands in for KeelAccounts in the P00 fixture while KeelAccounts does not exist, so the modules
///         that need an accounts address (KeelPolicy.wire, KeelLedger.wire, ClaimDesk) can be wired for real. It answers
///         only `isOpen`; the test marks accounts open with {setOpen}. It is never a module that can move value.
contract KeelAccountsPlaceholder {
    mapping(address => bool) private _open;

    /// @notice Mark an account open or closed (anyone; test helper).
    /// @param account the account.
    /// @param opened new state.
    function setOpen(address account, bool opened) external {
        _open[account] = opened;
    }

    /// @notice Same signature as IKeelAccounts.isOpen.
    /// @param account the account.
    /// @return opened true if marked open.
    function isOpen(address account) external view returns (bool opened) {
        return _open[account];
    }
}
