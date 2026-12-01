// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelCredit} from "./interfaces/IKeelCredit.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelAccounts} from "./interfaces/IKeelAccounts.sol";
import {
    AssetId,
    PoolId,
    Authority,
    CollateralRef,
    Health,
    MarketParams,
    PoolParams,
    MarketState,
    PoolState,
    OracleView,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    AlreadyWired,
    BadDestination,
    Reentrancy,
    PhoneKeyRequired,
    UnknownAsset,
    BadAmount,
    NoLiquidity,
    Paused,
    PriceProtection,
    MarketNotCalm,
    Unhealthy,
    CeilingReached,
    UtilisationCap,
    NotLiquidatable,
    StillCollateralised
} from "./interfaces/KeelErrors.sol";
import {FixedPointMath as FPM} from "./lib/FixedPointMath.sol";
import {RiskLib as R} from "./lib/RiskLib.sol";

/// @notice KeelPools' extended oracle view (beyond the frozen IKeelPools), read for the 7-day anchors and the trailing
///         7-day minimum depth (v2 ceilings) and the first-liquidity time (warm-up).
interface IKeelPoolsOracleExt {
    /// @notice Same layout as KeelPools.OracleExt.
    struct OracleExt {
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

    /// @notice KeelPools.oracleExt.
    function oracleExt(PoolId p) external view returns (OracleExt memory e);
}

/// @title KeelCredit
/// @notice Borrowing and liquidation on the Keel ledger (ARCHITECTURE 5.6, 8.3, 8.5, 8.6, 8.8) with the corrected
///         ("v2") rules of docs/MODEL_FINDINGS.md: collateral ceilings from the trailing 7-day minimum depth priced at
///         the 7-day low, ratcheted (down at once, up at most x1.25 per 7 days); the volatile-debt ceiling from the
///         7-day minimum depth and the 7-day high; a live stated maximum loss sum_X max(ceiling_X, used_X) - reserve;
///         borrowing and collateral toggles by the strong key only (F7).
/// @dev Reference model: model/credit.js with rules "v2" (the test oracle). Readings and deliberate differences (each
///      tested, see the P30 report):
///      - Seized collateral and the mode-B keeper fee are rounded DOWN (towards the borrower); the model rounds both
///        up. The repay amount r is rounded up as in the model (more repaid, never less).
///      - The ratchet state is updated whenever KeelCredit reads a ceiling it acts on (borrow, collateral toggle) and
///        by the permissionless pokeCeiling (keepers: at least daily, and once right after each pool's first mint);
///        the model updates it on every pool poke. Between updates the growth is still capped by the stored value
///        x 1.25^(dt / 7 days), and the raw ceiling already carries the trailing 7-day minimum.
///      - Only the launch assets exist (listing ends at KeelLedger.seal), so the A9 listing cap for later assets is gone.
///      - Enabling a volatile collateral on an account with debt is refused (CeilingReached) if the account's whole
///        debt would push that collateral's attributed usage above its ceiling (otherwise a cheap fUSD-backed debt
///        plus 1 wei of X could fill X's ceiling and stop every borrow against X).
///      - statedMaxLoss(X) for a volatile market is max(debt ceiling, debt in X) - reserve_X (the model: debt
///        ceiling - reserve), so it never understates debt already outstanding.
///      - Wallet-key borrows and collateral toggles revert PhoneKeyRequired here as well as in KeelAccounts.
///      Units: fUSD base units for every *Usd figure; Wad prices; Bps health (type(uint256).max without debt).
contract KeelCredit is IKeelCredit {
    uint256 internal constant WAD = K.WAD;
    uint256 internal constant BPS = K.BPS;
    uint256 internal constant RAY = K.RAY;
    uint256 internal constant RAY2 = K.RAY * K.RAY;
    uint8 internal constant NONE = 255;
    uint256 internal constant SALE_COST_BPS = 130; // mode B: pool fee 0.30% + keeper fee 1%

    /// @notice KeelLedger.
    IKeelLedger public immutable LEDGER;
    /// @notice KeelPools.
    IKeelPools public immutable POOLS;
    /// @notice KeelParams.
    IKeelParams public immutable PARAMS;
    /// @notice KeelPolicy (liquidator mode, wallet-key debt stock).
    IKeelPolicy public immutable POLICY;
    /// @notice Deployer: wires KeelAccounts once.
    address public immutable deployer;
    /// @notice 10 ** fUSD decimals.
    uint256 public immutable UNIT;

    /// @notice KeelAccounts: the only caller of every mutator except noteUnhealthy, socialise, pokeCeiling and
    ///         refreshAttribution.
    address public accounts;

    /// @dev An account's ceiling attribution: its debt at the borrow reference and the volatile assets it counts in.
    struct Snap {
        uint128 val;
        uint8 mask;
    }

    /// @dev Ratchet state of an asset's collateral ceiling: value `v` stored at time `t` (0 = not started).
    struct Ceil {
        uint128 v;
        uint64 t;
    }

    mapping(address => Snap) internal _snap;
    mapping(address => uint64) internal _noted;
    mapping(uint8 => Ceil) internal _ceil;
    uint256[8] internal _used;

    // ------------------------------------------------------------------ memory context

    /// @dev One pool's oracle values, loaded on first use within a call.
    struct Px {
        bool loaded;
        bool ext;
        bool st;
        uint8 x;
        uint256 spot;
        uint256 pO;
        uint256 krB; // min(kNow, kMin24): borrow-reference depth
        uint256 krL; // min(kNow, k6h): liquidation-reference depth
        uint256 low7d;
        uint256 high7d;
        uint256 kMin7d;
        uint256 bornAt;
        uint256 L;
    }

    /// @dev An account's position and the parameters read so far.
    struct Acc {
        address h;
        uint8 n;
        uint8 np;
        uint16 cmask;
        uint8 dmask;
        uint256 mpMask;
        uint256 ppMask;
        uint256[8] sup;
        uint256[8] debt;
        uint256[7] lp;
        uint8[8] pid;
        Px[7] px;
        MarketParams[8] mp;
        PoolParams[7] pp;
    }

    /// @dev Working figures of one liquidation.
    struct Liq {
        uint8 a;
        uint8 id;
        bool isPool;
        bool dust;
        uint256 hLt;
        uint256 debtAmt;
        uint256 collAmt;
        uint256 r;
        uint256 q;
        uint256 dBps;
    }

    /// @param ledger_ KeelLedger.
    /// @param pools_ KeelPools.
    /// @param params_ KeelParams.
    /// @param policy_ KeelPolicy.
    constructor(address ledger_, address pools_, address params_, address policy_) {
        if (ledger_ == address(0) || pools_ == address(0) || params_ == address(0) || policy_ == address(0)) {
            revert BadDestination();
        }
        LEDGER = IKeelLedger(ledger_);
        POOLS = IKeelPools(pools_);
        PARAMS = IKeelParams(params_);
        POLICY = IKeelPolicy(policy_);
        UNIT = IKeelParams(params_).fusdUnit();
        deployer = msg.sender;
    }

    /// @notice One-time wiring of KeelAccounts (its constructor takes this contract). Frozen afterwards.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    function wire(address accounts_) external {
        if (msg.sender != deployer || accounts != address(0)) revert AlreadyWired();
        if (accounts_ == address(0)) revert BadDestination();
        accounts = accounts_;
    }

