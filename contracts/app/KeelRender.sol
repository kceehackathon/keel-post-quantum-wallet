// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelRender} from "./interfaces/IKeelRender.sol";
import {IKeelAccounts} from "./interfaces/IKeelAccounts.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {AssetId, DestType, PoolId} from "./interfaces/KeelTypes.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {WrongChain, Unauthorized} from "./interfaces/KeelErrors.sol";
import {QorePQC} from "../base/QorePQC.sol";
import {ClearText} from "./lib/ClearText.sol";
import {PQCRefs} from "./lib/PQGate.sol";

// Layout, so later phases add templates without touching R1 code:
//   KeelRenderBase  immutables, calldata readers, shared lines (header, amount + token, destination type)
//   KeelRenderR1    M1 templates and their selector table (_renderR1)
//   KeelRenderR2..4 (later) one abstract contract per phase with its own _renderRn, added to the inheritance list
//   KeelRender      the dispatcher: tries each phase's table in turn, else UnknownSelector
// If the contract outgrows EIP-170, the phases split into KeelRenderMoney / KeelRenderPeople behind a dispatcher
// (ARCHITECTURE 11) without changing any template function.

/// @title KeelRenderBase
/// @notice Shared state and helpers of the renderer. Reads only immutables and KeelLedger's append-only asset
///         registry; the one exception is OPEN ACCOUNT, whose Key line is the hash of the key registered on chain
///         (pqcKeyStatus) that open() pins, so this contract also holds the PQC addresses (PQCRefs).
abstract contract KeelRenderBase is PQCRefs {
    using ClearText for ClearText.Text;

    /// @notice The selector is not a signed function of a Keel verifying contract (or not rendered in this phase).
    error UnknownSelector(bytes4 selector);
    /// @notice The calldata is shorter than its ABI head, or a head word is not a clean value of its type.
    error BadCalldata();

    uint256 internal immutable CHAIN_ID;
    IKeelLedger internal immutable LEDGER;

    constructor(IKeelLedger ledger_) {
        uint256 id = _chainId();
        if (id != 9800 && id != 31337) revert WrongChain();
        CHAIN_ID = id;
        LEDGER = ledger_;
    }

    /// @dev Chain id at deployment; a test harness overrides it to render Diana texts locally.
    function _chainId() internal view virtual returns (uint256) {
        return block.chainid;
    }

    // ---------------------------------------------------------------- calldata readers
    // `c` is the full calldata (selector + arguments); word i is the i-th 32-byte head word after the selector.
    // Every reader refuses what Solidity's own ABI decoder refuses in the verifying contract (dirty high bits,
    // out-of-range enums, offsets outside the data), so both read the same values from the same bytes.

    function _w(bytes calldata c, uint256 i) internal pure returns (uint256 v) {
        uint256 o = 4 + 32 * i;
        if (c.length < o + 32) revert BadCalldata();
        assembly ("memory-safe") {
            v := calldataload(add(c.offset, o))
        }
    }

    function _addr(bytes calldata c, uint256 i) internal pure returns (address) {
        uint256 v = _w(c, i);
        if (v >> 160 != 0) revert BadCalldata();
        return address(uint160(v));
    }

    function _u8(bytes calldata c, uint256 i) internal pure returns (uint8) {
        uint256 v = _w(c, i);
        if (v > type(uint8).max) revert BadCalldata();
        return uint8(v);
    }

    function _u64(bytes calldata c, uint256 i) internal pure returns (uint64) {
        uint256 v = _w(c, i);
        if (v > type(uint64).max) revert BadCalldata();
        return uint64(v);
    }

    function _u128(bytes calldata c, uint256 i) internal pure returns (uint256) {
        uint256 v = _w(c, i);
        if (v > type(uint128).max) revert BadCalldata();
        return v;
    }

    function _dest(bytes calldata c, uint256 i) internal pure returns (DestType) {
        uint256 v = _w(c, i);
        if (v > uint256(type(DestType).max)) revert BadCalldata();
        return DestType(v);
    }

    /// @dev PQAuth (nonce, deadlineBlock, sig) whose offset is head word i. Reads nonce and deadline only; the
    ///      signature bytes are never read, so the text is the same with an empty and with a real signature.
    function _auth(bytes calldata c, uint256 i) internal pure returns (uint256 nonce, uint64 deadline) {
        uint256 off = _w(c, i);
        uint256 len = c.length - 4;
        if (off > len || len - off < 96) revert BadCalldata(); // the tuple's three head words must be present
        uint256 d;
        assembly ("memory-safe") {
            let p := add(add(c.offset, 4), off)
            nonce := calldataload(p)
            d := calldataload(add(p, 32))
        }
        if (d > type(uint64).max) revert BadCalldata();
        deadline = uint64(d);
    }

    // ---------------------------------------------------------------- shared lines

    function _begin(string memory tag, address app, address account) internal view returns (ClearText.Text memory) {
        return ClearText.begin(tag, CHAIN_ID, app, account);
    }

    /// @dev Symbol, decimals, token of an asset from the append-only registry (UnknownAsset if not listed).
    function _asset(uint8 id) internal view returns (string memory symbol, uint8 decimals, address token) {
        (token, symbol, decimals) = LEDGER.assetInfo(AssetId.wrap(id));
    }

    /// @dev "Amount <amt>" and "Token <addr>".
    function _amountToken(ClearText.Text memory t, uint8 asset, uint256 amount) internal view {
        (string memory sym, uint8 dec, address token) = _asset(asset);
        t.lineW("Amount ", 7);
        t.putAmount(amount, dec, sym);
        t.lineW("Token ", 6);
        t.putAddr(token);
    }

    /// @dev "Destination type SAVED PAYEE" or the NEW line with its rule.
    function _destLine(ClearText.Text memory t, DestType d) internal pure {
        if (d == DestType.SAVED_PAYEE) t.lineW("Destination type SAVED PAYEE", 28);
        else t.line("Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)");
    }

    /// @dev For relayed (QR) calls the account is an argument: it must be the account rendered.
    function _sameAccount(bytes calldata c, uint256 i, address account) internal pure {
        if (_addr(c, i) != account) revert Unauthorized();
    }
}

