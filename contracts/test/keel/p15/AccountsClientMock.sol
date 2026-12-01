// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelRender} from "../../../app/interfaces/IKeelRender.sol";
import {AssetId, DestType, PQAuth, Limits} from "../../../app/interfaces/KeelTypes.sol";
import {PQGate, PQCRefs} from "../../../app/lib/PQGate.sol";
import {QorePQC} from "../../../base/QorePQC.sol";
import {
    Unauthorized, NotOpen, AlreadyOpen, NoSession, AccountFrozen, Expired, DeadlineTooFar, NonceUsed, BadSessionEnd,
    OutsideNeedsPayee, BadSheet, PhoneKeyRequired
} from "../../../app/interfaces/KeelErrors.sol";

/// @title AccountsClientMock
/// @notice TEST ONLY (P15). Stands in for KeelAccounts (P13, not built yet) so the SDK client can be exercised end to
///         end: the functions the S1 client calls, with the exact IKeelAccounts signatures, the real strong-key check
///         (deadline -> nonce -> render(address(this), msg.sender, msg.data) through KeelRender -> PQGate, i.e. the
///         base QorePQC fail-closed precompile calls) and the session / freeze / sheet rules reduced to what a client
///         can observe. No value moves: effects are events. It does NOT implement limits, payees, holds or the
///         ledger, and does not claim to be IKeelAccounts.
contract AccountsClientMock is PQCRefs {
    uint64 internal constant MAX_SESSION_BLOCKS = 17_280;
    uint64 internal constant MAX_DEADLINE_AHEAD = 2_520;

    IKeelRender public immutable RENDER;
    mapping(address => bytes32) public pinnedKeyHash;
    mapping(address => bool) public isOpen;
    mapping(address => uint64) public sessionUntil;
    mapping(address => bool) public frozen;
    mapping(address => bytes32) public sheetTip;
    mapping(address => mapping(uint256 => uint256)) private _nonces;

    /// @notice Every accepted call: selector, whether the strong key signed it, and the hash of the verified text.
    event Called(address indexed account, bytes4 indexed selector, bool strong, bytes32 textHash, bytes args);

    constructor(IKeelRender r) {
        RENDER = r;
    }

    // ------------------------------------------------------------------ checks
    function _q(PQAuth calldata a) private returns (bytes32 textHash) {
        if (a.deadlineBlock < block.number) revert Expired();
        if (a.deadlineBlock > block.number + MAX_DEADLINE_AHEAD) revert DeadlineTooFar();
        uint256 w = a.nonce >> 8;
        uint256 bit = 1 << (a.nonce & 255);
        if (_nonces[msg.sender][w] & bit != 0) revert NonceUsed();
        _nonces[msg.sender][w] |= bit;
        bytes memory text = RENDER.render(address(this), msg.sender, msg.data);
        PQGate.verifyAccount(msg.sender, pinnedKeyHash[msg.sender], text, a.sig);
        return keccak256(text);
    }

    function _open() private view {
        if (!isOpen[msg.sender]) revert NotOpen();
    }

    function _notFrozen() private view {
        if (frozen[msg.sender]) revert AccountFrozen();
    }

    /// E when the signature is empty (session required), EQ otherwise.
    function _eOrEq(PQAuth calldata a) private returns (bool strong, bytes32 h) {
        _open();
        _notFrozen();
        if (a.sig.length == 0) {
            if (block.number > sessionUntil[msg.sender]) revert NoSession();
            return (false, bytes32(0));
        }
        return (true, _q(a));
    }

    function _eqOnly(PQAuth calldata a) private returns (bytes32) {
        _open();
        if (a.sig.length == 0) revert PhoneKeyRequired();
        return _q(a);
    }

    // ------------------------------------------------------------------ onboarding and sessions
    /// @custom:authority EQ by the key being pinned
    function open(bytes32 tip, address safe, PQAuth calldata a) external {
        if (isOpen[msg.sender]) revert AlreadyOpen();
        pinnedKeyHash[msg.sender] = keccak256(QorePQC.registeredKey(msg.sender));
        if (a.sig.length == 0) revert PhoneKeyRequired();
        bytes32 h = _q(a);
        isOpen[msg.sender] = true;
        sheetTip[msg.sender] = tip;
        emit Called(msg.sender, msg.sig, true, h, abi.encode(tip, safe));
    }

    /// @custom:authority EQ
    function startSession(uint64 untilBlock, PQAuth calldata a) external {
        _notFrozen();
        bytes32 h = _eqOnly(a);
        if (untilBlock <= block.number || untilBlock > block.number + MAX_SESSION_BLOCKS) revert BadSessionEnd();
        sessionUntil[msg.sender] = untilBlock;
        emit Called(msg.sender, msg.sig, true, h, abi.encode(untilBlock));
    }

    /// @custom:authority M
    function endSession() external {
        sessionUntil[msg.sender] = 0;
        emit Called(msg.sender, msg.sig, false, bytes32(0), "");
    }

    /// @custom:authority M
    function freeze() external {
        _open();
        frozen[msg.sender] = true;
        sessionUntil[msg.sender] = 0;
        emit Called(msg.sender, msg.sig, false, bytes32(0), "");
    }

    /// @custom:authority QR (reduced: the caller must be the account in this mock)
    function freezeFor(address account, PQAuth calldata a) external {
        if (account != msg.sender) revert Unauthorized();
        bytes32 h = _eqOnly(a);
        frozen[msg.sender] = true;
        sessionUntil[msg.sender] = 0;
        emit Called(msg.sender, msg.sig, true, h, "");
    }

    /// @custom:authority EQ
    function unfreeze(PQAuth calldata a) external {
        bytes32 h = _eqOnly(a);
        frozen[msg.sender] = false;
        emit Called(msg.sender, msg.sig, true, h, "");
    }

    // ------------------------------------------------------------------ money (events only)
    /// @custom:authority E / EQ
    function send(address to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, PQAuth calldata a) external returns (uint256) {
        (bool s, bytes32 h) = _eOrEq(a);
        emit Called(msg.sender, msg.sig, s, h, abi.encode(to, asset, amount, dest, memoHash));
        return 0;
    }

    /// @custom:authority E (payee only) / EQ
    function withdraw(address to, AssetId asset, uint256 amount, DestType dest, PQAuth calldata a) external returns (uint256) {
        (bool s, bytes32 h) = _eOrEq(a);
        if (!s && dest == DestType.NEW) revert OutsideNeedsPayee();
        emit Called(msg.sender, msg.sig, s, h, abi.encode(to, asset, amount, dest));
        return 0;
    }

    // ------------------------------------------------------------------ safety
    /// @custom:authority EQ
    function savePayee(address payee, bytes32 label, PQAuth calldata a) external returns (uint256) {
        _notFrozen();
        bytes32 h = _eqOnly(a);
        emit Called(msg.sender, msg.sig, true, h, abi.encode(payee, label));
        return 1;
    }

    /// @custom:authority M
    function removePayee(address payee) external {
        _open();
        emit Called(msg.sender, msg.sig, false, bytes32(0), abi.encode(payee));
    }

    /// @custom:authority M (empty signature: lower-only in KeelAccounts) / EQ
    function setLimits(Limits calldata l, PQAuth calldata a) external returns (uint256) {
        _open();
        bool s = a.sig.length != 0;
        bytes32 h = s ? _q(a) : bytes32(0);
        emit Called(msg.sender, msg.sig, s, h, abi.encode(l));
        return s ? 2 : 0;
    }

    /// @custom:authority E / EQ
    function cancel(uint256 heldId, PQAuth calldata a) external {
        _open();
        bool s = a.sig.length != 0;
        bytes32 h;
        if (s) h = _q(a);
        else if (block.number > sessionUntil[msg.sender]) revert NoSession();
        emit Called(msg.sender, msg.sig, s, h, abi.encode(heldId));
    }

    /// @custom:authority ANY
    function execute(uint256 heldId, bytes calldata content) external {
        emit Called(msg.sender, msg.sig, false, bytes32(0), abi.encode(heldId, content));
    }

    /// @custom:authority EQ
    function setSafeAccount(address safe, bytes32 tip, PQAuth calldata a) external returns (uint256) {
        _notFrozen();
        bytes32 h = _eqOnly(a);
        sheetTip[msg.sender] = tip;
        emit Called(msg.sender, msg.sig, true, h, abi.encode(safe, tip));
        return 0;
    }

    /// @custom:authority W (anyone with the next preimage)
    function sheetMove(address account, bytes32 preimage) external {
        if (sheetTip[account] == bytes32(0) || keccak256(abi.encodePacked("KEEL/SHEET/v1", account, preimage)) != sheetTip[account]) revert BadSheet();
        sheetTip[account] = preimage;
        frozen[account] = true;
        sessionUntil[account] = 0;
        emit Called(account, msg.sig, false, bytes32(0), abi.encode(preimage));
    }

    // ------------------------------------------------------------------ views
    /// @custom:authority ANY (view)
    function render(address account, bytes calldata call) external view returns (bytes memory) {
        return RENDER.render(address(this), account, call);
    }

    /// @custom:authority ANY (view)
    function nonceUsed(address account, uint256 nonce) external view returns (bool) {
        return _nonces[account][nonce >> 8] & (1 << (nonce & 255)) != 0;
    }
}