    // ------------------------------------------------------------------ guards

    function _guard() internal view {
        if (LEDGER.inTokenCall()) revert Reentrancy();
    }

    function _onlyAccounts() internal view {
        _guard();
        if (msg.sender != accounts || msg.sender == address(0)) revert Unauthorized();
    }

    // ================================================================== KeelAccounts only

    /// @inheritdoc IKeelCredit
    /// @dev Checks in the model's order (A8.5 as v2): strong key; listed, amount; borrowEnabled (fixed in KeelParams); warm
    ///      and calm (spot within 2% of pO, current spot, so a same-block push is refused) on every pool of the
    ///      enabled collateral, the debts and the borrowed asset; then, after the in-place ledger borrow (reverted on
    ///      any failure): debt >= 50 fUSD at max(spot, pO); H_CF >= 1.00 at the borrow reference; every attributed
    ///      collateral ceiling (the whole debt counts against each enabled volatile collateral, D17); the
    ///      volatile-debt ceiling; utilisation cap and buffer on the projected cash cash - amount (D16, per call).
    /// @custom:authority KeelAccounts only (after EQ; E reverts PhoneKeyRequired)
    function borrow(address account, AssetId asset, uint256 amount, Authority by) external {
        _onlyAccounts();
        if (by != Authority.EQ) revert PhoneKeyRequired();
        Acc memory c = _acc(account);
        uint8 a = AssetId.unwrap(asset);
        if (a >= c.n) revert UnknownAsset();
        if (amount == 0) revert BadAmount();
        MarketParams memory mp = _mp(c, a);
        if (!mp.borrowEnabled) revert Paused();
        _calm(c, a);
        MarketState memory m = LEDGER.market(asset);
        uint256 dvBefore = FPM.mulDiv(m.debtShares, m.borrowIndex, RAY);

        LEDGER.borrow(asset, account, amount);
        (, c.sup[a]) = LEDGER.supplyOf(asset, account);
        (, c.debt[a]) = LEDGER.debtOf(asset, account);
        c.dmask |= uint8(1) << a;

        if (_usd(c, a, c.debt[a], true) < K.MIN_DEBT_FUSD * UNIT) revert BadAmount();
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        uint256 hCf = R.healthBps(cf, d);
        if (hCf < BPS) revert Unhealthy();
        uint8 mask = _refreshWith(c, d);
        for (uint8 x = 1; x < c.n; ++x) {
            if (mask & (uint8(1) << x) != 0 && _used[x] > _ceilUpdate(c, x)) revert CeilingReached();
        }
        if (a != K.FUSD && _debtTotal(asset) > _debtCeiling(c, a)) revert CeilingReached();
        _capAndBuffer(asset, amount, m.cash, dvBefore, mp);
        emit Borrowed(account, asset, amount, by, hCf);
    }