/// @title KeelRenderR1
/// @notice M1 templates (ARCHITECTURE 7.4): OPEN ACCOUNT, START SESSION, FREEZE, UNFREEZE, SEND, WITHDRAW,
///         CREATE PAY LINK, SAVE PAYEE, SET LIMITS, CANCEL, SET SAFE ACCOUNT.
abstract contract KeelRenderR1 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R1. found = false means "not an R1 selector".
    function _renderR1(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.send.selector) return (true, _send(app, account, c));
        if (s == IKeelAccounts.withdraw.selector) return (true, _withdraw(app, account, c));
        if (s == IKeelAccounts.startSession.selector) return (true, _startSession(app, account, c));
        if (s == IKeelAccounts.createLink.selector) return (true, _createLink(app, account, c));
        if (s == IKeelAccounts.cancel.selector) return (true, _cancel(app, account, c, 0));
        if (s == IKeelAccounts.cancelFor.selector) {
            _sameAccount(c, 0, account);
            return (true, _cancel(app, account, c, 1));
        }
        if (s == IKeelAccounts.freezeFor.selector) {
            _sameAccount(c, 0, account);
            return (true, _noFields("FREEZE", app, account, c, 1));
        }
        if (s == IKeelAccounts.unfreeze.selector) return (true, _noFields("UNFREEZE", app, account, c, 0));
        if (s == IKeelAccounts.savePayee.selector) return (true, _savePayee(app, account, c));
        if (s == IKeelAccounts.setLimits.selector) return (true, _setLimits(app, account, c));
        if (s == IKeelAccounts.setSafeAccount.selector) return (true, _setSafeAccount(app, account, c));
        if (s == IKeelAccounts.open.selector) return (true, _open(app, account, c));
        return (false, "");
    }

    /// open(bytes32 sheetTip, address safeAccount, PQAuth a)
    function _open(address app, address account, bytes calldata c) private view returns (bytes memory) {
        bytes32 tip = bytes32(_w(c, 0));
        address safe = _addr(c, 1);
        (uint256 n, uint64 dl) = _auth(c, 2);
        bytes32 keyHash = keccak256(QorePQC.registeredKey(account)); // the key open() pins (fail-closed read)
        ClearText.Text memory t = _begin("OPEN ACCOUNT", app, account);
        t.lineW("Key ", 4);
        t.putHash(keyHash);
        t.lineW("Recovery sheet tip ", 19);
        t.putHashOrNone(tip);
        t.lineW("Safe account ", 13);
        t.putAddrOrNone(safe);
        return t.finish(n, dl);
    }

    /// startSession(uint64 untilBlock, PQAuth a)
    function _startSession(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint64 until = _u64(c, 0);
        (uint256 n, uint64 dl) = _auth(c, 1);
        ClearText.Text memory t = _begin("START SESSION", app, account);
        t.lineW("Wallet key may act until block ", 31);
        t.putUint(until);
        return t.finish(n, dl);
    }

    /// freezeFor(address account, PQAuth a) and unfreeze(PQAuth a): no fields.
    function _noFields(string memory tag, address app, address account, bytes calldata c, uint256 authWord) private view returns (bytes memory) {
        (uint256 n, uint64 dl) = _auth(c, authWord);
        return _begin(tag, app, account).finish(n, dl);
    }

    /// send(address to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, PQAuth a)
    function _send(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address to = _addr(c, 0);
        uint8 asset = _u8(c, 1);
        uint256 amount = _w(c, 2);
        DestType d = _dest(c, 3);
        bytes32 memo = bytes32(_w(c, 4));
        (uint256 n, uint64 dl) = _auth(c, 5);
        ClearText.Text memory t = _begin("SEND", app, account);
        _amountToken(t, asset, amount);
        t.lineW("To ", 3);
        t.putAddr(to);
        _destLine(t, d);
        t.lineW("Memo ", 5);
        t.putHashOrNone(memo);
        return t.finish(n, dl);
    }

    /// withdraw(address to, AssetId asset, uint256 amount, DestType dest, PQAuth a)
    function _withdraw(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address to = _addr(c, 0);
        uint8 asset = _u8(c, 1);
        uint256 amount = _w(c, 2);
        DestType d = _dest(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("WITHDRAW", app, account);
        _amountToken(t, asset, amount);
        t.lineW("To ", 3);
        t.putAddr(to);
        _destLine(t, d);
        t.line("Leaves Keel to an outside address");
        return t.finish(n, dl);
    }

    /// createLink(AssetId asset, uint256 amount, bytes32 secretHash, PQAuth a)
    function _createLink(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 asset = _u8(c, 0);
        uint256 amount = _w(c, 1);
        bytes32 secretHash = bytes32(_w(c, 2));
        (uint256 n, uint64 dl) = _auth(c, 3);
        ClearText.Text memory t = _begin("CREATE PAY LINK", app, account);
        _amountToken(t, asset, amount);
        t.lineW("Link ", 5);
        t.putHash(secretHash);
        return t.finish(n, dl);
    }

    /// savePayee(address payee, bytes32 sealedLabelRef, PQAuth a)
    function _savePayee(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address payee = _addr(c, 0);
        bytes32 label = bytes32(_w(c, 1));
        (uint256 n, uint64 dl) = _auth(c, 2);
        ClearText.Text memory t = _begin("SAVE PAYEE", app, account);
        t.lineW("Payee ", 6);
        t.putAddr(payee);
        t.lineW("Label ", 6);
        t.putHashOrNone(label);
        t.line("Usable 24 hours after this is included; first 7 days at most 2000.00 fUSD a day");
        return t.finish(n, dl);
    }

    /// setLimits(Limits l, PQAuth a); Limits = five uint128 fUSD amounts, inline in the head.
    function _setLimits(address app, address account, bytes calldata c) private view returns (bytes memory) {
        (uint256 n, uint64 dl) = _auth(c, 5);
        (string memory sym, uint8 dec, ) = _asset(0); // fUSD
        ClearText.Text memory t = _begin("SET LIMITS", app, account);
        _limit(t, "To new people per day ", 22, _u128(c, 0), dec, sym);
        _limit(t, "To saved payees per day ", 24, _u128(c, 1), dec, sym);
        _limit(t, "Swaps per day ", 14, _u128(c, 2), dec, sym);
        _limit(t, "Borrowing limit (all debt) ", 27, _u128(c, 3), dec, sym);
        _limit(t, "All sending per day ", 20, _u128(c, 4), dec, sym);
        t.line("Any raise takes effect only after 48 hours, cancellable");
        return t.finish(n, dl);
    }

    function _limit(ClearText.Text memory t, bytes32 label, uint256 n, uint256 v, uint8 dec, string memory sym) private pure {
        t.lineW(label, n);
        t.putAmount(v, dec, sym);
    }

    /// cancel(uint256 heldId, PQAuth a) (first = 0) and cancelFor(address account, uint256 heldId, PQAuth a) (first = 1)
    function _cancel(address app, address account, bytes calldata c, uint256 first) private view returns (bytes memory) {
        uint256 id = _w(c, first);
        (uint256 n, uint64 dl) = _auth(c, first + 1);
        ClearText.Text memory t = _begin("CANCEL", app, account);
        t.lineW("Cancel held item ", 17);
        t.putUint(id);
        return t.finish(n, dl);
    }

    /// setSafeAccount(address safeAccount, bytes32 sheetTip, PQAuth a)
    function _setSafeAccount(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address safe = _addr(c, 0);
        bytes32 tip = bytes32(_w(c, 1));
        (uint256 n, uint64 dl) = _auth(c, 2);
        ClearText.Text memory t = _begin("SET SAFE ACCOUNT", app, account);
        t.lineW("Safe account ", 13);
        t.putAddr(safe);
        t.lineW("Recovery sheet tip ", 19);
        t.putHash(tip);
        t.line("Replacing an existing safe account waits 14 days");
        return t.finish(n, dl);
    }
}

