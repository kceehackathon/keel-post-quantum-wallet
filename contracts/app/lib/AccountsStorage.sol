// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title AccountsStorage
/// @notice KeelAccounts' state in one ERC-7201 namespaced struct (ARCHITECTURE 11), so that a later
///         `KeelAccountsExt`, reached by delegatecall, would read and write the same slots. A1 does not need the split
///         (see the size report); the layout is fixed from day one anyway.
/// @dev Namespace id "keel.storage.KeelAccounts":
///      SLOT = keccak256(abi.encode(uint256(keccak256("keel.storage.KeelAccounts")) - 1)) & ~bytes32(uint256(0xff)).
///      Field order is part of the layout: append only.
library AccountsStorage {
    /// @dev Per account. Slot 0: pinned key hash. Slot 1: sessionUntil (bytes 0-7), frozenUntil (8-15),
    ///      opened (16), closed (17).
    struct Account {
        bytes32 pinnedKeyHash; // keccak256 of the ML-DSA-87 key pinned at open() (0 = not open)
        uint64 sessionUntil; // last block of the Keel session (0 = none)
        uint64 frozenUntil; // timestamp; type(uint64).max = until the owner unfreezes
        bool opened;
        bool closed; // closed by a recovery move (A4); never reopened
    }

    /// @dev The whole state of KeelAccounts.
    struct Layout {
        mapping(address => Account) accounts;
        mapping(address => mapping(uint256 => uint256)) nonceWords; // account => word (nonce >> 8) => used bits
        mapping(address => mapping(bytes32 => bool)) retiredKey; // account => key hash retired by an adoption (A4)
        mapping(address => mapping(address => bool)) safeAccepts; // safe account => account => accepted (acceptAsSafe)
    }

    /// @dev keccak256(abi.encode(uint256(keccak256("keel.storage.KeelAccounts")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant SLOT = 0x2236a0bce012f8e83cbd863a2ac9578a5187db38dd461ec1e1dddc9a835d0b00;

    /// @notice The namespaced storage struct.
    function layout() internal pure returns (Layout storage l) {
        bytes32 s = SLOT;
        assembly ("memory-safe") {
            l.slot := s
        }
    }
}