    /// @dev Utilisation cap and buffer on the projected cash (D16): with pc = cash - amount and dv = debt before +
    ///      amount, dv / (pc + dv) <= borrowCapU and pc >= buffer x pool-owned supply.
    function _capAndBuffer(AssetId asset, uint256 amount, uint256 cash, uint256 dvBefore, MarketParams memory mp)
        internal
        view
    {
        if (cash < amount) revert UtilisationCap();
        uint256 pc = cash - amount;
        uint256 dv = dvBefore + amount;
        if (dv * BPS > uint256(mp.borrowCapUBps) * (pc + dv)) revert UtilisationCap();
        if (pc * BPS < uint256(mp.bufferBps) * LEDGER.poolOwnedSupply(asset)) revert UtilisationCap();
    }

    /// @inheritdoc IKeelCredit
    /// @dev Strong key only (F7). Off with debt: H_CF after >= 1.00 at the borrow reference. On: the asset must have
    ///      collateralEnabled (Paused otherwise) and, with debt, the account's debt must fit the newly attributed
    ///      ceiling (CeilingReached). The attribution is refreshed either way.
    /// @custom:authority KeelAccounts only (after EQ; E reverts PhoneKeyRequired)
    function setCollateral(address account, CollateralRef calldata cr, bool on, Authority by) external {
        _onlyAccounts();
        if (by != Authority.EQ) revert PhoneKeyRequired();
        Acc memory c = _acc(account);
        uint8 bit;
        if (cr.isPool) {
            if (cr.id >= c.np) revert NoLiquidity();
            bit = 8 + cr.id;
        } else {
            if (cr.id >= c.n) revert UnknownAsset();
            if (on && !_mp(c, cr.id).collateralEnabled) revert Paused();
            bit = cr.id;
        }
        uint8 before = _snap[account].mask;
        LEDGER.setCollateralBit(account, bit, on);
        c = _acc(account);
        uint256 d;
        if (!on && c.dmask != 0) {
            uint256 cf;
            (cf,, d) = _sums(c, false, false);
            if (R.healthBps(cf, d) < BPS) revert Unhealthy();
        } else {
            d = _debtSum(c, false);
        }
        uint8 mask = _refreshWith(c, d);
        if (on && d != 0) {
            uint8 added = mask & ~before;
            for (uint8 x = 1; x < c.n; ++x) {
                if (added & (uint8(1) << x) != 0 && _used[x] > _ceilUpdate(c, x)) revert CeilingReached();
            }
        }
        emit CollateralSet(account, cr.id, cr.isPool, on);
    }

    /// @inheritdoc IKeelCredit
    /// @dev H_CF at the borrow reference (collateral at min(spot, pO), debt at max(spot, pO), depth min(kNow,
    ///      kMin24)). minHCfBps = 0 only refreshes the attribution (after a repay).
    /// @custom:authority KeelAccounts only
    function requireHealthAfter(address account, uint256 minHCfBps) external {
        _onlyAccounts();
        _requireHealth(account, minHCfBps);
    }

    /// @inheritdoc IKeelCredit
    /// @dev See the contract notes for the rounding. maxRepay is an fUSD value (the model's reading); pass
    ///      type(uint256).max for no bound. The only mode is the pool sale: the liquidator's own balance is never used
    ///      (the repay-and-take mode and liquidator mode were deleted, FORMAL_SAFETY C2).
    /// @custom:authority KeelAccounts only
    function liquidate(address liquidator, address account, AssetId debt, CollateralRef calldata cr, uint256 maxRepay)
        external
        returns (uint256 repaid)
    {
        _onlyAccounts();
        Acc memory c = _acc(account);
        Liq memory l = _size(c, debt, cr, maxRepay);
        repaid = _poolSale(c, l, liquidator);
        c = _acc(account);
        _refreshWith(c, _debtSum(c, false));
        (, uint256 lt, uint256 dv) = _sums(c, true, false);
        uint256 hAfter = R.healthBps(lt, dv);
        if (hAfter >= BPS) delete _noted[account];
        emit Liquidated(account, liquidator, debt, l.id, l.isPool, repaid, l.q, hAfter);
    }

    /// @inheritdoc IKeelCredit
    /// @dev Repays `account`'s own debt from its own balance (ledger rounding) and refreshes the attribution. Works
    ///      while frozen (I10). KeelAccounts may use it for the owner's own repay as well as for the
    ///      agent's. The wallet-key debt stock (D21) is not touched: in v2 the wallet key cannot borrow (F7), so the
    ///      stock is never raised and stays 0.
    /// @custom:authority KeelAccounts only
    function repayFor(address account, AssetId asset, uint256 amount) external returns (uint256 repaid) {
        _onlyAccounts();
        repaid = LEDGER.repay(asset, account, account, amount);
        _requireHealth(account, 0);
    }

    // ================================================================== permissionless

