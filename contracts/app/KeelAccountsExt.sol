// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelRender} from "./interfaces/IKeelRender.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelCredit} from "./interfaces/IKeelCredit.sol";
import {IClaimDesk} from "./interfaces/IClaimDesk.sol";
import {
    AssetId,
    PQAuth,
    DestType,
    Authority,
    Limits,
    HeldKind,
    HeldItem,
    PoolId,
    SwapMode,
    SwapResult,
    CollateralRef,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    NotOpen,
    AlreadyOpen,
    NoSession,
    AccountFrozen,
    PhoneKeyRequired,
    Expired,
    DeadlineTooFar,
    NonceUsed,
    BadSessionEnd,
    WrongChain,
    KnownAnswerFailed,
    BadDestination,
    OutsideNeedsPayee,
    BadAmount,
    UnknownAsset,
    Unhealthy,
    Reentrancy,
    NoLiquidity,
    LimitExceeded
} from "./interfaces/KeelErrors.sol";
import {QorePQC} from "../base/QorePQC.sol";
import {PQGate, PQCRefs} from "./lib/PQGate.sol";
import {AccountsStorage} from "./lib/AccountsStorage.sol";

/// @dev KeelPools' extended oracle view (KeelPools.OracleExt, same ABI layout).
struct PoolsOracleExt {
    uint256 low7dWad;
    uint256 high7dWad;
    uint256 kMin7d;
    uint256 peakWad;
    uint256 floorWad;
    uint256 pHiWad;
    uint256 pLoWad;
    int256 lnPO;
    uint256 bornAt;
    uint256 lastTs;
}

/// @dev The two KeelPools functions KeelAccounts needs that are not in the frozen IKeelPools.
interface IPoolsExt {
    function oracleExt(PoolId p) external view returns (PoolsOracleExt memory e);
    function addLiquidityEx(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd);
}

/// @dev The one KeelPolicy function KeelAccounts needs that is not in the frozen IKeelPolicy (a pure helper).
interface IPolicyValuation {
    function outflowValueUsd(uint256 amount, uint256 spotWad, uint256 pOWad, uint256 high24Wad)
        external
        pure
        returns (uint256);
}

/// @dev The one KeelCredit function KeelAccounts needs that is not in the frozen IKeelCredit (raise-only refresh).
interface ICreditAttribution {
    function refreshAttribution(address account) external;
}

/// @dev The module addresses of one Keel deployment, shared by KeelAccounts and its KeelAccountsExt.
struct Modules {
    address ledger;
    address policy;
    address render;
    address pools;
    address credit;
    address claimDesk;
    address guardians;
    address params;
}

