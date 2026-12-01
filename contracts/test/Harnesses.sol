// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QorePQC} from "../base/QorePQC.sol";
import {PqMessage} from "../base/PqMessage.sol";
import {PqSignedActions} from "../base/PqSignedActions.sol";
import {SpendLimits} from "../base/SpendLimits.sol";
import {SealedClock} from "../base/SealedClock.sol";
import {Tickets} from "../base/Tickets.sol";

/// @notice Exposes {QorePQC} for tests.
contract PqcHarness {
    /// @notice Calls QorePQC.verify.
    function verify(bytes calldata pk, bytes calldata sig, bytes calldata m) external view returns (bool) {
        return QorePQC.verify(pk, sig, m);
    }

    /// @notice Calls QorePQC.requireValid.
    function requireValid(bytes calldata pk, bytes calldata sig, bytes calldata m) external view {
        QorePQC.requireValid(pk, sig, m);
    }

    /// @notice Calls QorePQC.registeredKey.
    function registeredKey(address a) external view returns (bytes memory) {
        return QorePQC.registeredKey(a);
    }

    /// @notice Calls QorePQC.verify and reports gas used by the call itself.
    function verifyGas(bytes calldata pk, bytes calldata sig, bytes calldata m) external view returns (bool ok, uint256 gasUsed) {
        uint256 g = gasleft();
        ok = QorePQC.verify(pk, sig, m);
        gasUsed = g - gasleft();
    }

    /// @notice Exposes the constants for tests.
    function constants() external pure returns (address v, address ks, uint256 pkLen, uint256 sigLen, uint256 minGas, bytes4 sv, bytes4 sk) {
        return (QorePQC.VERIFY, QorePQC.KEY_STATUS, QorePQC.PK_LEN, QorePQC.SIG_LEN, QorePQC.MIN_GAS, QorePQC.VERIFY_SELECTOR, QorePQC.KEY_STATUS_SELECTOR);
    }
}

/// @notice Minimal consumer of {PqSignedActions}: authenticates an action and records it. TEST ONLY (bind is open).
contract PqAuthHarness is PqSignedActions {
    mapping(address => bytes32) private _pkHash;

    /// @notice An authorised action was accepted.
    event Acted(address indexed account, bytes32 indexed actionType, bytes32 payloadHash, uint256 nonce);

    /// @notice Bind a key hash to an account. Unrestricted: test only.
    function bind(address account, bytes32 pkHash_) external {
        _pkHash[account] = pkHash_;
    }

    function _pkHashOf(address account) internal view override returns (bytes32) {
        return _pkHash[account];
    }

    /// @notice Authorise with a key supplied in calldata and bound by hash.
    function act(address account, bytes32 actionType, bytes32 payloadHash, uint256 nonce, uint64 deadlineBlock, bytes calldata pk, bytes calldata sig)
        external
    {
        _verifyAction(account, actionType, payloadHash, nonce, deadlineBlock, pk, sig);
        emit Acted(account, actionType, payloadHash, nonce);
    }

    /// @notice Authorise with the key registered with the chain for `account` (pqcKeyStatus).
    function actRegistered(address account, bytes32 actionType, bytes32 payloadHash, uint256 nonce, uint64 deadlineBlock, bytes calldata sig) external {
        _verifyActionRegistered(account, actionType, payloadHash, nonce, deadlineBlock, sig);
        emit Acted(account, actionType, payloadHash, nonce);
    }

    /// @notice The message this contract would verify for the given fields on the current chain.
    function messageFor(address account, bytes32 actionType, bytes32 payloadHash, uint256 nonce, uint64 deadlineBlock) external view returns (bytes memory) {
        return PqMessage.encode(address(this), account, actionType, payloadHash, nonce, deadlineBlock);
    }

    /// @notice Pure encoder with explicit chain id, for byte-for-byte parity tests with the SDK.
    function encodeWithChain(uint256 chainId, address verifyingContract, address account, bytes32 actionType, bytes32 payloadHash, uint256 nonce, uint64 deadlineBlock)
        external
        pure
        returns (bytes memory)
    {
        return PqMessage.encodeWithChain(chainId, verifyingContract, account, actionType, payloadHash, nonce, deadlineBlock);
    }
}

/// @notice Exposes {SpendLimits} with per-key storage. TEST ONLY.
contract SpendLimitsHarness {
    mapping(address => SpendLimits.Cap) public caps;
    mapping(address => SpendLimits.Spent) public spent;

    /// @notice Set a cap.
    function setCap(address key, uint128 perPeriod, uint32 periodSec) external {
        caps[key] = SpendLimits.Cap(perPeriod, periodSec);
    }

    /// @notice Spend against the cap.
    function spend(address key, uint256 amt) external {
        SpendLimits.spend(caps[key], spent[key], amt);
    }

    /// @notice Remaining allowance now.
    function remaining(address key) external view returns (uint256) {
        return SpendLimits.remaining(caps[key], spent[key]);
    }
}

/// @notice Exposes {SealedClock}: any call to touch() counts as a touch. TEST ONLY.
contract SealedClockHarness is SealedClock {
    /// @notice Touch the clock.
    function touch() external {
        _tick();
    }
}

/// @notice Exposes {Tickets}. TEST ONLY.
contract TicketsHarness {
    /// @notice Calls Tickets.rootOf.
    function rootOf(bytes16 treeId, uint64 i, bytes32 x, bytes calldata path) external view returns (bytes32) {
        return Tickets.rootOf(treeId, i, x, path);
    }
}