    /// @inheritdoc IKeelCredit
    /// @dev Never reverts: a health that cannot be computed (or a token call in flight) returns false and changes
    ///      nothing (D22).
    /// @custom:authority ANY
    function noteUnhealthy(address account) external returns (bool unhealthy) {
        if (LEDGER.inTokenCall()) return false;
        uint256 hLt;
        try this.healthOf(account) returns (Health memory h) {
            hLt = h.hLtBps;
        } catch {
            return false;
        }
        unhealthy = hLt < BPS;
        uint64 at = _noted[account];
        if (unhealthy) {
            if (at == 0) {
                _noted[account] = uint64(block.timestamp);
                emit UnhealthyNoted(account, uint64(block.timestamp), hLt);
            }
        } else if (at != 0) {
            delete _noted[account];
        }
    }

    /// @inheritdoc IKeelCredit
    /// @dev Refused (StillCollateralised) while any enabled collateral holds a share or an LP unit. The ledger charges
    ///      the reserve first, then the loss factor, and rescales the pools (onLoss).
    /// @custom:authority ANY
    function socialise(address account, AssetId asset) external returns (uint256 socialised) {
        _guard();
        (uint256 dsh,) = LEDGER.debtOf(asset, account);
        if (dsh == 0) revert BadAmount();
        uint16 cm = LEDGER.collateralMask(account);
        uint8 n = LEDGER.marketCount();
        for (uint8 a; a < n; ++a) {
            if (cm & (uint16(1) << a) != 0) {
                (uint256 sh,) = LEDGER.supplyOf(AssetId.wrap(a), account);
                if (sh != 0) revert StillCollateralised();
            }
        }
        uint8 np = POOLS.poolCount();
        for (uint8 p; p < np; ++p) {
            if (cm & (uint16(1) << (8 + p)) != 0 && POOLS.lpOf(PoolId.wrap(p), account) != 0) revert StillCollateralised();
        }
        socialised = LEDGER.socialise(asset, account);
        Acc memory c = _acc(account);
        _refreshWith(c, _debtSum(c, false));
        delete _noted[account];
    }

    /// @notice Update the ratchet of asset X's collateral ceiling now (start it if the pool is priced and it has not
    ///         started). Keepers call it right after a pool's first mint and at least daily.
    /// @custom:authority ANY
    /// @param asset a volatile asset.
    /// @return ceiling the effective collateral ceiling now (fUSD).
    function pokeCeiling(AssetId asset) external returns (uint256 ceiling) {
        _guard();
        Acc memory c = _ctx();
        uint8 a = AssetId.unwrap(asset);
        if (a == K.FUSD || a >= c.n) revert UnknownAsset();
        ceiling = _ceilUpdate(c, a);
    }

    /// @notice Recompute an account's ceiling attribution from its current debt and collateral, but only if that does
    ///         not lower the usage of any asset (keepers: interest drift, R17; the destination of a position move). A
    ///         lower attribution is applied only by the account's own touches, so nobody can free ceiling room for a
    ///         debt that moved elsewhere (KeelLedger.movePosition does not tell KeelCredit).
    /// @custom:authority ANY
    /// @param account account.
    function refreshAttribution(address account) external {
        _guard();
        Acc memory c = _acc(account);
        uint256 val = _debtSum(c, false);
        Snap memory old = _snap[account];
        if (val >= old.val && (val == 0 ? 0 : _attrMask(c)) & old.mask == old.mask) _refreshWith(c, val);
    }

    // ================================================================== views

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function healthOf(address account) external view returns (Health memory h) {
        Acc memory c = _acc(account);
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        (, uint256 lt, uint256 dl) = _sums(c, true, false);
        h.hCfBps = R.healthBps(cf, d);
        h.hLtBps = R.healthBps(lt, dl);
    }

    /// @inheritdoc IKeelCredit
    /// @dev eUsd is always 0: the wallet key cannot borrow (v2, F7).
    /// @custom:authority ANY (view)
    function borrowCapacity(address account) external view returns (uint256 eqUsd, uint256 eUsd) {
        Acc memory c = _acc(account);
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        cf /= BPS;
        eqUsd = d < R.INF && cf > d ? cf - d : 0;
        eUsd = 0;
    }

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function ceilings(AssetId a)
        external
        view
        returns (uint256 collateralCeilingUsd, uint256 collateralUsedUsd, uint256 debtCeiling, uint256 debtUsed)
    {
        Acc memory c = _ctx();
        uint8 x = AssetId.unwrap(a);
        if (x >= c.n) revert UnknownAsset();
        debtUsed = _debtTotal(a);
        if (x == K.FUSD) return (0, 0, 0, debtUsed);
        collateralCeilingUsd = _ceilNow(c, x);
        collateralUsedUsd = _used[x];
        debtCeiling = _debtCeiling(c, x);
    }

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function notedAt(address account) external view returns (uint64 at) {
        return _noted[account];
    }

