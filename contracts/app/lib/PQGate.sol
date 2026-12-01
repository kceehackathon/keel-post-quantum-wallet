// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QorePQC} from "../../base/QorePQC.sol";
import {IPQCRefs} from "../interfaces/IPQCRefs.sol";
import {KeyChanged, BadSignature} from "../interfaces/KeelErrors.sol";

/// @title PQGate
/// @notice The single strong-key check of Keel (ARCHITECTURE 2.1, 6.1 "Q"): the signature must verify, through the
///         pqcVerify precompile, over the text the contract rendered, under the key registered on chain for the
///         account, and that key must be the one pinned at open(). Built only from contracts/base/QorePQC.sol,
///         reused verbatim, so every precompile answer is read fail-closed: empty, short, long, non-boolean or
///         reverting answers revert PrecompileUnavailable; less than 260,000 gas left reverts LowGas; a missing,
///         non-ML-DSA-87 or unproven key reverts NoPqKey; wrong lengths revert BadLength.
/// @dev Every function either returns normally (the signature is valid) or reverts. There is no boolean result a
///      caller could forget to check, and no path that maps "unavailable" to valid.
///      Order inside {verifyAccount}: pqcKeyStatus (fail-closed) -> keccak256(pk) == pinnedHash (KeyChanged) ->
///      pqcVerify (BadSignature). The caller renders the text before calling (A6.1 "Q").
library PQGate {
    /// @notice Read the account's chain key (pqcKeyStatus, fail-closed) and require that it is the pinned key.
    /// @param account the account.
    /// @param pinnedHash keccak256 of the key pinned at open() (bytes32(0) never matches).
    /// @return pk the 2,592-byte registered key.
    function pinnedKey(address account, bytes32 pinnedHash) internal view returns (bytes memory pk) {
        pk = QorePQC.registeredKey(account);
        if (keccak256(pk) != pinnedHash) revert KeyChanged();
    }

    /// @notice Verify `sig` over `text` under the account's registered key, which must equal the pinned key.
    /// @param account the account whose pqcKeyStatus key is used.
    /// @param pinnedHash keccak256 of the pinned key.
    /// @param text the rendered ClearText (the exact bytes signed).
    /// @param sig the 4,627-byte ML-DSA-87 signature.
    function verifyAccount(address account, bytes32 pinnedHash, bytes memory text, bytes calldata sig) internal view {
        bytes memory pk = pinnedKey(account, pinnedHash);
        if (!QorePQC.verifyMemory(pk, sig, text)) revert BadSignature();
    }

    /// @notice Verify `sig` over `text` under a key supplied in calldata, which must hash to `pinnedHash`
    ///         (the paths of row 27a and row 38, where the chain key differs from the pinned one).
    /// @dev A supplied key that does not hash to the pinned hash reverts KeyChanged: it is not the pinned key.
    /// @param pk the supplied 2,592-byte key.
    /// @param pinnedHash keccak256 the key must have.
    /// @param text the rendered ClearText.
    /// @param sig the 4,627-byte signature.
    function verifyWithKey(bytes calldata pk, bytes32 pinnedHash, bytes memory text, bytes calldata sig) internal view {
        if (keccak256(pk) != pinnedHash) revert KeyChanged();
        if (!QorePQC.verify(pk, sig, text)) revert BadSignature();
    }

    /// @notice Verify `sig` over `text` under a key already read and checked (e.g. the new key's possession
    ///         signature during adoption, read with QorePQC.registeredKey by the caller).
    /// @param pk the 2,592-byte key.
    /// @param text the rendered ClearText.
    /// @param sig the 4,627-byte signature.
    function verifyKey(bytes memory pk, bytes memory text, bytes calldata sig) internal view {
        if (!QorePQC.verifyMemory(pk, sig, text)) revert BadSignature();
    }
}

/// @title PQCRefs
/// @notice The IPQCRefs pattern: both precompile addresses held as `immutable` values, so the full 20-byte forms
///         0x0000000000000000000000000000000000000a01 and ...0a02 appear (zero-padded to 32 bytes) in the runtime
///         code of every contract that inherits this. QorePQC's own constants compile to PUSH2 0x0a01 / 0x0a02, which
///         the organiser's "references a PQC precompile address" bytecode check may miss (DEPLOY_RUNBOOK, "Verified").
/// @dev Inherit it in every contract that calls a PQC precompile (KeelAccounts, Guardians,
///      KeelRender). The calls themselves still go through QorePQC's constants; the immutables are read
///      only by the getters, which is what keeps them in the runtime code. Checked by
///      pqgate.full_width_addresses_in_runtime_code on eth_getCode (immutables are filled in at deployment, so the
///      artifact's deployedBytecode shows zeros where they go).
abstract contract PQCRefs is IPQCRefs {
    /// @inheritdoc IPQCRefs
    /// @custom:authority ANY (view)
    address public immutable PQC_VERIFY;
    /// @inheritdoc IPQCRefs
    /// @custom:authority ANY (view)
    address public immutable PQC_KEY_STATUS;

    constructor() {
        PQC_VERIFY = QorePQC.VERIFY;
        PQC_KEY_STATUS = QorePQC.KEY_STATUS;
    }
}
