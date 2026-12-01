// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Test-only contracts for the live gates on Diana (testnet). Compiled by scripts/live/lib/compile.mjs with solc-js
// (same compiler and settings as hardhat.config.js), outside the Hardhat build, so the main compile is not touched.
// Nothing here is part of Keel. Every function is unrestricted on purpose.

import {QorePQC} from "../../../contracts/base/QorePQC.sol";

/// @notice Callee "B" for W4: a plain contract that is never listed in a window.
contract LiveCallee {
    uint256 public pings;

    event Pinged(address indexed from, uint256 value, uint256 n);

    function ping() external payable returns (uint256) {
        pings++;
        emit Pinged(msg.sender, msg.value, pings);
        return pings;
    }

    receive() external payable {}
}

/// @notice Caller "A" for W4/W5/W9: the only address listed in the scoped window.
contract LiveCaller {
    /// @dev Immutables, so the 20-byte precompile addresses appear in the runtime code (organiser check, IPQCRefs).
    address public immutable PQC_VERIFY;
    address public immutable PQC_KEY_STATUS;
    uint256 public calls;

    error InnerCallFailed(address target, bytes ret);
    error BadSignature();

    event Exec(address indexed target, uint256 value, bytes ret);
    event Verified(uint8 mode, uint256 msgLen, uint256 gasUsed);
    event KeyRead(address indexed account, uint256 keyLen, uint256 gasUsed);
    event Created(address child);

    constructor() {
        PQC_VERIFY = QorePQC.VERIFY;
        PQC_KEY_STATUS = QorePQC.KEY_STATUS;
    }

    /// @notice Call any target with any data and value (internal call from the allowed target). Reverts if it fails.
    function exec(address target, bytes calldata data, uint256 value) external payable returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) revert InnerCallFailed(target, ret);
        calls++;
        emit Exec(target, value, ret);
    }

    /// @notice STATICCALL pqcVerify (0x...0a01) through QorePQC, key in calldata. Reverts unless valid.
    function verify(bytes calldata pk, bytes calldata sig, bytes calldata m) external {
        uint256 g = gasleft();
        if (!QorePQC.verify(pk, sig, m)) revert BadSignature();
        calls++;
        emit Verified(0, m.length, g - gasleft());
    }

    /// @notice STATICCALL pqcKeyStatus (0x...0a02) then pqcVerify with the registered key. Reverts unless valid.
    function verifyByRef(address account, bytes calldata sig, bytes calldata m) external {
        uint256 g = gasleft();
        bytes memory pk = QorePQC.registeredKey(account);
        if (!QorePQC.verifyMemory(pk, sig, m)) revert BadSignature();
        calls++;
        emit Verified(1, m.length, g - gasleft());
    }

    /// @notice STATICCALL pqcKeyStatus only.
    function keyStatus(address account) external {
        uint256 g = gasleft();
        bytes memory k = QorePQC.registeredKey(account);
        calls++;
        emit KeyRead(account, k.length, g - gasleft());
    }

    /// @notice CREATE from inside the allowed target.
    function deployChild() external returns (address c) {
        c = address(new LiveCallee());
        calls++;
        emit Created(c);
    }

    receive() external payable {}
}

/// @notice W7 (pqcVerify gas in a real tx) and W14 (TSTORE/TLOAD in a real tx).
contract LivePqcHarness {
    address public immutable PQC_VERIFY;
    address public immutable PQC_KEY_STATUS;
    uint256 public okCount;
    bytes32 public lastMsgHash;
    uint256 public tAtStart;
    uint256 public tSeen;

    error BadSignature();

    event Checked(uint8 mode, uint256 msgLen, uint256 gasUsed);
    event Transient(uint256 atStart, uint256 seenBySelfCall, uint256 afterClear);

    constructor() {
        PQC_VERIFY = QorePQC.VERIFY;
        PQC_KEY_STATUS = QorePQC.KEY_STATUS;
    }

    /// @notice Key in calldata. Reverts (QorePQC.InvalidSignature) unless the signature verifies.
    function checkCalldata(bytes calldata pk, bytes calldata sig, bytes calldata m) external {
        uint256 g = gasleft();
        QorePQC.requireValid(pk, sig, m);
        uint256 used = g - gasleft();
        okCount++;
        lastMsgHash = keccak256(m);
        emit Checked(0, m.length, used);
    }

    /// @notice Key by reference: pqcKeyStatus(account), then pqcVerify. Reverts unless the signature verifies.
    function checkByRef(address account, bytes calldata sig, bytes calldata m) external {
        uint256 g = gasleft();
        bytes memory pk = QorePQC.registeredKey(account);
        if (!QorePQC.verifyMemory(pk, sig, m)) revert BadSignature();
        uint256 used = g - gasleft();
        okCount++;
        lastMsgHash = keccak256(m);
        emit Checked(1, m.length, used);
    }

    /// @notice TSTORE a value, read it back through an external self-call (TLOAD), clear it, record what was seen.
    ///         A second tx must see 0 at start (transient storage is per transaction).
    function tstoreRoundTrip(uint256 v) external {
        uint256 atStart;
        assembly { atStart := tload(0) }
        assembly { tstore(0, v) }
        uint256 seen = this.peek();
        assembly { tstore(0, 0) }
        uint256 afterClear = this.peek();
        tAtStart = atStart;
        tSeen = seen;
        emit Transient(atStart, seen, afterClear);
    }

    /// @notice TSTORE without clearing, so the next tx shows whether the slot survives the transaction.
    function tstoreLeave(uint256 v) external {
        uint256 atStart;
        assembly { atStart := tload(0) }
        assembly { tstore(0, v) }
        tAtStart = atStart;
        tSeen = this.peek();
        emit Transient(atStart, tSeen, v);
    }

    function peek() external view returns (uint256 x) {
        assembly { x := tload(0) }
    }
}