/// @dev KeelLedger's wired KeelPools (a public variable of KeelLedger, set once at wire; not in the frozen IKeelLedger).
interface ILedgerPools {
    function pools() external view returns (address);
}

/// @title KeelRenderR2
/// @notice M2 templates (ARCHITECTURE 7.4): SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL. The pool's X asset
///         is read from KeelPools (the pool KeelLedger was wired with, once), whose pool -> asset mapping is fixed at
///         listing and never changes, like the asset registry; so the text still depends only on the calldata.
abstract contract KeelRenderR2 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R2. found = false means "not an R2 selector".
    function _renderR2(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.swap.selector) return (true, _swapText(app, account, c));
        if (s == IKeelAccounts.addLiquidity.selector) return (true, _addText(app, account, c));
        if (s == IKeelAccounts.removeLiquidity.selector) return (true, _removeText(app, account, c));
        if (s == IKeelAccounts.zapIn.selector) return (true, _zapText(app, account, c));
        return (false, "");
    }

    function _bool(bytes calldata c, uint256 i) private pure returns (bool) {
        uint256 v = _w(c, i);
        if (v > 1) revert BadCalldata();
        return v == 1;
    }

    /// @dev "Pool <SYM>/<fUSD symbol>" and "Pool token <X token address>" for pool id p; returns the X asset id.
    ///      The token address makes the text injective in the pool: each pool has exactly one X asset, each asset
    ///      one token address, and the fUSD side is always asset 0 (FORMAL_SAFETY C5).
    function _poolLine(ClearText.Text memory t, uint8 p) private view returns (uint8 x) {
        x = AssetId.unwrap(IKeelPools(ILedgerPools(address(LEDGER)).pools()).pool(PoolId.wrap(p)).x);
        (string memory sx,, address tx_) = _asset(x);
        (string memory su,,) = _asset(0);
        t.lineW("Pool ", 5);
        t.putSymbol(sx);
        t.put("/");
        t.putSymbol(su);
        t.lineW("Pool token ", 11);
        t.putAddr(tx_);
    }

    function _amountLine(ClearText.Text memory t, bytes32 label, uint256 n, uint8 asset, uint256 amount) private view {
        (string memory sym, uint8 dec,) = _asset(asset);
        t.lineW(label, n);
        t.putAmount(amount, dec, sym);
    }

    /// swap(PoolId p, bool buyX, uint256 amountIn, uint256 minOut, PQAuth a)
    function _swapText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        bool buyX = _bool(c, 1);
        uint256 amountIn = _w(c, 2);
        uint256 minOut = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("SWAP", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Pay ", 4, buyX ? 0 : x, amountIn);
        _amountLine(t, "Receive at least ", 17, buyX ? x : 0, minOut);
        return t.finish(n, dl);
    }

    /// addLiquidity(PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, PQAuth a)
    function _addText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        uint256 maxX = _w(c, 1);
        uint256 maxU = _w(c, 2);
        uint256 minLP = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("ADD LIQUIDITY", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Add at most ", 12, x, maxX);
        _amountLine(t, "Add at most ", 12, 0, maxU);
        t.lineW("Receive at least ", 17);
        t.putUint(minLP);
        t.put(" pool units");
        return t.finish(n, dl);
    }

    /// removeLiquidity(PoolId p, uint256 lp, uint256 minX, uint256 minU, PQAuth a)
    function _removeText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        uint256 lp = _w(c, 1);
        uint256 minX = _w(c, 2);
        uint256 minU = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("REMOVE LIQUIDITY", app, account);
        uint8 x = _poolLine(t, p);
        t.lineW("Remove ", 7);
        t.putUint(lp);
        t.put(" pool units");
        _amountLine(t, "Receive at least ", 17, x, minX);
        _amountLine(t, "Receive at least ", 17, 0, minU);
        return t.finish(n, dl);
    }

    /// zapIn(PoolId p, bool fromX, uint256 amountIn, uint256 minLP, PQAuth a)
    function _zapText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        bool fromX = _bool(c, 1);
        uint256 amountIn = _w(c, 2);
        uint256 minLP = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("ZAP INTO POOL", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Pay ", 4, fromX ? x : 0, amountIn);
        t.lineW("Receive at least ", 17);
        t.putUint(minLP);
        t.put(" pool units");
        return t.finish(n, dl);
    }
}

