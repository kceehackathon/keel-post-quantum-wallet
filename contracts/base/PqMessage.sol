// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title PqMessage
/// @notice The byte string a user signs with ML-DSA-87 to authorise one action. Built by the contract, never taken
///         from calldata.
/// @dev Layout (abi.encodePacked, every field fixed width, 187 bytes):
///        offset  size  field
///             0    11  domain tag, ASCII "QDAY/MSG/v1"
///            11    32  chain id (uint256)
///            43    20  verifying contract (the contract that checks the signature)
///            63    20  account (the user the action is for)
///            83    32  action type (bytes32, application-defined, e.g. keccak256("WITHDRAW"))
///           115    32  payload hash (bytes32, hash of the action's arguments)
///           147    32  nonce (uint256; see PqNonces)
///           179     8  deadline block (uint64; the action is valid while block.number <= deadline)
///      This is a consolidation of the prototypes' separate formats (see docs/BASE.md): the prototype account signed
///      "QDAY/ACT/v1" || chainid || account || actionHash, where actionHash itself covered nonce, deadline and calls.
library PqMessage {
    /// @dev ASCII "QDAY/MSG/v1".
    bytes11 internal constant DOMAIN_TAG = "QDAY/MSG/v1";
    /// @dev Total encoded length in bytes.
    uint256 internal constant LENGTH = 187;

    /// @notice Encode with an explicit chain id (pure; used by tests and off-chain parity checks).
    /// @param chainId chain id.
    /// @param verifyingContract contract that verifies the signature.
    /// @param account user the action is for.
    /// @param actionType application-defined action type.
    /// @param payloadHash hash of the action arguments.
    /// @param nonce replay-protection nonce.
    /// @param deadlineBlock last block number at which the action is valid.
    /// @return the message bytes.
    function encodeWithChain(
        uint256 chainId,
        address verifyingContract,
        address account,
        bytes32 actionType,
        bytes32 payloadHash,
        uint256 nonce,
        uint64 deadlineBlock
    ) internal pure returns (bytes memory) {
        return abi.encodePacked(DOMAIN_TAG, chainId, verifyingContract, account, actionType, payloadHash, nonce, deadlineBlock);
    }

    /// @notice Encode for the current chain.
    /// @param verifyingContract contract that verifies the signature (normally address(this)).
    /// @param account user the action is for.
    /// @param actionType application-defined action type.
    /// @param payloadHash hash of the action arguments.
    /// @param nonce replay-protection nonce.
    /// @param deadlineBlock last block number at which the action is valid.
    /// @return the message bytes.
    function encode(address verifyingContract, address account, bytes32 actionType, bytes32 payloadHash, uint256 nonce, uint64 deadlineBlock)
        internal
        view
        returns (bytes memory)
    {
        return encodeWithChain(block.chainid, verifyingContract, account, actionType, payloadHash, nonce, deadlineBlock);
    }
}
