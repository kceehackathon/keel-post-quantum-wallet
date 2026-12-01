// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Tickets
/// @notice Index-bound hash tickets (a second, hash-based authorisation family). n = 32 bytes, tweaked per position.
/// @dev   x_i  = PRF(seed, "TKT" | chainid | treeId | i)                     (off chain)
///        leaf = keccak("QDAY/TKT/v1" | chainid | treeId | u64 i | x_i)
///        node = keccak("QDAY/TKN/v1" | chainid | treeId | u8 level | u64 idx | left | right)
///      Revealing x_i authorises exactly the object stored at index i; it carries no content.
library Tickets {
    /// @notice The authentication path length is not a multiple of 32 bytes or exceeds 32 levels.
    error BadPathLength();

    /// @notice Recompute the Merkle root implied by ticket `x` at index `i` and the sibling path.
    /// @param treeId public 16-byte tree identifier bound into every hash.
    /// @param i leaf index.
    /// @param x the revealed ticket.
    /// @param path concatenated 32-byte siblings, leaf level first.
    /// @return node the recomputed root.
    function rootOf(bytes16 treeId, uint64 i, bytes32 x, bytes calldata path) internal view returns (bytes32 node) {
        if (path.length % 32 != 0 || path.length > 32 * 32) revert BadPathLength();
        uint256 h = path.length / 32;
        node = keccak256(abi.encodePacked("QDAY/TKT/v1", block.chainid, treeId, i, x));
        assembly ("memory-safe") {
            let m := mload(0x40)
            mstore(m, shl(168, 0x514441592f544b4e2f7631)) // "QDAY/TKN/v1" (11 bytes)
            mstore(add(m, 11), chainid())
            mstore(add(m, 43), treeId) // 16 bytes
            for { let lvl := 1 } iszero(gt(lvl, h)) { lvl := add(lvl, 1) } {
                let sib := calldataload(add(path.offset, shl(5, sub(lvl, 1))))
                mstore8(add(m, 59), lvl)
                mstore(add(m, 60), shl(192, shr(lvl, i))) // u64 index of the parent
                switch and(shr(sub(lvl, 1), i), 1)
                case 0 {
                    mstore(add(m, 68), node)
                    mstore(add(m, 100), sib)
                }
                default {
                    mstore(add(m, 68), sib)
                    mstore(add(m, 100), node)
                }
                node := keccak256(m, 132)
            }
        }
    }
}