    /// @inheritdoc IKeelCredit
    /// @dev v2: fUSD = sum over volatile X with a pool of max(effective ceiling_X, usage attributed to X) - reserve;
    ///      volatile X = max(debt ceiling_X, debt in X) - reserve_X. Floored at 0.
    /// @custom:authority ANY (view)
    function statedMaxLoss(AssetId a) external view returns (uint256 maxLoss) {
        Acc memory c = _ctx();
        uint8 x = AssetId.unwrap(a);
        if (x >= c.n) revert UnknownAsset();
        uint256 s;
        if (x == K.FUSD) {
            for (uint8 y = 1; y < c.n; ++y) {
                if (_pool(c, y) == NONE) continue;
                uint256 ce = _ceilNow(c, y);
                uint256 u = _used[y];
                s += ce > u ? ce : u;
            }
        } else {
            s = _debtCeiling(c, x);
            uint256 du = _debtTotal(a);
            if (du > s) s = du;
        }
        uint256 res = LEDGER.market(a).reserve;
        maxLoss = s > res ? s - res : 0;
    }

    // ================================================================== internals: health

    function _requireHealth(address account, uint256 minHCfBps) internal {
        if (LEDGER.debtMask(account) == 0) {
            // no debt left: clear the attribution without reading the position
            Acc memory e;
            e.h = account;
            if (_snap[account].val != 0) _refreshWith(e, 0);
            return;
        }
        Acc memory c = _acc(account);
        uint256 d;
        if (minHCfBps != 0 && c.dmask != 0) {
            uint256 cf;
            (cf,, d) = _sums(c, false, false);
            if (R.healthBps(cf, d) < minHCfBps) revert Unhealthy();
        } else {
            d = _debtSum(c, false);
        }
        _refreshWith(c, d);
    }

    /// @dev Sums at a reference (liq: pO and min(kNow, k6h); else collateral at min(spot, pO), debt at max(spot, pO),
    ///      depth min(kNow, kMin24)): cf = sum CF x V and lt = sum LT x V (Bps-weighted), d = sum of buy-back costs
    ///      (saturating at INF). debtOnly skips the collateral.
    function _sums(Acc memory c, bool liq, bool debtOnly) internal view returns (uint256 cf, uint256 lt, uint256 d) {
        for (uint8 a; a < c.n; ++a) {
            uint256 q = c.sup[a];
            if (!debtOnly && q != 0 && c.cmask & (uint16(1) << a) != 0) {
                uint256 v = _collV(c, a, q, liq);
                MarketParams memory mp = _mp(c, a);
                cf += mp.cfBps * v;
                lt += mp.ltBps * v;
            }
            uint256 dq = c.debt[a];
            if (dq != 0) d = R.addSat(d, _debtC(c, a, dq, liq));
        }
        if (debtOnly) return (0, 0, d);
        for (uint8 p; p < c.np; ++p) {
            uint256 u = c.lp[p];
            if (u != 0) {
                uint256 v = _lpV(c, p, u, liq);
                PoolParams memory pp = _pp(c, p);
                cf += pp.lpCfBps * v;
                lt += pp.lpLtBps * v;
            }
        }
    }

    function _debtSum(Acc memory c, bool liq) internal view returns (uint256 d) {
        (,, d) = _sums(c, liq, true);
    }

    /// @dev Reference reserves of pool p: kind 0 collateral (borrow), 1 debt (borrow), 2 liquidation.
    function _ref(Acc memory c, uint8 p, uint8 kind) internal view returns (uint256 xr, uint256 yr) {
        Px memory o = _px(c, p, false);
        uint256 pr;
        uint256 kr;
        if (kind == 2) {
            pr = o.pO;
            kr = o.krL;
        } else {
            pr = (kind == 0) == (o.spot < o.pO) ? o.spot : o.pO;
            kr = o.krB;
        }
        return R.refReserves(kr, pr);
    }

    function _collV(Acc memory c, uint8 a, uint256 q, bool liq) internal view returns (uint256) {
        if (a == K.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 xr, uint256 yr) = _ref(c, p, liq ? 2 : 0);
        return R.exitValue(xr, yr, q);
    }

    function _debtC(Acc memory c, uint8 a, uint256 q, bool liq) internal view returns (uint256) {
        if (a == K.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return R.INF;
        (uint256 xr, uint256 yr) = _ref(c, p, liq ? 2 : 1);
        return R.buyBack(xr, yr, q);
    }

    function _lpV(Acc memory c, uint8 p, uint256 lp, bool liq) internal view returns (uint256) {
        (, uint256 yr) = _ref(c, p, liq ? 2 : 0);
        return R.lpValue(yr, lp, _poolSt(c, p).L);
    }

    // ================================================================== internals: borrow checks and ceilings

    /// @dev Warm and calm (current spot within CALM_BPS of pO) on every pool of the enabled collateral, the debts and
    ///      the borrowed asset (D19).
    function _calm(Acc memory c, uint8 a) internal view {
        for (uint8 x = 1; x < c.n; ++x) {
            bool coll = c.sup[x] != 0 && c.cmask & (uint16(1) << x) != 0;
            if (coll || c.debt[x] != 0 || x == a) {
                uint8 p = _pool(c, x);
                if (p != NONE) _calmPool(c, p);
            }
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.lp[p] != 0) _calmPool(c, p);
        }
    }