/// @title KeelRenderR3
/// @notice M3 templates (ARCHITECTURE 7.4, with the plain risk lines P13 A3 adds): BORROW and COLLATERAL, the two
///         strong-key A3 actions (repay, setAutoRepay and liquidate take no signature). Pool symbols
///         come from the same KeelPools registry as R2 (fixed at listing), so the text depends only on the calldata.
abstract contract KeelRenderR3 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R3. found = false means "not an R3 selector".
    function _renderR3(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.borrow.selector) return (true, _borrowText(app, account, c));
        if (s == IKeelAccounts.setCollateral.selector) return (true, _collateralText(app, account, c));
        return (false, "");
    }

    function _flag(bytes calldata c, uint256 i) private pure returns (bool) {
        uint256 v = _w(c, i);
        if (v > 1) revert BadCalldata();
        return v == 1;
    }

    /// borrow(AssetId asset, uint256 amount, PQAuth a)
    function _borrowText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 asset = _u8(c, 0);
        uint256 amount = _w(c, 1);
        (uint256 n, uint64 dl) = _auth(c, 2);
        (string memory sym, uint8 dec, address token) = _asset(asset);
        ClearText.Text memory t = _begin("BORROW", app, account);
        t.lineW("Borrow ", 7);
        t.putAmount(amount, dec, sym);
        t.lineW("Token ", 6);
        t.putAddr(token);
        t.line("If this account's health falls below 1.00, its collateral can be sold to repay the debt");
        return t.finish(n, dl);
    }

    /// setCollateral(CollateralRef c, bool on, PQAuth a); CollateralRef = (uint8 id, bool isPool), inline in the head.
    function _collateralText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 id = _u8(c, 0);
        bool isPool = _flag(c, 1);
        bool on = _flag(c, 2);
        (uint256 n, uint64 dl) = _auth(c, 3);
        ClearText.Text memory t = _begin("COLLATERAL", app, account);
        t.lineW("Collateral ", 11);
        if (isPool) {
            (string memory sx,, address tx_) = _asset(AssetId.unwrap(IKeelPools(ILedgerPools(address(LEDGER)).pools()).pool(PoolId.wrap(id)).x));
            (string memory su,,) = _asset(0);
            t.putSymbol(sx);
            t.put("/");
            t.putSymbol(su);
            t.put(" pool units");
            t.lineW("Pool token ", 11);
            t.putAddr(tx_);
        } else {
            (string memory sym,, address token) = _asset(id);
            t.putSymbol(sym);
            t.lineW("Token ", 6);
            t.putAddr(token);
        }
        t.lineW("Use as collateral ", 18);
        t.putBool(on);
        if (on) t.line("If this account's health falls below 1.00, this collateral can be sold to repay its debt");
        return t.finish(n, dl);
    }

}

