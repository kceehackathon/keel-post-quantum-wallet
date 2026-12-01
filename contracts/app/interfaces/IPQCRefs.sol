// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IPQCRefs
/// @notice Every Keel contract that calls a QoreChain PQC precompile implements this, holding both addresses as
///         `immutable` values so that the full 20-byte form 0x...0a01 / 0x...0a02 appears in its runtime code (the
///         organiser's "references a PQC precompile address" check; the base library's constants compile to PUSH2).
/// @dev Test R4/W15: eth_getCode of every deployed verifying contract contains both 40-hex-digit addresses.
interface IPQCRefs {
    /// @notice The pqcVerify precompile address held as an immutable (0x0000000000000000000000000000000000000a01).
    /// @custom:authority ANY (view)
    /// @return verifier the address.
    function PQC_VERIFY() external view returns (address verifier);

    /// @notice The pqcKeyStatus precompile address held as an immutable (0x0000000000000000000000000000000000000a02).
    /// @custom:authority ANY (view)
    /// @return keyStatus the address.
    function PQC_KEY_STATUS() external view returns (address keyStatus);
}
