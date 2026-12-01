// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QorePQC} from "../../../base/QorePQC.sol";
import {PQAuth} from "../../../app/interfaces/KeelTypes.sol";

/// @title SignStub
/// @notice Minimal stand-in for a Keel signed entry point, used to test the P00 kit before the real contracts exist.
///         `render(account, call)` returns bytes that depend on the call's arguments but never on `PQAuth.sig`;
///         `act` verifies the strong-key signature over them exactly as Keel does (registered key, real verify call). TEST ONLY.
contract SignStub {
    /// @notice Emitted by a successful {act}.
    event Acted(address indexed account, uint256 x, uint256 nonce);

    /// @notice Bytes the signer signs for `call` (selector + arguments of {act}); ignores the signature.
    /// @param account the account.
    /// @param call full calldata of {act}.
    /// @return text the signed bytes.
    function render(address account, bytes calldata call) external view returns (bytes memory text) {
        (uint256 x, PQAuth memory a) = abi.decode(call[4:], (uint256, PQAuth));
        return abi.encodePacked("STUB v1\n", block.chainid, address(this), account, x, a.nonce, a.deadlineBlock);
    }

    /// @notice Verify the caller's strong-key signature over the rendered bytes and emit an event.
    /// @param x an argument bound by the signature.
    /// @param a the authorisation (nonce, deadline, signature).
    function act(uint256 x, PQAuth calldata a) external {
        bytes memory text = this.render(msg.sender, msg.data);
        bytes memory pk = QorePQC.registeredKey(msg.sender);
        if (!QorePQC.verifyMemory(pk, a.sig, text)) revert QorePQC.InvalidSignature();
        emit Acted(msg.sender, x, a.nonce);
    }
}