/// @title KeelAccountsBase
/// @notice What KeelAccounts and its extension share: the module immutables, the events of IKeelAccounts, the
///         re-entrancy lock and the authority gate (A6.1). State lives only in AccountsStorage (ERC-7201) and in the
///         transient lock (same slot in both), so code run in KeelAccounts' context by delegatecall (KeelAccountsExt)
///         reads and writes exactly KeelAccounts' state.
abstract contract KeelAccountsBase is PQCRefs {
    // ------------------------------------------------------------------ events (exactly those of IKeelAccounts)
    /// @notice open() pinned the account's strong key.
    event AccountOpened(address indexed account, bytes32 pkHash, bytes32 sheetTip, address safeAccount);
    /// @notice A Keel session started (the wallet key may act within limits until untilBlock).
    event SessionStarted(address indexed account, uint64 untilBlock, uint256 nonce);
    /// @notice The session ended (log out, freeze, or recovery).
    event SessionEnded(address indexed account);
    /// @notice The account was frozen until `until` (type(uint64).max = until the owner unfreezes).
    event Frozen(address indexed account, Authority by, uint64 until);
    /// @notice The account was unfrozen by the owner.
    event Unfrozen(address indexed account);
    /// @notice Value moved to another Keel account, a claimable, or a pay link (not held).
    event Sent(address indexed account, address indexed to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, Authority by);
    /// @notice Tokens left Keel to an outside address (not held).
    event Withdrawn(address indexed account, address indexed to, AssetId asset, uint256 amount, DestType dest, Authority by);
    /// @notice ML-KEM-1024-sealed memo or payee label, stored as ciphertext only.
    event MemoSealed(address indexed account, bytes32 indexed memoHash, bytes ciphertext);
    /// @notice The account invalidated nonces (word, mask).
    event NoncesInvalidated(address indexed account, uint256 word, uint256 mask);
    /// @notice pqcKeyStatus(account) no longer matches the pinned key hash.
    event KeyChangeDetected(address indexed account, bytes32 pinnedHash, bytes32 chainHash);
    /// @notice A changed chain key was adopted after its hold; the old hash is retired forever.
    event KeyAdopted(address indexed account, bytes32 oldHash, bytes32 newHash);
    /// @notice The recovery sheet moved the whole position to the safe account; the account is frozen 72 h.
    event SheetMoved(address indexed account, address indexed safeAccount, uint8 usesLeft);
    /// @notice A recovery or lost-key move executed; `from` is closed.
    event RecoveryExecuted(address indexed from, address indexed to, uint256 heldId);
    /// @notice The auto-protect agent changed (address(0) = none).
    event AgentSet(address indexed account, address agent);
    /// @notice Auto-repay of box deposits switched.
    event AutoRepaySet(address indexed account, bool on);
    /// @notice `safeAccount` accepted or stopped accepting `account` naming it as its safe account.
    event SafeAccepted(address indexed safeAccount, address indexed account, bool on);


    // ------------------------------------------------------------------ errors
    /// @notice The function belongs to a later phase (A2-A5) and is not part of this deployment.
    /// @param selector the selector called.
    error PhaseNotDeployed(bytes4 selector);

    // ------------------------------------------------------------------ authority flags (internal)
    uint8 internal constant CHECK_FREEZE = 1; // EQ: refuse while frozen (rows marked Fz)
    uint8 internal constant STRONG_ONLY = 2; // EQ only: an empty signature reverts PhoneKeyRequired

    uint256 internal constant E_HEALTH_BPS = 20_000;
    uint256 internal constant EQ_HEALTH_BPS = 10_000;

    // ------------------------------------------------------------------ modules (immutable)
    /// @notice KeelLedger.
    IKeelLedger public immutable LEDGER;
    /// @notice KeelPolicy.
    IKeelPolicy public immutable POLICY;
    /// @notice KeelRender.
    IKeelRender public immutable RENDER;
    /// @notice KeelPools (address(0) before M2).
    IKeelPools public immutable POOLS;
    /// @notice KeelCredit (address(0) before M3).
    IKeelCredit public immutable CREDIT;
    /// @notice ClaimDesk.
    IClaimDesk public immutable DESK;
    /// @notice Guardians (address(0) before M4).
    address public immutable GUARDIANS;
    /// @notice KeelParams.
    IKeelParams public immutable PARAMS;
    /// @notice One fUSD in base units (KeelParams.fusdUnit at deployment).
    uint256 public immutable UNIT;

    bool internal transient _entered;

    /// @dev Records the module addresses (immutables). Every check of a deployment lives in KeelAccounts' constructor.
    constructor(Modules memory m) {
        LEDGER = IKeelLedger(m.ledger);
        POLICY = IKeelPolicy(m.policy);
        RENDER = IKeelRender(m.render);
        POOLS = IKeelPools(m.pools);
        CREDIT = IKeelCredit(m.credit);
        DESK = IClaimDesk(m.claimDesk);
        GUARDIANS = m.guardians;
        PARAMS = IKeelParams(m.params);
        UNIT = m.params == address(0) ? 0 : IKeelParams(m.params).fusdUnit();
    }


    /// @dev Chain id seen by the constructor; a test harness overrides it to simulate other chains.
    function _chainId() internal view virtual returns (uint256) {
        return block.chainid;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    // ================================================================== internals: authority

    function _acct(address account) internal view returns (AccountsStorage.Account storage) {
        return AccountsStorage.layout().accounts[account];
    }

    function _requireOpen(AccountsStorage.Account storage s) internal view {
        if (!s.opened || s.closed) revert NotOpen();
    }

    /// @dev The single E/EQ gate (A6.1). M is implied: callers pass msg.sender. Order:
    ///      O, then for an empty signature F and S (E; PhoneKeyRequired if STRONG_ONLY), else F if CHECK_FREEZE and Q.
    function _authorize(address account, PQAuth calldata a, uint8 flags) internal returns (Authority) {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (a.sig.length == 0) {
            if (flags & STRONG_ONLY != 0) {
                if (flags & CHECK_FREEZE != 0 && block.timestamp < s.frozenUntil) revert AccountFrozen();
                revert PhoneKeyRequired();
            }
            if (block.timestamp < s.frozenUntil) revert AccountFrozen();
            if (block.number > s.sessionUntil) revert NoSession();
            return Authority.E;
        }
        if (flags & CHECK_FREEZE != 0 && block.timestamp < s.frozenUntil) revert AccountFrozen();
        _strong(account, s.pinnedKeyHash, a, false);
        return Authority.EQ;
    }

    /// @dev E without a PQAuth argument (postMemo): O F S.
    function _walletKey(address account) internal view {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (block.timestamp < s.frozenUntil) revert AccountFrozen();
        if (block.number > s.sessionUntil) revert NoSession();
    }

    /// @dev Q (A6.1), in this exact order: deadline, horizon, nonce, key, render, verify. `pinning` (open only)
    ///      accepts the registered key as it is and returns its hash; otherwise the key must hash to `pinned`.
    function _strong(address account, bytes32 pinned, PQAuth calldata a, bool pinning) internal returns (bytes32) {
        uint64 deadline = a.deadlineBlock;
        if (deadline < block.number) revert Expired();
        if (deadline > block.number + K.MAX_DEADLINE_AHEAD) revert DeadlineTooFar();
        _useNonce(account, a.nonce);
        bytes memory pk = pinning ? QorePQC.registeredKey(account) : PQGate.pinnedKey(account, pinned);
        bytes memory text = RENDER.render(address(this), account, msg.data);
        PQGate.verifyKey(pk, text, a.sig);
        return keccak256(pk);
    }

    function _useNonce(address account, uint256 nonce) internal {
        mapping(uint256 => uint256) storage words = AccountsStorage.layout().nonceWords[account];
        uint256 w = nonce >> 8;
        uint256 bit = uint256(1) << (nonce & 0xff);
        uint256 cur = words[w];
        if (cur & bit != 0) revert NonceUsed();
        words[w] = cur | bit;
    }


    /// @dev Zero, the account itself and every Keel contract are refused (A6.6 step 1, D31). Deposit boxes are allowed.
    function _checkDest(address account, address to) internal view {
        if (
            to == address(0) || to == account || to == address(this) || to == address(LEDGER) || to == address(POLICY)
                || to == address(RENDER) || to == address(PARAMS) || to == address(DESK) || to == address(POOLS)
                || to == address(CREDIT) || to == GUARDIANS
        ) revert BadDestination();
    }

    /// @dev Health rule (D20): only with KeelCredit (M3+) and debt.
    function _health(address account, Authority by) internal {
        if (address(CREDIT) != address(0) && LEDGER.debtMask(account) != 0) {
            CREDIT.requireHealthAfter(account, by == Authority.E ? E_HEALTH_BPS : EQ_HEALTH_BPS);
        }
    }
}

/// @title KeelAccountsExt
/// @notice Phases A2 (M2) and A3 (M3) of KeelAccounts: swaps and liquidity; borrowing, collateral, repay, auto-repay
///         and liquidation (pool sale). It is never called directly by users: KeelAccounts' fallback runs this
///         code by delegatecall for exactly the four A2 selectors (swap, addLiquidity, removeLiquidity, zapIn) and, only
///         in a deployment with KeelCredit, the five A3 selectors (borrow, setCollateral, repay, setAutoRepay,
///         liquidate), so it executes with KeelAccounts' storage (AccountsStorage, ERC-7201),
///         msg.sender and msg.data, and the rendered text names KeelAccounts. Users' windows keep listing only
///         KeelAccounts. Called directly, every function reverts Unauthorized (and KeelPools, KeelCredit and KeelPolicy
///         would refuse this address anyway: it is not their accounts module).
/// @dev Rules (coordinator's M2 rules, overriding A6.2 rows 3-5 where they differ):
///      - Authority first, exactly as A1: T, O, F, then the session (wallet key, E) or the strong-key check (EQ).
///        KeelPools trusts its `account` argument; it is always msg.sender here.
///      - swap: KeelPools.swap in EVERYDAY (E) or STRONG (EQ) mode, then in the same transaction KeelPolicy.recordSwap:
///        E charges the swap notional and the fee-inclusive anchor loss (eSwap, eLoss buckets); EQ charges the anchor
///        loss to the stranger allowance (qStranger). If it does not fit, the whole swap reverts LimitExceeded(3|4|6).
///        There is no held swap.
///      - addLiquidity and zapIn: strong key only (an empty signature reverts PhoneKeyRequired). KeelPools'
///        addLiquidityEx anchor loss (impermanent loss at the farther anchor) is charged to qStranger; a zap also
///        charges the anchor loss of its swap half.
///      - removeLiquidity: the wallet key inside a session (EVERYDAY: the band rule, the X leg's notional charged to
///        eSwap) or the strong key (STRONG, nothing charged). The proceeds land only in msg.sender's own balance.
contract KeelAccountsExt is KeelAccountsBase {
    /// @dev This contract's own address: code running at it (not by delegatecall from KeelAccounts) is refused.
    address private immutable SELF;

    /// @param m the modules of the KeelAccounts deployment that will use this extension (checked there by hash).
    constructor(Modules memory m) KeelAccountsBase(m) {
        SELF = address(this);
    }

    modifier delegated() {
        if (address(this) == SELF) revert Unauthorized();
        _;
    }

    /// @notice Swap inside Keel (shares between the account and the pool; no token moves). (IKeelAccounts.swap)
    /// @dev E: EVERYDAY guards in KeelPools (band, fill, depth), notional and loss to eSwap / eLoss.
    ///      EQ: STRONG guards (signed minOut, depth 10%), loss to qStranger.
    /// @custom:authority E or EQ (Fz, Tw; Pa and Br inside KeelPools for E)
    function swap(PoolId p, bool buyX, uint256 amountIn, uint256 minOut, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 amountOut)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        SwapResult memory r = POOLS.swap(account, p, buyX, amountIn, minOut, by == Authority.E ? SwapMode.EVERYDAY : SwapMode.STRONG);
        POLICY.recordSwap(account, r.notionalUsd, r.anchorLossUsd, by);
        _health(account, by);
        return r.amountOut;
    }

    /// @notice Add liquidity pro rata to everything the pool owns. Strong key only. (IKeelAccounts.addLiquidity)
    /// @custom:authority EQ (ADD LIQUIDITY); the wallet key alone: PhoneKeyRequired
    function addLiquidity(PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 lp)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        uint256 loss;
        (lp,,,, loss) = IPoolsExt(address(POOLS)).addLiquidityEx(account, p, maxX, maxU, minLP, SwapMode.STRONG);
        POLICY.recordSwap(account, 0, loss, Authority.EQ);
        _health(account, Authority.EQ);
    }

    /// @notice Remove liquidity pro rata into the caller's own balance. (IKeelAccounts.removeLiquidity)
    /// @custom:authority E (session; X leg notional to eSwap) or EQ
    function removeLiquidity(PoolId p, uint256 lp, uint256 minX, uint256 minU, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 amountX, uint256 amountU)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        uint256 notional;
        (amountX, amountU, notional) =
            POOLS.removeLiquidity(account, p, lp, minX, minU, by == Authority.E ? SwapMode.EVERYDAY : SwapMode.STRONG);
        if (by == Authority.E) POLICY.recordSwap(account, notional, 0, Authority.E);
        _health(account, by);
    }

    /// @notice Zap: swap half of the input at STRONG rules, then add both legs. Strong key only. (IKeelAccounts.zapIn)
    /// @dev The swap half has no own minimum (the signed minLP protects the whole zap); the anchor loss of the swap
    ///      and the impermanent loss of the add are both charged to qStranger. Leftover dust stays in the account.
    /// @custom:authority EQ (ZAP INTO POOL); the wallet key alone: PhoneKeyRequired
    function zapIn(PoolId p, bool fromX, uint256 amountIn, uint256 minLP, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 lp)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        uint256 half = amountIn / 2;
        SwapResult memory r = POOLS.swap(account, p, !fromX, half, 0, SwapMode.STRONG);
        uint256 rest = amountIn - half;
        (uint256 maxX, uint256 maxU) = fromX ? (rest, r.amountOut) : (r.amountOut, rest);
        uint256 addLoss;
        (lp,,,, addLoss) = IPoolsExt(address(POOLS)).addLiquidityEx(account, p, maxX, maxU, minLP, SwapMode.STRONG);
        POLICY.recordSwap(account, 0, r.anchorLossUsd + addLoss, Authority.EQ);
        _health(account, Authority.EQ);
    }

    // ================================================================== A3 (M3): borrowing
    // Reached only when KeelAccounts was deployed with KeelCredit (its fallback refuses these selectors otherwise).
    // v2 rules (MODEL_FINDINGS F7 and the credit author's instructions), overriding A6.2 rows 6-8 where they differ:
    // borrowing and collateral toggles need the strong key; the wallet key keeps repay; KeelPolicy's wallet-key debt
    // stock (eDebt) is never touched (it stays 0).

    /// @notice Borrow; the borrowed amount lands in the account's balance as supply shares. Strong key only. (IKeelAccounts.borrow)
    /// @dev T O F Q (an empty signature reverts PhoneKeyRequired, after AccountFrozen if frozen), then
    ///      KeelCredit.borrow with EQ: H_CF after >= 1.00, ceilings, utilisation cap and buffer, calm market, minimum
    ///      debt (A8.5 as v2). A borrow adds collateral-side supply and debt; it moves nothing out of the account.
    ///      Then the BORROW LIMIT (P13 A3b): the account's whole debt after the borrow, every debt asset valued at pHi
    ///      (fUSD at face, rounded up), must not exceed KeelPolicy.limitsOf(account).eBorrowMaxUsd, else the whole
    ///      borrow reverts LimitExceeded(5). The limit is 0 until the owner raises it (Approver key, held 48 h,
    ///      cancellable), so with both keys stolen no debt can be created inside the first 24 hours of an account
    ///      whose owner never switched borrowing on. This is the only place debt is created by an action (a sheet move never
    ///      carries debt).
    /// @custom:authority EQ (BORROW); the wallet key alone: PhoneKeyRequired
    function borrow(AssetId asset, uint256 amount, PQAuth calldata a) external delegated nonReentrant {
        _authorize(msg.sender, a, CHECK_FREEZE | STRONG_ONLY);
        CREDIT.borrow(msg.sender, asset, amount, Authority.EQ);
        _borrowLimit(msg.sender);
    }

    /// @dev LimitExceeded(5) unless the account's whole debt (debt assets at pHi, fUSD at face, rounded up) is within
    ///      its borrow limit. A listed debt asset other than fUSD always has a pool (KeelCredit's calm check needs it).
    function _borrowLimit(address account) internal view {
        uint8 mask = LEDGER.debtMask(account);
        uint256 v;
        for (uint8 i; i < 8 && mask >> i != 0; ++i) {
            if ((mask >> i) & 1 == 0) continue;
            AssetId d = AssetId.wrap(i);
            (, uint256 amt) = LEDGER.debtOf(d, account);
            if (i == K.FUSD) {
                v += amt;
            } else {
                uint256 pHi = IPoolsExt(address(POOLS)).oracleExt(POOLS.poolOf(d)).pHiWad;
                if (pHi == 0) revert NoLiquidity();
                v += (amt * pHi + K.WAD - 1) / K.WAD;
            }
        }
        if (v > POLICY.limitsOf(account).eBorrowMaxUsd) revert LimitExceeded(5);
    }

    /// @notice Enable or disable a collateral. Strong key only. (IKeelAccounts.setCollateral)
    /// @dev T O Q, and F for "off" (A6.2 row 8: only "off" is paused by a freeze; "on" only adds backing). KeelCredit
    ///      refuses "off" below H_CF 1.00 and "on" past the collateral's ceiling, and refreshes the attribution.
    /// @custom:authority EQ (COLLATERAL); the wallet key alone: PhoneKeyRequired
    function setCollateral(CollateralRef calldata c, bool on, PQAuth calldata a) external delegated nonReentrant {
        _authorize(msg.sender, a, on ? STRONG_ONLY : CHECK_FREEZE | STRONG_ONLY);
        CREDIT.setCollateral(msg.sender, c, on, Authority.EQ);
    }

    /// @notice Repay the caller's own debt from the caller's own balance. (IKeelAccounts.repay)
    /// @dev msg.sender only (D29: never someone else's debt; the interface has no account argument). No session, no
    ///      signature; works while frozen (I10), and for a holder that has not
    ///      opened yet (a safe account that received a position by the sheet), since it can only lower that holder's
    ///      own risk. KeelCredit.repayFor refreshes the attribution; eDebt is not touched (v2: always 0).
    /// @custom:authority msg.sender == holder (no session, no signature)
    function repay(AssetId asset, uint256 amount) external delegated nonReentrant returns (uint256 repaid) {
        return CREDIT.repayFor(msg.sender, asset, amount);
    }

    /// @notice Switch auto-repay of box deposits. (IKeelAccounts.setAutoRepay)
    /// @dev E: T O F S (KeelPolicy stores the flag; KeelLedger.flush reads it).
    /// @custom:authority E
    function setAutoRepay(bool on) external delegated nonReentrant {
        _walletKey(msg.sender);
        POLICY.setAutoRepay(msg.sender, on);
        emit AutoRepaySet(msg.sender, on);
    }

    /// @notice Liquidate one slice of an unhealthy account by a pool sale (KeelCredit.liquidate with msg.sender as the liquidator). (IKeelAccounts.liquidate)
    /// @dev Anyone, never paused (I10). The collateral is sold into the pool and the proceeds repay the debt; the
    ///      caller only receives the keeper fee. No balance of the caller is touched, so an account's funds can never
    ///      repay someone else's debt (FORMAL_SAFETY C2: liquidator mode and the repay-and-take mode were deleted).
    ///      maxRepay is an fUSD value (type(uint256).max = no bound).
    /// @custom:authority ANY
    function liquidate(address account, AssetId debt, CollateralRef calldata c, uint256 maxRepay)
        external
        delegated
        nonReentrant
        returns (uint256 repaid)
    {
        repaid = CREDIT.liquidate(msg.sender, account, debt, c, maxRepay);
    }
}