    function _calmPool(Acc memory c, uint8 p) internal view {
        Px memory o = _px(c, p, true);
        if (o.bornAt == 0 || block.timestamp < o.bornAt + K.TWAP_WINDOW) revert PriceProtection();
        uint256 dd = o.spot > o.pO ? o.spot - o.pO : o.pO - o.spot;
        if (dd * BPS > uint256(K.CALM_BPS) * o.pO) revert MarketNotCalm();
    }

    function _ceilRaw(Acc memory c, uint8 a, uint8 p) internal view returns (uint256 raw, uint256 bornAt) {
        Px memory o = _px(c, p, true);
        raw = R.ceilingRaw(_mp(c, a).ceilingBps, o.kMin7d, o.low7d, o.pO);
        bornAt = o.bornAt;
    }

    /// @dev Effective collateral ceiling of X now (view).
    function _ceilNow(Acc memory c, uint8 a) internal view returns (uint256) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 raw,) = _ceilRaw(c, a, p);
        Ceil memory st = _ceil[a];
        if (st.t == 0) return raw;
        return R.ratchet(raw, st.v, st.t, block.timestamp);
    }

    /// @dev Effective collateral ceiling of X now, stored as the ratchet's new state (once per timestamp, as the
    ///      model's once-per-block poke).
    function _ceilUpdate(Acc memory c, uint8 a) internal returns (uint256 v) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 raw, uint256 bornAt) = _ceilRaw(c, a, p);
        Ceil memory st = _ceil[a];
        if (st.t == 0) {
            if (bornAt == 0) return raw;
            v = raw;
        } else {
            v = R.ratchet(raw, st.v, st.t, block.timestamp);
            if (st.t == block.timestamp) return v;
        }
        _ceil[a] = Ceil(uint128(v), uint64(block.timestamp));
    }

    function _debtCeiling(Acc memory c, uint8 a) internal view returns (uint256) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        Px memory o = _px(c, p, true);
        return R.debtCeiling(_mp(c, a).ceilingBps, o.kMin7d, o.high7d, o.pO);
    }

    function _debtTotal(AssetId a) internal view returns (uint256) {
        MarketState memory m = LEDGER.market(a);
        return FPM.mulDivUp(m.debtShares, m.borrowIndex, RAY);
    }

    // ================================================================== internals: attribution

    /// @dev Volatile assets an account's debt counts against: every enabled volatile collateral with a balance, LP in
    ///      its X (D17).
    function _attrMask(Acc memory c) internal view returns (uint8 mask) {
        for (uint8 a = 1; a < c.n; ++a) {
            if (c.sup[a] != 0 && c.cmask & (uint16(1) << a) != 0) mask |= uint8(1) << a;
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.lp[p] != 0) mask |= uint8(1) << _poolSt(c, p).x;
        }
    }

    /// @dev Replace the account's snapshot by (val, its mask) and move the global usage accordingly.
    function _refreshWith(Acc memory c, uint256 val) internal returns (uint8 mask) {
        mask = val == 0 ? 0 : _attrMask(c);
        Snap memory old = _snap[c.h];
        if (old.val == val && old.mask == mask) return mask;
        for (uint8 x = 1; x < K.MAX_ASSETS; ++x) {
            uint8 b = uint8(1) << x;
            bool o = old.mask & b != 0;
            bool nw = mask & b != 0;
            if (o || nw) {
                uint256 u = _used[x];
                if (o) u -= old.val;
                if (nw) u += val;
                _used[x] = u;
            }
        }
        if (val == 0) delete _snap[c.h];
        else _snap[c.h] = Snap(uint128(val), mask);
    }

    // ================================================================== internals: liquidation

    /// @dev Eligibility and size (A8.6, model order): noted >= 30 minutes ago; H_LT < 1 now;
    ///      debt in `debt`; the collateral enabled and non-empty; then r and the seized amount q.
    function _size(Acc memory c, AssetId debt, CollateralRef calldata cr, uint256 maxRepay)
        internal
        view
        returns (Liq memory l)
    {
        l.a = AssetId.unwrap(debt);
        l.id = cr.id;
        l.isPool = cr.isPool;
        if (l.a >= c.n) revert UnknownAsset();
        if (l.isPool) {
            if (l.id >= c.np) revert NoLiquidity();
        } else {
            if (l.id >= c.n) revert UnknownAsset();
        }
        uint256 at = _noted[c.h];
        if (at == 0 || at + K.LIQ_FLAG_DELAY > block.timestamp) revert NotLiquidatable();
        R.LiqIn memory x;
        uint256 lt;
        (, lt, x.dv) = _sums(c, true, false);
        l.hLt = R.healthBps(lt, x.dv);
        if (l.hLt >= BPS) revert NotLiquidatable();
        l.debtAmt = c.debt[l.a];
        if (l.debtAmt == 0) revert BadAmount();
        if (c.cmask & (uint16(1) << (l.isPool ? 8 + l.id : l.id)) == 0) revert BadAmount();
        x.cvBps = lt;
        x.ltC = l.isPool ? _pp(c, l.id).lpLtBps : _mp(c, l.id).ltBps;
        l.dBps = SALE_COST_BPS;
        x.dBps = l.dBps;
        x.debtUsd = _usd(c, l.a, l.debtAmt, false);
        l.collAmt = l.isPool ? c.lp[l.id] : c.sup[l.id];
        if (l.collAmt == 0) revert BadAmount();
        x.collUsd = l.isPool ? _lpUsdAtPO(c, l.id, l.collAmt) : _usd(c, l.id, l.collAmt, false);
        uint256 refV = l.isPool ? _lpV(c, l.id, l.collAmt, true) : _collV(c, l.id, l.collAmt, true);
        x.smallDebt = K.SMALL_DEBT_FULL_FUSD * UNIT;
        l.dust = refV < x.smallDebt;
        x.dust = l.dust;
        x.maxRepay = maxRepay;
        l.r = R.liqRepay(x);
        if (l.r == 0) revert BadAmount();
        // collateral worth r (1 + d) at pO, rounded down (towards the borrower)
        uint256 seizeUsd = FPM.mulDiv(l.r, BPS + l.dBps, BPS);
        l.q = l.isPool ? _lpForUsd(c, l.id, seizeUsd) : _amt(c, l.id, seizeUsd, false);
        if (l.dust || l.q > l.collAmt) l.q = l.collAmt;
    }

    /// @dev The pool sale: unwind LP if needed, sell into the pool with minOut = 0.97 x the quote at the liquidation
    ///      reference, pay the keeper max(1% of r, 0.50 fUSD) in the debt asset (rounded down), repay the rest up to
    ///      r (the whole debt under the dust rule).
    function _poolSale(Acc memory c, Liq memory l, address keeper) internal returns (uint256 repaid) {
        address h = c.h;
        uint256 proceeds;
        if (l.isPool) {
            (uint256 ax, uint256 au) = POOLS.liquidationUnwind(h, PoolId.wrap(l.id), l.q);
            uint8 x = _poolSt(c, l.id).x;
            if (l.a == K.FUSD) proceeds = au + (ax != 0 ? _sale(h, l.id, true, ax) : 0);
            else if (l.a == x) proceeds = ax + (au != 0 ? _sale(h, l.id, false, au) : 0);
            else revert UnknownAsset();
        } else if (l.id == l.a) {
            proceeds = l.q;
        } else if (l.a == K.FUSD) {
            proceeds = _sale(h, _pool(c, l.id), true, l.q);
        } else if (l.id == K.FUSD) {
            proceeds = _sale(h, _pool(c, l.a), false, l.q);
        } else {
            revert UnknownAsset();
        }
        uint256 feeUsd = l.r * K.KEEPER_FEE_BPS / BPS;
        uint256 minFee = K.KEEPER_FEE_MIN_CENTS * UNIT / 100;
        if (feeUsd < minFee) feeUsd = minFee;
        uint256 fee = _amt(c, l.a, feeUsd, false);
        if (fee > proceeds) fee = proceeds;
        uint256 cap = l.debtAmt;
        if (!l.dust) {
            uint256 rAmt = _amt(c, l.a, l.r, true);
            if (rAmt < cap) cap = rAmt;
        }
        uint256 toRepay = proceeds - fee;
        if (toRepay > cap) toRepay = cap;
        AssetId da = AssetId.wrap(l.a);
        if (toRepay != 0) repaid = LEDGER.repay(da, h, h, toRepay);
        if (fee != 0) {
            if (IKeelAccounts(accounts).isOpen(keeper)) LEDGER.transferValue(da, h, keeper, fee);
            else LEDGER.withdrawTo(da, h, keeper, fee);
        }
    }

    /// @dev One pool sale at a fresh liquidation reference (after an unwind the depth changed).
    function _sale(address h, uint8 p, bool sellX, uint256 amountIn) internal returns (uint256) {
        if (p == NONE) revert NoLiquidity();
        OracleView memory o = POOLS.oracle(PoolId.wrap(p));
        (uint256 xr, uint256 yr) = R.refReserves(o.kNow < o.k6h ? o.kNow : o.k6h, o.pOWad);
        uint256 minOut = R.saleMinOut(xr, yr, sellX, amountIn, PARAMS.poolParams(PoolId.wrap(p)).feeBps);
        return POOLS.liquidationSale(h, PoolId.wrap(p), sellX, amountIn, minOut);
    }

    // ================================================================== internals: valuation helpers

    /// @dev q of asset a in fUSD: at max(spot, pO) rounded up (atMax: the minimum-debt rule), else at pO rounded down.
    function _usd(Acc memory c, uint8 a, uint256 q, bool atMax) internal view returns (uint256) {
        if (a == K.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        Px memory o = _px(c, p, false);
        if (!atMax) return FPM.mulDiv(q, o.pO, WAD);
        return FPM.mulDivUp(q, o.spot > o.pO ? o.spot : o.pO, WAD);
    }

    /// @dev Amount of asset a worth `usd` at pO, rounded up or down.
    function _amt(Acc memory c, uint8 a, uint256 usd, bool up) internal view returns (uint256) {
        if (a == K.FUSD) return usd;
        uint8 p = _pool(c, a);
        if (p == NONE) revert NoLiquidity();
        uint256 pO = _px(c, p, false).pO;
        if (pO == 0) revert NoLiquidity();
        return up ? FPM.mulDivUp(usd, WAD, pO) : FPM.mulDiv(usd, WAD, pO);
    }

    /// @dev fUSD value of `units` LP of pool p at pO: (v(sigmaX) pO + v(sigmaU)) units / L, rounded down.
    function _lpUsdAtPO(Acc memory c, uint8 p, uint256 units) internal view returns (uint256) {
        Px memory s = _poolSt(c, p);
        if (s.L == 0) return 0;
        address holder = POOLS.poolHolder(PoolId.wrap(p));
        (, uint256 vX) = LEDGER.supplyOf(AssetId.wrap(s.x), holder);
        (, uint256 vU) = LEDGER.supplyOf(AssetId.wrap(K.FUSD), holder);
        uint256 tot = FPM.mulDiv(vX, _px(c, p, false).pO, WAD) + vU;
        return FPM.mulDiv(tot, units, s.L);
    }

    /// @dev LP units worth `usd` at pO, rounded down (towards the borrower).
    function _lpForUsd(Acc memory c, uint8 p, uint256 usd) internal view returns (uint256) {
        uint256 L = _poolSt(c, p).L;
        uint256 tot = _lpUsdAtPO(c, p, L);
        return tot == 0 ? 0 : FPM.mulDiv(usd, L, tot);
    }

    // ================================================================== internals: loading

    /// @dev A context without an account (pools and parameters only).
    function _ctx() internal view returns (Acc memory c) {
        c.n = LEDGER.marketCount();
        c.np = POOLS.poolCount();
    }

    function _acc(address h) internal view returns (Acc memory c) {
        c = _ctx();
        c.h = h;
        c.cmask = LEDGER.collateralMask(h);
        c.dmask = LEDGER.debtMask(h);
        for (uint8 a; a < c.n; ++a) {
            if (c.cmask & (uint16(1) << a) != 0) (, c.sup[a]) = LEDGER.supplyOf(AssetId.wrap(a), h);
            if (c.dmask & (uint8(1) << a) != 0) (, c.debt[a]) = LEDGER.debtOf(AssetId.wrap(a), h);
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.cmask & (uint16(1) << (8 + p)) != 0) c.lp[p] = POOLS.lpOf(PoolId.wrap(p), h);
        }
    }

    /// @dev Pool of asset a (NONE if it has none), cached.
    function _pool(Acc memory c, uint8 a) internal view returns (uint8) {
        uint8 v = c.pid[a];
        if (v == 0) {
            v = NONE;
            for (uint8 p; p < c.np; ++p) {
                if (_poolSt(c, p).x == a) {
                    v = p + 1;
                    break;
                }
            }
            c.pid[a] = v;
        }
        return v == NONE ? NONE : v - 1;
    }

    function _px(Acc memory c, uint8 p, bool ext) internal view returns (Px memory o) {
        o = c.px[p];
        if (!o.loaded) {
            OracleView memory v = POOLS.oracle(PoolId.wrap(p));
            (o.spot, o.pO) = (v.spotWad, v.pOWad);
            o.krB = v.kNow < v.kMin24 ? v.kNow : v.kMin24;
            o.krL = v.kNow < v.k6h ? v.kNow : v.k6h;
            o.loaded = true;
        }
        if (ext && !o.ext) {
            IKeelPoolsOracleExt.OracleExt memory e = IKeelPoolsOracleExt(address(POOLS)).oracleExt(PoolId.wrap(p));
            (o.low7d, o.high7d, o.kMin7d, o.bornAt) = (e.low7dWad, e.high7dWad, e.kMin7d, e.bornAt);
            o.ext = true;
        }
    }

    function _poolSt(Acc memory c, uint8 p) internal view returns (Px memory o) {
        o = c.px[p];
        if (!o.st) {
            PoolState memory s = POOLS.pool(PoolId.wrap(p));
            o.x = AssetId.unwrap(s.x);
            o.L = s.lpTotal;
            o.st = true;
        }
    }

    function _mp(Acc memory c, uint8 a) internal view returns (MarketParams memory) {
        if (c.mpMask & (1 << a) == 0) {
            c.mp[a] = PARAMS.marketParams(AssetId.wrap(a));
            c.mpMask |= 1 << a;
        }
        return c.mp[a];
    }

    function _pp(Acc memory c, uint8 p) internal view returns (PoolParams memory) {
        if (c.ppMask & (1 << p) == 0) {
            c.pp[p] = PARAMS.poolParams(PoolId.wrap(p));
            c.ppMask |= 1 << p;
        }
        return c.pp[p];
    }
}
