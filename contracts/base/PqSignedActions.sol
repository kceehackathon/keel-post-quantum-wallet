// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QorePQC} from "./QorePQC.sol";
import {PqMessage} from "./PqMessage.sol";
import {PqNonces} from "./PqNonces.sol";

/// @title PqSignedActions
/// @notice Building block: authorise one action for one account with an ML-DSA-87 signature over {PqMessage}.
/// @dev Check order (as in the prototype account's execute): deadline, nonce (consumed, undone by any later revert), key,
///      signature. Two ways to find the key an account must sign with:
///        - a key hash the inheriting contract stores ({_pkHashOf}); the signer supplies the key in calldata, or
///        - the key registered with the chain for that address (pqcKeyStatus), read through {QorePQC.registeredKey}.
///      The inheriting contract is responsible for what an authorised action DOES; this contract only authenticates.
abstract contract PqSignedActions is PqNonces {
    /// @notice The action's deadline block has passed.
    error Expired();
    /// @notice The supplied key does not match the key the account is bound to.
    error BadKey();
    /// @notice The signature did not verify.
    error BadSignature();

    /// @dev keccak256 of the ML-DSA-87 public key bound to `account`; bytes32(0) means none.
    function _pkHashOf(address account) internal view virtual returns (bytes32);

    function _verifyAction(
        address account,
        bytes32 actionType,
        bytes32 payloadHash,
        uint256 nonce,
        uint64 deadlineBlock,
        bytes calldata pk,
        bytes calldata sig
    ) internal {
        if (block.number > deadlineBlock) revert Expired();
        _useNonce(account, nonce);
        bytes32 h = _pkHashOf(account);
        if (h == bytes32(0) || keccak256(pk) != h) revert BadKey();
        bytes memory m = PqMessage.encode(address(this), account, actionType, payloadHash, nonce, deadlineBlock);
        if (!QorePQC.verify(pk, sig, m)) revert BadSignature();
    }

    function _verifyActionRegistered(
        address account,
        bytes32 actionType,
        bytes32 payloadHash,
        uint256 nonce,
        uint64 deadlineBlock,
        bytes calldata sig
    ) internal {
        if (block.number > deadlineBlock) revert Expired();
        _useNonce(account, nonce);
        bytes memory pk = QorePQC.registeredKey(account);
        bytes memory m = PqMessage.encode(address(this), account, actionType, payloadHash, nonce, deadlineBlock);
        if (!QorePQC.verifyMemory(pk, sig, m)) revert BadSignature();
    }
}
