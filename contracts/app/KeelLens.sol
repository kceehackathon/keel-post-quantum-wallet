// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelLens} from "./interfaces/IKeelLens.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelCredit} from "./interfaces/IKeelCredit.sol";
import {IClaimDesk} from "./interfaces/IClaimDesk.sol";
import {IDepositBoxFactory} from "./interfaces/IDepositBox.sol";
import {IGuardians} from "./interfaces/IGuardians.sol";
import {
    AssetId,
    PoolId,
    AccountView,
    MarketState,
    PoolState,
    OracleView,
    HeldItem,
    HeldState,
    Health,
    Allowances,
    PayeeInfo,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {FixedPointMath} from "./lib/FixedPointMath.sol";
import {QorePQC} from "../base/QorePQC.sol";

/// @dev The module getters KeelAccounts exposes as public immutables and views (not part of IKeelAccounts).
interface IAccountsModules {
    function LEDGER() external view returns (address);
    function POLICY() external view returns (address);
    function POOLS() external view returns (address);
    function CREDIT() external view returns (address);
    function DESK() external view returns (address);
    function GUARDIANS() external view returns (address);
    function PARAMS() external view returns (address);
    function isOpen(address account) external view returns (bool);
    function pinnedKeyHash(address account) external view returns (bytes32);
    function sessionUntil(address account) external view returns (uint64);
    function frozenUntil(address account) external view returns (uint64);
}

/// @dev Public getters of the merged contracts that their frozen interfaces do not list.
interface IPolicyViews {
    function heldCount() external view returns (uint256);
    function rampLeftOf(address account, address payee) external view returns (uint256);
}

interface ILedgerViews {
    function boxFactory() external view returns (address);
}

interface IDeskViews {
    function claimCount() external view returns (uint256);
}

/// @title KeelLens
/// @notice Read-only aggregation for the web app, the Approver and the indexer. Holds no money, changes no state, and
///         is never a transaction target. The figures it returns are the figures the contracts themselves enforce:
///         every allowance comes from KeelPolicy's own rolling-bucket accounting (the same code that refuses a send),
///         every balance from KeelLedger's accrued share value.
/// @dev Milestone M1 (pools, credit and guardians are not deployed). Their parts return zero or empty through paths
///      that never revert while the module address is zero; each is a clearly marked hook (`_pools`, `_credit`,
///      `_guardians`, search for "M2", "M3", "M4") that fills in when the module exists. Calling any function with an
///      address that is unknown, never opened or closed returns zeros and does not revert. No function writes state
///      (all are `view`).
///      Extra views beyond the frozen IKeelLens (listed in the P45 report with the screen that needs each):
///      depositBoxOf, sessionOf, safetyOf, payeeStatusOf, heldDetailsOf, heldPage, claimsOf.
contract KeelLens is IKeelLens {
    // ------------------------------------------------------------------ extra view types
    /// @notice Wallet-key session and freeze state (the "Logged in, 5 h 41 m left" line and the log-in gate).
    struct SessionInfo {
        bool open; // account is opened and not closed
        bool walletKeyCanAct; // open, not frozen, session running at this block
        uint64 sessionUntilBlock;
        uint64 blocksLeft; // 0 when none
        uint64 frozenUntil; // 0 = not frozen; type(uint64).max = until the owner unfreezes
        bool frozen;
    }

    /// @notice Safe account, recovery sheet and the account flags (Safety screen).
    struct SafetyInfo {
        bool hasSafeAccount;
        address safeAccount;
        uint8 sheetUsesLeft;
        bool autoRepay;
        address agent;
        uint256 walletKeyDebtUsd;
        uint8 guardianK;
        uint8 guardianN;
    }

    /// @notice A saved payee as the policy sees it (Safety and Send screens).
    struct PayeeStatus {
        address payee;
        PayeeInfo info; // activeAt 0 = not saved
        bool active; // usable right now
        bool pending; // saved, activation not yet reached
        bool inRamp; // active and still inside the 7-day ramp
        uint256 rampLeft; // strong-key allowance left to this payee today (meaningful only while inRamp)
    }

    /// @notice A pending held item with what the contracts can tell about its content (Home "waiting" list).
    /// @dev The content bytes themselves exist only in the Held event (the policy stores their hash). For outflows the
    ///      escrowed asset and its value now are stored and returned here.
    struct HeldDetail {
        uint256 id;
        HeldItem item;
        AssetId escrowAsset;
        uint256 escrowAmount; // value now of the escrowed shares (0 for items that escrow nothing)
    }

    /// @notice An unclaimed claimable or link as ClaimDesk records it (Home "money waiting", Send "cancel a link").
    struct ClaimView {
        uint256 id;
        address from;
        address to; // address(0) for a pay link
        AssetId asset;
        uint256 amount;
        uint64 expiresAt;
        bool incoming; // `to` is the queried account
    }

    // ------------------------------------------------------------------ constants
    /// @notice Most ids `heldOf` looks at (newest first) in one call; `heldPage` continues from a cursor.
    uint256 public constant HELD_SCAN_CAP = 5_000;
    /// @notice Most rows any list view returns.
    uint256 public constant MAX_ROWS = 100;

    // ------------------------------------------------------------------ modules (immutable, read from KeelAccounts)
    /// @notice KeelAccounts (the only constructor argument; every other module is read from it).
    address public immutable ACCOUNTS;
    IKeelLedger internal immutable LEDGER;
    IKeelPolicy internal immutable POLICY;
    IClaimDesk internal immutable DESK;
    IKeelParams internal immutable PARAMS;
    /// @notice KeelPools (address(0) before M2).
    address public immutable POOLS;
    /// @notice KeelCredit (address(0) before M3).
    address public immutable CREDIT;
    /// @notice Guardians (address(0) before M4).
    address public immutable GUARDIANS;

    /// @param accounts_ KeelAccounts of this deployment.
    constructor(address accounts_) {
        IAccountsModules a = IAccountsModules(accounts_);
        ACCOUNTS = accounts_;
        LEDGER = IKeelLedger(a.LEDGER());
        POLICY = IKeelPolicy(a.POLICY());
        DESK = IClaimDesk(a.DESK());
        PARAMS = IKeelParams(a.PARAMS());
        POOLS = a.POOLS();
        CREDIT = a.CREDIT();
        GUARDIANS = a.GUARDIANS();
    }

    // ================================================================== IKeelLens

    /// @inheritdoc IKeelLens
    /// @dev A not-opened or closed account gets an all-zero view except `opened`, `closed` and `pinnedKeyHash`.
    function accountView(address account) external view returns (AccountView memory v) {
        IAccountsModules acc = IAccountsModules(ACCOUNTS);
        bytes32 pk = acc.pinnedKeyHash(account);
        bool open = acc.isOpen(account);
        v.opened = open || pk != bytes32(0);
        v.closed = v.opened && !open;
        v.pinnedKeyHash = pk;
        if (!open) return v;

        v.sessionUntilBlock = acc.sessionUntil(account);
        v.frozenUntil = acc.frozenUntil(account);
        v.chainKeyMatches = _chainKeyMatches(account, pk);
        _positions(v, account);
        _credit(v, account);
        v.limits = POLICY.limitsOf(account);
        v.allowances = POLICY.allowancesOf(account);
        (v.safeAccount,, v.sheetUsesLeft) = POLICY.sheetOf(account);
        (v.guardianK, v.guardianN) = _guardians(account);
    }

    /// @inheritdoc IKeelLens
    /// @dev An asset that is not listed returns zeros (no revert).
    function marketView(AssetId asset)
        external
        view
        returns (MarketState memory m, uint256 supplyRateBps, uint256 borrowRateBps)
    {
        if (AssetId.unwrap(asset) >= LEDGER.marketCount()) return (m, 0, 0);
        m = LEDGER.market(asset);
        (supplyRateBps, borrowRateBps,) = LEDGER.rates(asset);
    }

    /// @inheritdoc IKeelLens
    /// @dev M2 hook: zeros until KeelPools exists (or for an unknown pool).
    function poolView(PoolId p) external view returns (PoolState memory s, OracleView memory o) {
        address pools = POOLS;
        if (pools == address(0)) return (s, o);
        if (PoolId.unwrap(p) >= _poolCount()) return (s, o);
        try IKeelPools(pools).pool(p) returns (PoolState memory ps) {
            s = ps;
        } catch {}
        try IKeelPools(pools).oracle(p) returns (OracleView memory ov) {
            o = ov;
        } catch {}
    }

    /// @inheritdoc IKeelLens
    /// @dev Pending items only, newest first, `offset` rows skipped, at most `limit` (capped at MAX_ROWS) rows, looking
    ///      at the newest HELD_SCAN_CAP ids. Older ids are reached with `heldPage`.
    function heldOf(address account, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory ids, HeldItem[] memory items)
    {
        (ids, items,) = _scanHeld(account, IPolicyViews(address(POLICY)).heldCount(), HELD_SCAN_CAP, offset, limit);
    }

    /// @inheritdoc IKeelLens
    /// @dev fUSD at face value. Other assets need KeelPools and KeelCredit's reference prices (M2/M3): zeros until then.
    function exitValue(AssetId x, uint256 q) external view returns (uint256 borrowRefUsd, uint256 liqRefUsd) {
        if (AssetId.unwrap(x) >= LEDGER.marketCount()) return (0, 0);
        if (AssetId.unwrap(x) == K.FUSD) return (q, q);
        // M2/M3 hook: V(q) = y_r * q / (x_r + q) at the borrow and liquidation references (ARCHITECTURE 5.6).
        return (0, 0);
    }

    /// @inheritdoc IKeelLens
    /// @dev The figure for each destination class is the most one more wallet-key action of that class could move
    ///      right now: the smaller of its own day and 30-day windows and the all-outflows daily total, all read from
    ///      the policy's own buckets, so a send of exactly this amount is accepted and one base unit more is refused
    ///      (test lens.wallet_key_today_matches_policy). It is a policy figure: it does not look at the balance, the
    ///      session or a freeze (see `sessionOf`). Zeros for an account that is not open. `swaps` is zero while
    ///      KeelPools is absent; `borrow` is zero while KeelCredit is absent.
    function walletKeyToday(address account)
        external
        view
        returns (uint256 toNewPeople, uint256 toPayees, uint256 swaps, uint256 borrow)
    {
        if (!IAccountsModules(ACCOUNTS).isOpen(account)) return (0, 0, 0, 0);
        Allowances memory al = POLICY.allowancesOf(account);
        toNewPeople = _min(_min(al.eNewDay, al.eNewMonth), al.totalDay);
        toPayees = _min(_min(al.ePayeeDay, al.ePayeeMonth), al.totalDay);
        if (POOLS != address(0)) swaps = _min(al.eSwapDay, al.eSwapMonth); // M2: also bounded by eLoss (anchor loss)
        if (CREDIT != address(0)) {
            borrow = al.eBorrowLeft;
            try IKeelCredit(CREDIT).borrowCapacity(account) returns (uint256, uint256 eUsd) {
                borrow = _min(borrow, eUsd);
            } catch {}
        }
    }

    // ================================================================== extra views

    /// @notice The account's deposit box (known before it is deployed: CREATE2) and whether it exists yet.
    /// @dev Screen: "Add money" (the address to show and send to).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return box the box address (address(0) if the factory is not wired).
    /// @return deployed true if the box contract exists.
    function depositBoxOf(address account) external view returns (address box, bool deployed) {
        address f = ILedgerViews(address(LEDGER)).boxFactory();
        if (f == address(0)) return (address(0), false);
        box = IDepositBoxFactory(f).boxOf(account);
        deployed = box.code.length != 0;
    }

    /// @notice Session and freeze state of the wallet key.
    /// @dev Screen: Home header ("Logged in, 5 h 41 m left") and the log-in gate.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return s the state (all zero for an account that is not open).
    function sessionOf(address account) external view returns (SessionInfo memory s) {
        IAccountsModules acc = IAccountsModules(ACCOUNTS);
        if (!acc.isOpen(account)) return s;
        s.open = true;
        s.sessionUntilBlock = acc.sessionUntil(account);
        s.frozenUntil = acc.frozenUntil(account);
        s.frozen = block.timestamp < s.frozenUntil;
        if (s.sessionUntilBlock >= block.number) s.blocksLeft = s.sessionUntilBlock - uint64(block.number) + 1;
        s.walletKeyCanAct = !s.frozen && s.blocksLeft != 0;
    }

    /// @notice Safe account, recovery-sheet uses left, account flags, wallet-key debt stock, guardian set size.
    /// @dev Screen: Safety. A pending safe-account change is a held item (see `heldDetailsOf`, kind SET_SAFE).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return s the info (zeros for an unknown account).
    function safetyOf(address account) external view returns (SafetyInfo memory s) {
        (s.safeAccount,, s.sheetUsesLeft) = POLICY.sheetOf(account);
        s.hasSafeAccount = s.safeAccount != address(0);
        (s.autoRepay, s.agent) = POLICY.flagsOf(account);
        s.walletKeyDebtUsd = POLICY.eDebtOf(account);
        (s.guardianK, s.guardianN) = _guardians(account);
    }

    /// @notice Status of the given payee addresses (the app learns the addresses from PayeeSaved events; KeelPolicy
    ///         has no on-chain list).
    /// @dev Screen: Safety (payee list with activation time and ramp) and Send (is this destination a payee).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payees the addresses (at most MAX_ROWS are answered).
    /// @return out one entry per answered address, same order.
    function payeeStatusOf(address account, address[] calldata payees) external view returns (PayeeStatus[] memory out) {
        uint256 n = payees.length > MAX_ROWS ? MAX_ROWS : payees.length;
        out = new PayeeStatus[](n);
        for (uint256 i; i < n; ++i) {
            PayeeStatus memory r = out[i];
            r.payee = payees[i];
            r.info = POLICY.payeeOf(account, payees[i]);
            uint64 at = r.info.activeAt;
            r.active = at != 0 && block.timestamp >= at;
            r.pending = at != 0 && !r.active;
            r.inRamp = r.active && block.timestamp < r.info.rampEndsAt;
            if (r.inRamp) r.rampLeft = IPolicyViews(address(POLICY)).rampLeftOf(account, payees[i]);
        }
    }

    /// @notice Pending held items with their escrowed asset and value (same order and paging as `heldOf`).
    /// @dev Screen: Home "waiting" list (ready time, expiry, kind, how much is held). The destination and the other
    ///      content bytes are only in the policy's Held event (it stores a hash), so the app joins them from events.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param offset rows to skip.
    /// @param limit max rows (capped at MAX_ROWS).
    /// @return out the details.
    function heldDetailsOf(address account, uint256 offset, uint256 limit) external view returns (HeldDetail[] memory out) {
        (uint256[] memory ids, HeldItem[] memory items,) =
            _scanHeld(account, IPolicyViews(address(POLICY)).heldCount(), HELD_SCAN_CAP, offset, limit);
        out = new HeldDetail[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            out[i].id = ids[i];
            out[i].item = items[i];
            (AssetId asset, uint256 shares) = POLICY.escrowOf(ids[i]);
            if (shares != 0) {
                out[i].escrowAsset = asset;
                out[i].escrowAmount = LEDGER.toAmount(asset, shares);
            }
        }
    }

    /// @notice Cursor paging over an account's pending held items, newest first, for accounts with long histories.
    /// @dev Screen: Home "waiting" list when `heldOf`'s newest-5,000-ids window is not enough.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param fromId highest id to look at (0 = the newest).
    /// @param maxScan most ids to look at in this call.
    /// @param limit max rows (capped at MAX_ROWS).
    /// @return ids pending ids.
    /// @return items the items.
    /// @return next the id to pass as `fromId` to continue (0 = nothing older).
    function heldPage(address account, uint256 fromId, uint256 maxScan, uint256 limit)
        external
        view
        returns (uint256[] memory ids, HeldItem[] memory items, uint256 next)
    {
        uint256 top = IPolicyViews(address(POLICY)).heldCount();
        if (fromId == 0 || fromId > top) fromId = top;
        return _scanHeld(account, fromId, maxScan, 0, limit);
    }

    /// @notice Open claimables and links the account sent or is owed (newest first, cursor paged).
    /// @dev Screen: Home "money waiting for you" (incoming) and Send (links and claimables you can cancel).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param fromId highest claim id to look at (0 = the newest).
    /// @param maxScan most ids to look at in this call.
    /// @return out open claims that involve the account.
    /// @return next the id to pass as `fromId` to continue (0 = nothing older).
    function claimsOf(address account, uint256 fromId, uint256 maxScan)
        external
        view
        returns (ClaimView[] memory out, uint256 next)
    {
        uint256 top = IDeskViews(address(DESK)).claimCount();
        if (fromId == 0 || fromId > top) fromId = top;
        ClaimView[] memory tmp = new ClaimView[](MAX_ROWS);
        uint256 n;
        uint256 id = fromId;
        uint256 scanned;
        while (id != 0 && scanned < maxScan && n < MAX_ROWS) {
            if (_claimInvolves(account, id, tmp[n])) ++n;
            unchecked {
                --id;
                ++scanned;
            }
        }
        next = id;
        out = new ClaimView[](n);
        for (uint256 i; i < n; ++i) out[i] = tmp[i];
    }

    // ================================================================== internals: account view

    /// @dev Supply, debt, LP units and the collateral mask; the mid-price balance (M1: fUSD, plus any asset the pools
    ///      price; LP units are counted when KeelPools values them, M2).
    function _positions(AccountView memory v, address account) internal view {
        IKeelLedger L = LEDGER;
        uint256 n = L.marketCount();
        if (n > K.MAX_ASSETS) n = K.MAX_ASSETS;
        uint8 dm = L.debtMask(account);
        uint256 assets;
        uint256 debts;
        for (uint256 a; a < n; ++a) {
            AssetId id = AssetId.wrap(uint8(a));
            (, uint256 amt) = L.supplyOf(id, account);
            v.supply[a] = amt;
            assets += _mid(uint8(a), amt, false);
            if (dm & (1 << a) != 0) {
                (, uint256 d) = L.debtOf(id, account);
                v.debt[a] = d;
                debts += _mid(uint8(a), d, true);
            }
        }
        v.collateralMask = L.collateralMask(account);
        v.balanceUsdMid = assets > debts ? assets - debts : 0;
        _lp(v, account);
    }

    /// @dev M2 hook: LP units per pool. (Their value joins balanceUsdMid when KeelPools exposes it.)
    function _lp(AccountView memory v, address account) internal view {
        address pools = POOLS;
        if (pools == address(0)) return;
        uint256 n = _poolCount();
        if (n > K.MAX_POOLS) n = K.MAX_POOLS;
        for (uint256 p; p < n; ++p) {
            try IKeelPools(pools).lpOf(PoolId.wrap(uint8(p)), account) returns (uint256 lp) {
                v.lpUnits[p] = lp;
            } catch {}
        }
    }

    /// @dev M3 hook: health and borrow capacity. No debt, or no KeelCredit: health is max, capacity zero.
    function _credit(AccountView memory v, address account) internal view {
        v.health = Health(type(uint256).max, type(uint256).max);
        address credit = CREDIT;
        if (credit == address(0)) return;
        try IKeelCredit(credit).healthOf(account) returns (Health memory h) {
            v.health = h;
        } catch {}
        try IKeelCredit(credit).borrowCapacity(account) returns (uint256 eqUsd, uint256) {
            v.canBorrowUsd = eqUsd;
        } catch {}
    }

    /// @dev M4 hook: guardian threshold and count.
    function _guardians(address account) internal view returns (uint8 k, uint8 n) {
        address g = GUARDIANS;
        if (g == address(0)) return (0, 0);
        try IGuardians(g).guardiansOf(account) returns (address[] memory list, uint8 kk) {
            return (kk, uint8(list.length));
        } catch {}
    }

    /// @dev fUSD value of `amount` of asset `a` at the pool mid (spot) price. fUSD is face value; with no KeelPools, or
    ///      for an asset it cannot price, other assets count 0 (never a guessed price).
    function _mid(uint8 a, uint256 amount, bool up) internal view returns (uint256) {
        if (amount == 0) return 0;
        if (a == K.FUSD) return amount;
        address pools = POOLS;
        if (pools == address(0)) return 0;
        try IKeelPools(pools).poolOf(AssetId.wrap(a)) returns (PoolId p) {
            try IKeelPools(pools).oracle(p) returns (OracleView memory o) {
                return up ? FixedPointMath.mulDivUp(amount, o.spotWad, K.WAD) : FixedPointMath.mulDiv(amount, o.spotWad, K.WAD);
            } catch {}
        } catch {}
        return 0;
    }

    function _poolCount() internal view returns (uint256 n) {
        try IKeelPools(POOLS).poolCount() returns (uint8 c) {
            n = c;
        } catch {}
    }

    /// @dev Whether the key registered on chain for `account` is still the one pinned at open (never reverts: a
    ///      missing, malformed or different answer is "no").
    function _chainKeyMatches(address account, bytes32 pinned) internal view returns (bool) {
        if (pinned == bytes32(0)) return false;
        (bool ok, bytes memory ret) =
            QorePQC.KEY_STATUS.staticcall(abi.encodeWithSelector(QorePQC.KEY_STATUS_SELECTOR, account));
        if (!ok || ret.length < 160) return false;
        (bool registered, uint8 alg, bytes memory k, bool proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        return registered && alg == QorePQC.ALG_ML_DSA_87 && proven && k.length == QorePQC.PK_LEN && keccak256(k) == pinned;
    }

    // ================================================================== internals: held scan

    /// @dev Walk ids from `from` downward looking for PENDING items of `account`; skip `skip` of them, return up to
    ///      `limit` (capped), look at no more than `maxScan` ids. `next` is the id below the last one looked at.
    function _scanHeld(address account, uint256 from, uint256 maxScan, uint256 skip, uint256 limit)
        internal
        view
        returns (uint256[] memory ids, HeldItem[] memory items, uint256 next)
    {
        if (limit > MAX_ROWS) limit = MAX_ROWS;
        ids = new uint256[](limit);
        items = new HeldItem[](limit);
        uint256 n;
        uint256 id = from;
        uint256 scanned;
        while (id != 0 && scanned < maxScan && n < limit) {
            HeldItem memory h = POLICY.heldItem(id);
            if (h.account == account && h.state == HeldState.PENDING) {
                if (skip != 0) {
                    --skip;
                } else {
                    ids[n] = id;
                    items[n] = h;
                    ++n;
                }
            }
            unchecked {
                --id;
                ++scanned;
            }
        }
        next = id;
        assembly ("memory-safe") {
            mstore(ids, n)
            mstore(items, n)
        }
    }

    /// @dev Fill `r` and return true if claim `id` is open and `account` sent it or is owed it.
    function _claimInvolves(address account, uint256 id, ClaimView memory r) internal view returns (bool) {
        (address from, address to, AssetId asset, uint256 amount, uint64 expiresAt, uint8 state) = DESK.claimOf(id);
        if (state != 1 || (from != account && to != account)) return false;
        r.id = id;
        r.from = from;
        r.to = to;
        r.asset = asset;
        r.amount = amount;
        r.expiresAt = expiresAt;
        r.incoming = to == account;
        return true;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