/// @title KeelRender
/// @notice Renders the ClearText of every signed Keel call (ARCHITECTURE 7). KeelAccounts verifies signatures over
///         render(address(this), account, msg.data), the same function the Approver queries by eth_call, so text
///         and verified bytes cannot diverge. The JS mirror is sdk/keel/render.js (parity test L6).
contract KeelRender is IKeelRender, KeelRenderR1, KeelRenderR2, KeelRenderR3 {
    using ClearText for ClearText.Text;

    /// @param ledger_ KeelLedger (append-only asset registry).
    constructor(IKeelLedger ledger_) KeelRenderBase(ledger_) {}

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view, pure function of the arguments, immutables and the append-only registry)
    function render(address app, address account, bytes calldata call) external view returns (bytes memory text) {
        if (call.length < 4) revert BadCalldata();
        bytes4 s = bytes4(call[:4]);
        bool found;
        (found, text) = _renderR1(s, app, account, call);
        if (!found) (found, text) = _renderR2(s, app, account, call);
        if (!found) (found, text) = _renderR3(s, app, account, call);
        // R4: if (!found) (found, text) = _renderR4(s, app, account, call); ...
        if (!found) revert UnknownSelector(s);
    }

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view)
    function renderNewKey(address app, address account, bytes32 oldKeyHash, bytes32 newKeyHash, uint256 nonce, uint64 deadlineBlock)
        external
        view
        returns (bytes memory text)
    {
        ClearText.Text memory t = _begin("NEW KEY POSSESSION", app, account);
        t.lineW("Old key ", 8);
        t.putHash(oldKeyHash);
        t.lineW("New key ", 8);
        t.putHash(newKeyHash);
        return t.finish(nonce, deadlineBlock);
    }

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view)
    function assetInfo(uint8 asset) external view returns (string memory symbol, uint8 decimals, address token) {
        return _asset(asset);
    }

    /// @notice The chain id printed on line 2 (fixed at deployment).
    /// @custom:authority ANY (view)
    /// @return id 9800 or 31337.
    function chainId() external view returns (uint256 id) {
        return CHAIN_ID;
    }

    /// @notice The KeelLedger whose registry supplies symbols, decimals and token addresses.
    /// @custom:authority ANY (view)
    /// @return ledger the address.
    function ledger() external view returns (address) {
        return address(LEDGER);
    }
}
