// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PQGate, PQCRefs} from "../../../app/lib/PQGate.sol";

/// @title PQGateHarness
/// @notice TEST ONLY. Exposes PQGate and documents the IPQCRefs pattern: a verifying contract inherits PQCRefs, so
///         both precompile addresses sit in its runtime code as immutables (full 20-byte form), and calls PQGate,
///         which goes through QorePQC verbatim.
contract PQGateHarness is PQCRefs {
    /// @notice PQGate.verifyAccount; returns true when it did not revert.
    /// @custom:authority ANY (test)
    function verifyAccount(address account, bytes32 pinnedHash, bytes calldata text, bytes calldata sig) external view returns (bool) {
        PQGate.verifyAccount(account, pinnedHash, text, sig);
        return true;
    }

    /// @notice PQGate.verifyWithKey; returns true when it did not revert.
    /// @custom:authority ANY (test)
    function verifyWithKey(bytes calldata pk, bytes32 pinnedHash, bytes calldata text, bytes calldata sig) external view returns (bool) {
        PQGate.verifyWithKey(pk, pinnedHash, text, sig);
        return true;
    }

    /// @notice PQGate.pinnedKey.
    /// @custom:authority ANY (test)
    function pinnedKey(address account, bytes32 pinnedHash) external view returns (bytes memory) {
        return PQGate.pinnedKey(account, pinnedHash);
    }

    /// @notice PQGate.verifyAccount, reporting the gas it used.
    /// @custom:authority ANY (test)
    function verifyAccountGas(address account, bytes32 pinnedHash, bytes calldata text, bytes calldata sig) external view returns (uint256 used) {
        uint256 g = gasleft();
        PQGate.verifyAccount(account, pinnedHash, text, sig);
        used = g - gasleft();
    }
}
