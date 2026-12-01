// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {
    AssetId,
    DestType,
    Authority,
    Limits,
    Allowances,
    HeldKind,
    HeldState,
    HeldItem,
    PayeeInfo,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    AlreadyWired,
    NotSavedPayee,
    BadDestination,
    LimitExceeded,
    BadLimits,
    CancelQuotaUsed,
    HeldNotExecutable,
    CannotCancel,
    PayeeExists,
    BadAmount,
    InsufficientBalance,
    BadSheet,
    NoSafeAccount
} from "./interfaces/KeelErrors.sol";
import {Buckets} from "./lib/Buckets.sol";
import {FixedPointMath} from "./lib/FixedPointMath.sol";

/// @title KeelPolicy
/// @notice The cap on what the wallet key (and, for 24 hours, both keys) can take: rolling limits, saved payees and
///         their 24 h activation and 7-day ramp, the held queue with escrow for anything above the instant allowance,
///         the recovery sheet and safe account, the wallet-key cancel quota, the account flags and the wallet-key debt
///         stock (ARCHITECTURE 6.3, 6.4). Holds no tokens; its KeelLedger holder address owns escrowed shares.
/// @dev Rules fixed here (each a tightening, never a loosening, of the architecture; see the P12 report):
///      - Rings: buckets 1-4 always day + 30 days, buckets 6, 7, 8 always day only (Buckets' one-mode rule).
///      - Nothing is ever uncharged. A cancelled or expired held outflow returns its escrow but not its `total`
///        charge (A6.3/6.4 say only that the escrow returns), so cancel-and-requeue cannot exceed any window.
///      - Limits are snapshotted from KeelParams.defaultLimits() at an account's first mutating touch (existing
///        accounts are unaffected by later default changes). KeelAccounts.open should call setLimits(account,
///        limitsOf(account), false) to pin them at open.
///      - Held delays are at least the kind's constant (a shorter `delay` is lengthened, never refused).
///      - At most MAX_PENDING_OUTFLOWS held SEND/WITHDRAW items per account, so clearOnMove (the sheet's rescue
///        path) always has bounded gas.
///      - A held item is ready from readyAt (inclusive) and an outflow is executable up to expiresAt (inclusive);
///        after that anyone may return its escrow with expire().
///      - Who may cancel each kind is re-checked here (A6.2 rows 10-11, 18, 20, 22-25, 27; D66).
contract KeelPolicy is IKeelPolicy {
    using Buckets for Buckets.Rolling;

    // ------------------------------------------------------------------ constants
    uint8 internal constant B_ENEW = 1;
    uint8 internal constant B_EPAYEE = 2;
    uint8 internal constant B_ESWAP = 3;
    uint8 internal constant B_ELOSS = 4;
    uint8 internal constant B_EBORROW = 5;
    uint8 internal constant B_QSTRANGER = 6;
    uint8 internal constant B_RAMP = 7;
    uint8 internal constant B_TOTAL = 8;

    /// @notice Most held outflows (SEND, WITHDRAW) pending at once per account.
    uint256 public constant MAX_PENDING_OUTFLOWS = 8;
    uint256 internal constant CANCEL_WINDOW = 30 days;
    /// @notice Hold of a SET_SAFE on an account past open() that has no safe account yet (replacing one: 14 days).
    uint64 public constant SAFE_FIRST_DELAY = 72 hours;
    bytes13 internal constant SHEET_DOMAIN = "KEEL/SHEET/v1";

    // ------------------------------------------------------------------ storage
    /// @dev Per-account state, packed. Limits fit 80 bits: the hard maximum 250,000 fUSD at 18 decimals is 2.5e23.
    struct Acct {
        // slot 0
        uint80 eNew;
        uint80 ePayee;
        uint80 eSwap;
        bool init; // limits snapshotted
        bool touched; // any mutating call for this account has happened (never cleared): the account is past open()
        // slot 1
        uint80 eBorrow;
        uint80 total;
        uint8 usesLeft;
        uint32 payeeEpoch;
        uint64 raiseBarAt; // a RAISE_LIMITS queued at or before this time never applies (lowering, clearOnMove)
        // slot 2
        address safe;
        bool autoRepay;
        // slot 3
        bytes32 tip;
        // slot 4
        address agent;
        // slot 5
        uint256 eDebt;
        // slot 6: times of the wallet key's last 3 cancels
        uint64[3] cancels;
    }

    struct PayeeRec {
        uint64 activeAt;
        uint64 rampEndsAt;
        uint64 itemId;
        bytes32 label;
    }

    struct Escrow {
        uint8 asset;
        uint248 shares;
    }

    /// @notice KeelLedger (escrow returns on cancel and expiry).
    IKeelLedger public immutable ledger;
    /// @notice KeelParams (default limits, fUSD unit).
    IKeelParams public immutable params;
    /// @notice One fUSD in base units (scale of every *_FUSD constant).
    uint256 public immutable unit;
    /// @notice The deployer, who wires the modules once.
    address public immutable deployer;

    /// @notice KeelAccounts: the only caller of almost every mutator.
    address public accounts;
    /// @notice Guardians: may queue recovery-type items and cancel (as G).
    address public guardians;
    /// @notice KeelCredit: may adjust the wallet-key debt stock.
    address public credit;

    uint256 internal _heldCount;
    mapping(address => Acct) internal _accts;
    mapping(address => mapping(uint256 => Buckets.Rolling)) internal _rings;
    mapping(address => mapping(address => Buckets.Rolling)) internal _ramp;
    mapping(address => mapping(uint32 => mapping(address => PayeeRec))) internal _payees;
    mapping(uint256 => address) internal _itemPayee;
    mapping(uint256 => HeldItem) internal _held;
    mapping(uint256 => Escrow) internal _escrow;
    mapping(address => uint256[]) internal _pendingOut;
    /// @notice Shares escrowed for pending held outflows, per asset (invariant I17: <= ledger shares of this).
    mapping(uint8 => uint256) public escrowTotal;

    /// @param ledger_ KeelLedger (address(0) only in tests that never escrow).
    /// @param params_ KeelParams (read for fusdUnit at deployment and default limits at first touch).
    constructor(address ledger_, address params_) {
        ledger = IKeelLedger(ledger_);
        params = IKeelParams(params_);
        unit = IKeelParams(params_).fusdUnit();
        deployer = msg.sender;
    }

    /// @notice One-time wiring of the modules allowed to mutate (KeelAccounts' constructor takes this contract, so
    ///         this one cannot take KeelAccounts in its own).
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    /// @param guardians_ Guardians (address(0) before M4).
    /// @param credit_ KeelCredit (address(0) before M3).
    function wire(address accounts_, address guardians_, address credit_) external {
        if (msg.sender != deployer || accounts != address(0)) revert AlreadyWired();
        if (accounts_ == address(0)) revert Unauthorized();
        accounts = accounts_;
        guardians = guardians_;
        credit = credit_;
    }

    modifier onlyAccounts() {
        if (msg.sender != accounts) revert Unauthorized();
        _;
    }

    // ================================================================== outflows and swaps

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function recordOutflow(address account, address to, uint256 valueUsd, DestType dest, Authority by, bool allowHold)
        external
        onlyAccounts
        returns (bool hold)
    {
        if (to == address(0) || to == account) revert BadDestination();
        Acct storage a = _acct(account);
        bool toPayee = dest == DestType.SAVED_PAYEE;
        uint64 rampEndsAt;
        if (toPayee) rampEndsAt = _activePayeeRamp(account, a.payeeEpoch, to);

        if (by == Authority.E) {
            if (toPayee) _chargeMonthly(account, B_EPAYEE, valueUsd, a.ePayee);
            else _chargeMonthly(account, B_ENEW, valueUsd, a.eNew);
        } else if (by == Authority.EQ) {
            if (toPayee) {
                if (block.timestamp < rampEndsAt) _chargeRamp(account, to, valueUsd);
            } else {
                hold = _chargeStranger(account, valueUsd, allowHold);
            }
        } else {
            revert Unauthorized();
        }
        _chargeTotal(account, valueUsd, a.total);
    }

    /// @dev Every outflow by any authority, day only (held items at queue time).
    function _chargeTotal(address account, uint256 v, uint256 dayLimit) internal {
        _rings[account][B_TOTAL].charge(v, dayLimit, B_TOTAL, block.timestamp);
    }

    /// @dev Reverts NotSavedPayee unless `to` is an active payee in this epoch; returns its ramp end.
    function _activePayeeRamp(address account, uint32 epoch, address to) internal view returns (uint64) {
        PayeeRec storage p = _payees[account][epoch][to];
        uint64 activeAt = p.activeAt;
        if (activeAt == 0 || block.timestamp < activeAt) revert NotSavedPayee();
        return p.rampEndsAt;
    }

    /// @dev Day + 30-day charge (30-day limit = 5 x daily) on ring `which`.
    function _chargeMonthly(address account, uint8 which, uint256 v, uint256 dayLimit) internal {
        _rings[account][which].charge(v, dayLimit, dayLimit * K.MONTH_MULTIPLIER, which, block.timestamp);
    }

    /// @dev EQ to a payee inside its 7-day ramp: 2,000 fUSD per rolling day per payee.
    function _chargeRamp(address account, address to, uint256 v) internal {
        _ramp[account][to].charge(v, K.PAYEE_RAMP_PER_DAY_FUSD * unit, B_RAMP, block.timestamp);
    }

    /// @dev EQ to a non-payee: instant within qStranger, else (if allowed) held without charging qStranger.
    function _chargeStranger(address account, uint256 v, bool allowHold) internal returns (bool hold) {
        Buckets.Rolling storage q = _rings[account][B_QSTRANGER];
        uint256 lim = K.Q_STRANGER_PER_DAY_FUSD * unit;
        if (allowHold && q.remaining(lim, block.timestamp) < v) return true;
        q.charge(v, lim, B_QSTRANGER, block.timestamp);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev AGENT swaps (M5) are charged like E swaps (conservative).
    /// @custom:authority KeelAccounts only
    function recordSwap(address account, uint256 notionalUsd, uint256 anchorLossUsd, Authority by)
        external
        onlyAccounts
    {
        uint256 t = block.timestamp;
        mapping(uint256 => Buckets.Rolling) storage r = _rings[account];
        if (by == Authority.E || by == Authority.AGENT) {
            uint256 s = _acct(account).eSwap;
            r[B_ESWAP].charge(notionalUsd, s, s * K.MONTH_MULTIPLIER, B_ESWAP, t);
            uint256 lossDay = (s * K.E_LOSS_OF_SWAP_BPS) / K.BPS;
            r[B_ELOSS].charge(anchorLossUsd, lossDay, lossDay * K.MONTH_MULTIPLIER, B_ELOSS, t);
        } else if (by == Authority.EQ) {
            r[B_QSTRANGER].charge(anchorLossUsd, K.Q_STRANGER_PER_DAY_FUSD * unit, B_QSTRANGER, t);
        } else {
            revert Unauthorized();
        }
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts and KeelCredit only
    function adjustEDebt(address account, uint256 increaseUsd, uint256 decreaseUsd) external {
        if (msg.sender != accounts && msg.sender != credit) revert Unauthorized(); // msg.sender is never address(0)
        Acct storage a = _acct(account);
        uint256 d = a.eDebt;
        d = decreaseUsd >= d ? 0 : d - decreaseUsd;
        if (increaseUsd != 0) {
            d += increaseUsd;
            if (d > a.eBorrow) revert LimitExceeded(B_EBORROW);
        }
        a.eDebt = d;
    }

    /// @inheritdoc IKeelPolicy
    /// @dev A cancel at time c occupies its slot while now <= c + 30 days, so no closed 30-day window holds 4.
    /// @custom:authority KeelAccounts only
    function useECancel(address account) external onlyAccounts {
        _touch(account);
        uint64[3] storage c = _accts[account].cancels;
        for (uint256 i; i < 3; ++i) {
            uint256 at = c[i];
            if (at == 0 || at + CANCEL_WINDOW < block.timestamp) {
                c[i] = uint64(block.timestamp);
                return;
            }
        }
        revert CancelQuotaUsed();
    }

    // ================================================================== payees

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function queuePayee(address account, address payee, bytes32 sealedLabelRef)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        if (payee == address(0) || payee == account) revert BadDestination();
        _touch(account);
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        if (p.activeAt != 0) revert PayeeExists();
        heldId = _queue(account, HeldKind.SAVE_PAYEE, abi.encode(payee, sealedLabelRef), K.HOLD_PAYEE);
        uint64 activeAt = _held[heldId].readyAt;
        p.activeAt = activeAt;
        p.rampEndsAt = activeAt + K.PAYEE_RAMP;
        p.itemId = uint64(heldId);
        p.label = sealedLabelRef;
        _itemPayee[heldId] = payee;
        emit PayeeSaved(account, payee, activeAt, sealedLabelRef);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Reverts NotSavedPayee if `payee` is neither pending nor active.
    /// @custom:authority KeelAccounts only
    function removePayee(address account, address payee) external onlyAccounts {
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        if (p.activeAt == 0) revert NotSavedPayee();
        uint256 id = p.itemId;
        HeldItem storage h = _held[id];
        if (h.state == HeldState.PENDING) {
            h.state = HeldState.CANCELLED;
            emit HeldCancelled(id, account, Authority.NONE);
        }
        delete _payees[account][_accts[account].payeeEpoch][payee];
        emit PayeeRemoved(account, payee);
    }

    // ================================================================== limits

    /// @inheritdoc IKeelPolicy
    /// @dev Applied now if no field increases (whatever `raise` says); applying voids every pending raise of the
    ///      account (it can no longer be executed, so a pending raise never overwrites a later lowering). An increase with raise == false reverts
    ///      BadLimits; with raise == true the whole new set is queued (RAISE_LIMITS, 48 h).
    /// @custom:authority KeelAccounts only (KeelAccounts decides E vs EQ)
    function setLimits(address account, Limits calldata l, bool raise)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        uint256 u = unit;
        if (
            l.eNewPerDayUsd > K.MAX_E_NEW_FUSD * u || l.ePayeePerDayUsd > K.MAX_E_PAYEE_FUSD * u
                || l.eSwapPerDayUsd > K.MAX_E_SWAP_FUSD * u || l.eBorrowMaxUsd > K.MAX_BORROW_LIMIT_FUSD * u
                || l.dailyTotalUsd > K.MAX_DAILY_TOTAL_FUSD * u
        ) revert BadLimits();
        Acct storage a = _acct(account);
        bool up = l.eNewPerDayUsd > a.eNew || l.ePayeePerDayUsd > a.ePayee || l.eSwapPerDayUsd > a.eSwap
            || l.eBorrowMaxUsd > a.eBorrow || l.dailyTotalUsd > a.total;
        if (!up) {
            _writeLimits(a, l);
            a.raiseBarAt = uint64(block.timestamp); // a lowering voids every raise queued until now
            emit LimitsChanged(account, l);
            return 0;
        }
        if (!raise) revert BadLimits();
        heldId = _queue(account, HeldKind.RAISE_LIMITS, abi.encode(l), K.HOLD_RAISE);
    }

    // ================================================================== held queue

    /// @inheritdoc IKeelPolicy
    /// @dev KeelAccounts may queue every kind except SAVE_PAYEE, RAISE_LIMITS and SET_SAFE (those are created only by
    ///      queuePayee, setLimits and setSafe, whose content this contract builds); Guardians only RECOVERY_GUARDIANS,
    ///      RECOVERY_LOST_KEY and ADOPT_KEY_GUARDIANS. `delay` below the kind's minimum is raised to it.
    /// @custom:authority KeelAccounts or Guardians only
    function queue(address account, HeldKind kind, bytes calldata content, uint64 delay)
        external
        returns (uint256 heldId)
    {
        if (msg.sender == accounts) {
            if (
                kind == HeldKind.NONE || kind == HeldKind.SAVE_PAYEE || kind == HeldKind.RAISE_LIMITS
                    || kind == HeldKind.SET_SAFE
            ) revert Unauthorized();
        } else if (msg.sender == guardians) {
            if (
                kind != HeldKind.RECOVERY_GUARDIANS && kind != HeldKind.RECOVERY_LOST_KEY
                    && kind != HeldKind.ADOPT_KEY_GUARDIANS
            ) revert Unauthorized();
        } else {
            revert Unauthorized();
        }
        if (account == address(0)) revert BadDestination();
        _touch(account);
        heldId = _queue(account, kind, content, delay);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Only in the block the item was queued, once, for a pending SEND/WITHDRAW, and only if this contract's
    ///      ledger shares of `asset` cover every pending escrow including this one.
    /// @custom:authority KeelAccounts only
    function setEscrow(uint256 heldId, AssetId asset, uint256 shares) external onlyAccounts {
        HeldItem storage h = _held[heldId];
        if (
            h.state != HeldState.PENDING || !_isOutflow(h.kind) || h.queuedAt != block.timestamp
                || _escrow[heldId].shares != 0
        ) revert HeldNotExecutable();
        if (shares == 0 || shares > type(uint248).max) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        uint256 tot = escrowTotal[a] + shares;
        (uint256 have,) = ledger.supplyOf(asset, address(this));
        if (have < tot) revert InsufficientBalance();
        escrowTotal[a] = tot;
        _escrow[heldId] = Escrow(a, uint248(shares));
    }

    /// @inheritdoc IKeelPolicy
    /// @dev SEND/WITHDRAW: the escrow record stays readable through escrowOf; the shares stay with escrowHolder()
    ///      for KeelAccounts to deliver in the same transaction. RAISE_LIMITS and SET_SAFE apply their content here.
    ///      SAVE_PAYEE has no effect (the payee is usable from activeAt). A RAISE_LIMITS queued before a
    ///      clearOnMove of the account is refused.
    /// @custom:authority KeelAccounts only
    function consume(uint256 heldId, bytes calldata content) external onlyAccounts returns (HeldItem memory item) {
        HeldItem storage h = _held[heldId];
        item = h;
        if (
            item.state != HeldState.PENDING || block.timestamp < item.readyAt
                || (item.expiresAt != 0 && block.timestamp > item.expiresAt) || keccak256(content) != item.contentHash
        ) revert HeldNotExecutable();
        h.state = HeldState.EXECUTED;
        address account = item.account;
        if (_isOutflow(item.kind)) {
            Escrow memory e = _escrow[heldId];
            if (e.shares == 0) revert HeldNotExecutable();
            escrowTotal[e.asset] -= e.shares;
            _removePending(account, heldId);
        } else if (item.kind == HeldKind.RAISE_LIMITS) {
            Acct storage a = _accts[account];
            if (item.queuedAt <= a.raiseBarAt) revert HeldNotExecutable();
            Limits memory l = abi.decode(content, (Limits));
            _writeLimits(a, l);
            emit LimitsChanged(account, l);
        } else if (item.kind == HeldKind.SET_SAFE) {
            // a 72 h item (queued while unset) may not REPLACE a safe account committed meanwhile before 14 days
            if (_accts[account].safe != address(0) && block.timestamp < uint256(item.queuedAt) + K.HOLD_SAFE) {
                revert HeldNotExecutable();
            }
            (address s, bytes32 tip) = abi.decode(content, (address, bytes32));
            _applySafe(account, s, tip);
        }
        emit HeldExecuted(heldId, account, item.kind);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Re-checks the cancel table: E any kind up to SET_SAFE; EQ and QR every kind; G (only from Guardians)
    ///      every kind except RECOVERY_GUARDIANS; ANY only an expired outflow. KeelAccounts must have charged
    ///      useECancel before an E cancel.
    /// @custom:authority KeelAccounts or Guardians only
    function cancel(uint256 heldId, Authority by) external returns (HeldItem memory item) {
        if (msg.sender == accounts) {
            if (by == Authority.G) revert CannotCancel();
        } else if (msg.sender == guardians) {
            if (by != Authority.G) revert CannotCancel();
        } else {
            revert Unauthorized();
        }
        HeldItem storage h = _held[heldId];
        item = h;
        if (item.state != HeldState.PENDING) revert HeldNotExecutable();
        if (!_mayCancel(item.kind, by, item.expiresAt)) revert CannotCancel();
        _cancel(heldId, h, by);
    }

    /// @notice Return the escrow of a held outflow that expired (7 days after readyAt) unexecuted.
    /// @custom:authority ANY
    /// @param heldId the item.
    function expire(uint256 heldId) external {
        HeldItem storage h = _held[heldId];
        if (h.state != HeldState.PENDING || h.expiresAt == 0 || block.timestamp <= h.expiresAt) {
            revert HeldNotExecutable();
        }
        _cancel(heldId, h, Authority.ANY);
    }

    // ================================================================== sheet and safe account

    /// @inheritdoc IKeelPolicy
    /// @dev Instant ONLY at open: on the account's very first mutating call (KeelAccounts.open calls setSafe before
    ///      anything else). Every later set or change is a SET_SAFE item: 72 h while no safe account is set, 14 days
    ///      when one is. The sheet always uses the committed safe account, so a pending item cannot be used by the
    ///      sheet before its delay. Refuses safe == 0 or the account itself (BadDestination) and a zero tip (BadSheet).
    ///      Applying resets the uses to 8.
    /// @custom:authority KeelAccounts only
    function setSafe(address account, address safeAccount, bytes32 sheetTip)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        if (safeAccount == address(0) || safeAccount == account) revert BadDestination();
        if (sheetTip == bytes32(0)) revert BadSheet();
        Acct storage a = _accts[account];
        if (!a.touched) {
            a.touched = true;
            _applySafe(account, safeAccount, sheetTip);
            return 0;
        }
        uint64 delay = a.safe == address(0) ? SAFE_FIRST_DELAY : K.HOLD_SAFE;
        heldId = _queue(account, HeldKind.SET_SAFE, abi.encode(safeAccount, sheetTip), delay);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev keccak256(abi.encodePacked("KEEL/SHEET/v1", account, preimage)) must equal the tip.
    /// @custom:authority KeelAccounts only
    function consumeSheet(address account, bytes32 preimage) external onlyAccounts returns (address safeAccount) {
        Acct storage a = _accts[account];
        safeAccount = a.safe;
        if (safeAccount == address(0)) revert NoSafeAccount();
        if (a.usesLeft == 0 || keccak256(abi.encodePacked(SHEET_DOMAIN, account, preimage)) != a.tip) revert BadSheet();
        a.tip = preimage;
        a.usesLeft -= 1;
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Cancels every pending held outflow of `from` (escrow back to `from`), clears payees (new epoch) and the
    ///      agent, and voids every pending raise. Limits are KEPT (never reset to the defaults, which could be higher
    ///      than the owner's own lowered limits). Buckets, eDebt, the cancel quota and the sheet stay. Only `from` is
    ///      written: nothing of the safe account's policy state changes.
    /// @custom:authority KeelAccounts only
    function clearOnMove(address from) external onlyAccounts {
        uint256[] storage list = _pendingOut[from];
        while (list.length != 0) {
            uint256 id = list[list.length - 1];
            _cancel(id, _held[id], Authority.NONE);
        }
        Acct storage a = _accts[from];
        a.payeeEpoch += 1;
        a.agent = address(0);
        a.raiseBarAt = uint64(block.timestamp);
    }

    // ================================================================== flags

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function setAutoRepay(address account, bool on) external onlyAccounts {
        _touch(account);
        _accts[account].autoRepay = on;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function setAgent(address account, address agent) external onlyAccounts {
        _touch(account);
        _accts[account].agent = agent;
    }

    // ================================================================== views

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function limitsOf(address account) public view returns (Limits memory l) {
        Acct storage a = _accts[account];
        if (!a.init) return params.defaultLimits();
        l = Limits(a.eNew, a.ePayee, a.eSwap, a.eBorrow, a.total);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function allowancesOf(address account) external view returns (Allowances memory al) {
        Limits memory l = limitsOf(account);
        uint256 t = block.timestamp;
        mapping(uint256 => Buckets.Rolling) storage r = _rings[account];
        uint256 m = K.MONTH_MULTIPLIER;
        (al.eNewDay, al.eNewMonth) = r[B_ENEW].remaining(l.eNewPerDayUsd, l.eNewPerDayUsd * m, t);
        (al.ePayeeDay, al.ePayeeMonth) = r[B_EPAYEE].remaining(l.ePayeePerDayUsd, l.ePayeePerDayUsd * m, t);
        (al.eSwapDay, al.eSwapMonth) = r[B_ESWAP].remaining(l.eSwapPerDayUsd, l.eSwapPerDayUsd * m, t);
        uint256 lossDay = (uint256(l.eSwapPerDayUsd) * K.E_LOSS_OF_SWAP_BPS) / K.BPS;
        (al.eLossDay, al.eLossMonth) = r[B_ELOSS].remaining(lossDay, lossDay * m, t);
        uint256 d = _accts[account].eDebt;
        al.eBorrowLeft = d >= l.eBorrowMaxUsd ? 0 : l.eBorrowMaxUsd - d;
        al.qStrangerDay = r[B_QSTRANGER].remaining(K.Q_STRANGER_PER_DAY_FUSD * unit, t);
        al.totalDay = r[B_TOTAL].remaining(l.dailyTotalUsd, t);
    }

    /// @notice What the payee's ramp ring would still accept today. Only EQ sends inside the ramp (before
    ///         rampEndsAt) are charged to it; after the ramp only the daily total applies.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payee the payee.
    /// @return left remaining ramp allowance.
    function rampLeftOf(address account, address payee) external view returns (uint256 left) {
        left = _ramp[account][payee].remaining(K.PAYEE_RAMP_PER_DAY_FUSD * unit, block.timestamp);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function payeeOf(address account, address payee) external view returns (PayeeInfo memory info) {
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        info = PayeeInfo(p.activeAt, p.rampEndsAt, p.label);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function isActivePayee(address account, address payee) external view returns (bool active) {
        uint64 at = _payees[account][_accts[account].payeeEpoch][payee].activeAt;
        active = at != 0 && block.timestamp >= at;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function heldItem(uint256 heldId) external view returns (HeldItem memory item) {
        item = _held[heldId];
    }

    /// @notice Number of held items ever queued (ids are 1..heldCount).
    /// @custom:authority ANY (view)
    /// @return n count.
    function heldCount() external view returns (uint256 n) {
        n = _heldCount;
    }

    /// @notice Pending held outflow ids of an account (at most MAX_PENDING_OUTFLOWS).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return ids the ids.
    function pendingOutflowsOf(address account) external view returns (uint256[] memory ids) {
        ids = _pendingOut[account];
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function sheetOf(address account) external view returns (address safeAccount, bytes32 sheetTip, uint8 usesLeft) {
        Acct storage a = _accts[account];
        return (a.safe, a.tip, a.usesLeft);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function flagsOf(address account) external view returns (bool autoRepay, address agent) {
        Acct storage a = _accts[account];
        return (a.autoRepay, a.agent);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function eDebtOf(address account) external view returns (uint256 eDebtUsd) {
        eDebtUsd = _accts[account].eDebt;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function escrowHolder() external view returns (address holder) {
        holder = address(this);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev The record stays after execution or cancellation; it is live only while the item is PENDING.
    /// @custom:authority ANY (view)
    function escrowOf(uint256 heldId) external view returns (AssetId asset, uint256 shares) {
        Escrow memory e = _escrow[heldId];
        return (AssetId.wrap(e.asset), e.shares);
    }

    /// @notice Outflow value for limits (A6.3, D10): amount x max(spot, pO, high24) / 1e18, rounded up. fUSD
    ///         (price 1e18 per base unit scaled) counts at face value.
    /// @custom:authority ANY (pure)
    /// @param amount amount in the asset's base units.
    /// @param spotWad pre-trade spot.
    /// @param pOWad speed-limited oracle price.
    /// @param high24Wad 24-hour high of pO.
    /// @return valueUsd value in fUSD base units.
    function outflowValueUsd(uint256 amount, uint256 spotWad, uint256 pOWad, uint256 high24Wad)
        external
        pure
        returns (uint256)
    {
        uint256 p = spotWad > pOWad ? spotWad : pOWad;
        if (high24Wad > p) p = high24Wad;
        return FixedPointMath.mulDivUp(amount, p, K.WAD);
    }

    // ================================================================== internals

    /// @dev The account's state with its limits snapshotted from the defaults on first touch.
    function _acct(address account) internal returns (Acct storage a) {
        a = _accts[account];
        if (!a.init) _writeLimits(a, params.defaultLimits());
        if (!a.touched) a.touched = true;
    }

    /// @dev The account is past open(): from now on setSafe is always held.
    function _touch(address account) internal {
        Acct storage a = _accts[account];
        if (!a.touched) a.touched = true;
    }

    function _writeLimits(Acct storage a, Limits memory l) internal {
        uint256 cap = type(uint80).max;
        if (
            l.eNewPerDayUsd > cap || l.ePayeePerDayUsd > cap || l.eSwapPerDayUsd > cap || l.eBorrowMaxUsd > cap
                || l.dailyTotalUsd > cap
        ) revert BadLimits();
        a.eNew = uint80(l.eNewPerDayUsd);
        a.ePayee = uint80(l.ePayeePerDayUsd);
        a.eSwap = uint80(l.eSwapPerDayUsd);
        a.init = true;
        a.eBorrow = uint80(l.eBorrowMaxUsd);
        a.total = uint80(l.dailyTotalUsd);
    }

    function _applySafe(address account, address s, bytes32 tip) internal {
        Acct storage a = _accts[account];
        a.safe = s;
        a.tip = tip;
        a.usesLeft = K.SHEET_USES;
        emit SafeAccountSet(account, s, tip);
    }

    function _queue(address account, HeldKind kind, bytes memory content, uint64 delay)
        internal
        returns (uint256 heldId)
    {
        uint64 minDelay = _minDelay(kind);
        if (delay < minDelay) delay = minDelay;
        uint64 nowT = uint64(block.timestamp);
        uint64 readyAt = nowT + delay;
        bool outflow = _isOutflow(kind);
        uint64 expiresAt = outflow ? readyAt + K.HOLD_OUTFLOW_EXPIRY : 0;
        heldId = ++_heldCount;
        _held[heldId] = HeldItem(account, kind, HeldState.PENDING, nowT, readyAt, expiresAt, keccak256(content));
        if (outflow) {
            uint256[] storage list = _pendingOut[account];
            if (list.length >= MAX_PENDING_OUTFLOWS) revert LimitExceeded(B_TOTAL);
            list.push(heldId);
        }
        emit Held(heldId, account, kind, readyAt, expiresAt, content);
    }

    function _cancel(uint256 heldId, HeldItem storage h, Authority by) internal {
        h.state = HeldState.CANCELLED;
        address account = h.account;
        HeldKind kind = h.kind;
        if (_isOutflow(kind)) {
            _removePending(account, heldId);
            Escrow memory e = _escrow[heldId];
            if (e.shares != 0) {
                escrowTotal[e.asset] -= e.shares;
                ledger.moveShares(AssetId.wrap(e.asset), address(this), account, e.shares);
            }
        } else if (kind == HeldKind.SAVE_PAYEE) {
            address payee = _itemPayee[heldId];
            mapping(address => PayeeRec) storage ps = _payees[account][_accts[account].payeeEpoch];
            if (ps[payee].itemId == heldId) {
                delete ps[payee];
                emit PayeeRemoved(account, payee);
            }
        }
        emit HeldCancelled(heldId, account, by);
    }

    function _removePending(address account, uint256 heldId) internal {
        uint256[] storage list = _pendingOut[account];
        uint256 n = list.length;
        for (uint256 i; i < n; ++i) {
            if (list[i] == heldId) {
                list[i] = list[n - 1];
                list.pop();
                return;
            }
        }
    }

    function _mayCancel(HeldKind kind, Authority by, uint64 expiresAt) internal view returns (bool) {
        if (by == Authority.EQ || by == Authority.QR) return true;
        if (by == Authority.E) return kind <= HeldKind.SET_SAFE;
        if (by == Authority.G) return kind != HeldKind.RECOVERY_GUARDIANS;
        if (by == Authority.ANY) return _isOutflow(kind) && block.timestamp > expiresAt;
        return false;
    }

    function _isOutflow(HeldKind kind) internal pure returns (bool) {
        return kind == HeldKind.SEND || kind == HeldKind.WITHDRAW;
    }

    function _minDelay(HeldKind kind) internal pure returns (uint64) {
        if (kind == HeldKind.SEND || kind == HeldKind.WITHDRAW) return K.HOLD_OUTFLOW;
        if (kind == HeldKind.SAVE_PAYEE) return K.HOLD_PAYEE;
        if (kind == HeldKind.RAISE_LIMITS) return K.HOLD_RAISE;
        if (kind == HeldKind.SET_GUARDIANS) return K.HOLD_GUARDIANS;
        if (kind == HeldKind.SET_SAFE) return SAFE_FIRST_DELAY;
        if (kind == HeldKind.RECOVERY_GUARDIANS) return K.HOLD_RECOVERY_G;
        if (kind == HeldKind.RECOVERY_LOST_KEY) return K.HOLD_LOST_KEY_G;
        if (kind == HeldKind.ADOPT_KEY_OLD) return K.HOLD_ADOPT_OLD;
        return K.HOLD_ADOPT_G; // ADOPT_KEY_GUARDIANS
    }
}
