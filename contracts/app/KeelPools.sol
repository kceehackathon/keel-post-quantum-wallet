// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {
    AssetId,
    PoolId,
    SwapMode,
    SwapResult,
    OracleView,
    PoolState,
    PoolParams,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    NoLiquidity,
    InsufficientOutput,
    PriceProtection,
    TooDeep,
    Reentrancy,
    AlreadyWired,
    BadAmount,
    OutOfBounds,
    InsufficientBalance,
    BadDestination,
    Sealed
} from "./interfaces/KeelErrors.sol";
import {FixedPointMath as FPM} from "./lib/FixedPointMath.sol";
import {OracleLib} from "./lib/OracleLib.sol";

/// @title KeelPools
/// @notice Constant-product pools (X, fUSD) whose reserves are supply shares held in KeelLedger by a pseudo-address
///         per pool (`poolHolder`), so liquidity earns the lenders' interest as well as swap fees; plus Keel's own
///         oracle (OracleLib: TWAP, speed-limited pO, 24-hour and 7-day anchors, depth). ARCHITECTURE 5.5, 8.1, 8.4.
/// @dev Accounting (A5.3 rounding, always against the actor):
///      - Swap, input side: the account pays ceil(toPool / v) shares to the pool and the protocol fee through
///        KeelLedger.toReserve (shares burned rounded up), so it pays at least ceil(amountIn / v) shares. toPool =
///        amountIn - floor(amountIn * protocolFeeBps / BPS) enters the curve; the output uses the input net of the
///        whole fee, inEff = floor(amountIn * (BPS - feeBps) / BPS): out = floor(rOut * inEff / (rIn + inEff)). The
///        account receives floor(out / v) shares; `amountOut` is the value of those shares (rounded down), which is
///        what the minimum and the fill rule are checked against. No token moves (I11).
///      - The curve reserves satisfy x <= v(sigmaX), y <= v(sigmaU) after every step (I5), and x*y never falls on a
///        swap. Pool-owned share counts are tracked here; only this contract moves the pool holder's shares.
///      - LP mint/burn is pro rata on everything the pool owns, after a fold (D43): mint takes ceil(sigma * lp / L)
///        shares of each side and grows the curve by floor(c * lp / L); burn returns floor(sigma * lp / L) and shrinks
///        the curve by ceil(c * lp / L). The first mint (EQ only) burns MIN_LP_BURN units to DEAD.
///      - Share values come from KeelLedger.toAmount(asset, RAY^2), which is exactly I * LF accrued to now; the
///        ledger's formulas are mirrored (mulDiv floor / mulDivUp ceil with RAY^2).
///      Limits figures (coordinator's 2026-11-28 rules, beyond A8.4; see the P20 report): pHi = max(spot, pO, high24,
///      high7d, peak) values X given away; pLo = min(spot, pO, low24, low7d, floor) is reported for X received (peak / floor =
///      highest / lowest pO since listing). Swap anchorLossUsd is fee-inclusive, against the 24 h anchor for EVERYDAY
///      and AGENT and the listing extremes widened by the 24 h ones for STRONG; notionalUsd is the fUSD leg for a buy and max(fUSD out,
///      X in x pHi) for a sell. The everyday fill rule is unchanged (99% of the 24 h anchor output net of the fee).
///      Every mutator refuses while KeelLedger.inTokenCall() (Reentrancy) and pokes the oracle before any trade.
///      Supported ranges: curve reserves <= 2^112 base units; spot real 1e-14 .. 1e20 (Wad 1e4 .. 1e38); a trade or
///      deposit that would leave them reverts OutOfBounds.
contract KeelPools is IKeelPools {
    using OracleLib for OracleLib.State;

    uint256 internal constant RAY2 = K.RAY * K.RAY;
    uint256 internal constant BPS = K.BPS;
    uint256 internal constant E36 = 1e36;
    uint8 internal constant LAUNCH_POOLS = 3;
    bytes32 internal constant HOLDER_TAG = "KEEL/POOL/v1";

    struct Pool {
        uint128 x; // curve reserve of X
        uint128 y; // curve reserve of fUSD
        uint128 lpTotal; // L
        uint8 asset; // X
        bool listed;
        uint128 sharesX; // sigma X (ledger supply shares at poolHolder)
        uint128 sharesU; // sigma U
        OracleLib.State o;
    }

    /// @dev Prices after this block's poke, P36 (real price x 1e36).
    struct Px {
        uint256 s36; // spot (0 on a degenerate curve)
        uint256 pO36;
        uint256 low36; // low24
        uint256 high36; // high24
        uint256 loS; // strong-key buy anchor: min(low24, floor)
        uint256 hiS; // strong-key sell anchor: max(high24, peak)
        uint256 pHi; // max(spot, pO, high24, high7d, peak)
    }

    /// @dev Share values (I * LF) of both sides.
    struct Ilf {
        uint256 x;
        uint256 u;
    }

    /// @dev One swap.
    struct Trade {
        address account;
        uint8 id;
        bool buyX;
        SwapMode mode;
        uint256 amountIn;
        uint256 inEff; // input net of the whole fee: drives the output
        uint256 proto; // protocol part of the fee: burned into the input market's reserve
        Px px;
    }

    /// @notice The 7-day anchor, the trailing minimum depth and the conservative prices of a pool, as of now.
    /// @dev Beyond the frozen OracleView (coordinator's rules): low7dWad / high7dWad = min / max of pO over the
    ///      current and the previous 7 daily buckets plus the current value; kMin7d likewise for k; peakWad /
    ///      floorWad = highest / lowest pO since listing; pHiWad = max(spot, pO, high24, high7d, peak) values X given
    ///      away; pLoWad = min(spot, pO, low24, low7d, floor) values X received.
    struct OracleExt {
        uint256 low7dWad;
        uint256 high7dWad;
        uint256 kMin7d;
        uint256 peakWad;
        uint256 floorWad;
        uint256 pHiWad;
        uint256 pLoWad;
        int256 lnPO; // ln of the speed-limited real price, Wad (the canonical oracle state; exact, for I15 checks)
        uint256 bornAt; // first-liquidity time (0 = none yet)
        uint256 lastTs; // last poke
    }

    /// @notice KeelLedger (immutable).
    IKeelLedger public immutable LEDGER;
    /// @notice KeelParams (immutable).
    IKeelParams public immutable PARAMS;
    /// @notice Deployer: wires once and lists the launch pools, both only before KeelLedger.seal.
    address public immutable deployer;

    /// @notice KeelAccounts (swap, liquidity, moveLP).
    address public accounts;
    /// @notice KeelCredit (liquidation sale, unwind, transferLP); address(0) before M3.
    address public credit;

    uint8 internal _count;
    mapping(uint8 => Pool) internal _pools;
    mapping(uint8 => uint8) internal _poolOfAsset; // asset -> pool id + 1 (0 = none)
    mapping(uint8 => mapping(address => uint256)) internal _lp;

    /// @param ledger_ KeelLedger.
    /// @param params_ KeelParams.
    constructor(address ledger_, address params_) {
        if (ledger_ == address(0) || params_ == address(0)) revert BadDestination();
        LEDGER = IKeelLedger(ledger_);
        PARAMS = IKeelParams(params_);
        deployer = msg.sender;
    }

    // ------------------------------------------------------------------ guards

    function _guard() internal view {
        if (LEDGER.inTokenCall()) revert Reentrancy();
    }

    function _only(address a) internal view {
        if (msg.sender != a || a == address(0)) revert Unauthorized();
    }

    // ------------------------------------------------------------------ deployment

    /// @notice One-time wiring of the calling modules by the deployer. Frozen afterwards.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    /// @param credit_ KeelCredit (address(0) in M2 deployments; the KeelCredit-only functions then refuse everyone).
    function wire(address accounts_, address credit_) external {
        if (accounts != address(0) || msg.sender != deployer) revert AlreadyWired(); // wired once: accounts is never zero after
        if (accounts_ == address(0)) revert BadDestination();
        accounts = accounts_;
        credit = credit_;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority deployer, launch pools only (ids 0..2), before KeelLedger.seal (Sealed afterwards, FORMAL_SAFETY C10)
    function listPool(AssetId x) external returns (PoolId p) {
        _guard();
        if (LEDGER.isSealed()) revert Sealed();
        uint8 n = _count;
        if (msg.sender != deployer || n >= LAUNCH_POOLS) revert Unauthorized();
        uint8 a = AssetId.unwrap(x);
        if (n >= K.MAX_POOLS || a == K.FUSD || _poolOfAsset[a] != 0) revert OutOfBounds();
        LEDGER.assetInfo(x); // UnknownAsset if the market is not listed
        Pool storage P = _pools[n];
        P.asset = a;
        P.listed = true;
        _poolOfAsset[a] = n + 1;
        _count = n + 1;
        p = PoolId.wrap(n);
        emit PoolListed(p, x);
    }

    // ------------------------------------------------------------------ KeelAccounts

    /// @inheritdoc IKeelPools
    /// @dev anchorLossUsd is fee-inclusive: max(0, anchorOutGross - out) with anchorOutGross = amountIn / lowA for a
    ///      buy (valued at lowA) and amountIn * highA for a sell, where (lowA, highA) = (low24, high24) for EVERYDAY /
    ///      AGENT and (min(low24, floor), max(high24, peak)) for STRONG. notionalUsd = amountIn for a buy, max(out,
    ///      amountIn x pHi) rounded up for a sell.
    /// @custom:authority KeelAccounts only (modes EVERYDAY, STRONG, AGENT)
    function swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode)
        external
        returns (SwapResult memory r)
    {
        _guard();
        _only(accounts);
        if (mode == SwapMode.LIQUIDATION) revert Unauthorized();
        r = _swap(account, p, buyX, amountIn, minOut, mode);
    }

    /// @inheritdoc IKeelPools
    /// @dev notionalUsd = X leg x pHi + fUSD leg, rounded up. The impermanent-loss figure is returned only by
    ///      {addLiquidityEx}.
    /// @custom:authority KeelAccounts only
    function addLiquidity(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        (lp, amountX, amountU, notionalUsd,) = _addChecked(account, p, maxX, maxU, minLP, mode);
    }

    /// @notice addLiquidity plus the anchor loss of the deposit: the impermanent loss if the price returns to either
    ///         anchor, max over q in {min(low24, floor), max(high24, peak)} (STRONG; {low24, high24} for EVERYDAY)
    ///         of (a*q + b - 2*sqrt(a*b*q)) with a = X in, b = fUSD in, rounded up. Same guards and effects as
    ///         addLiquidity.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param maxX most X.
    /// @param maxU most fUSD.
    /// @param minLP minimum LP units.
    /// @param mode EVERYDAY or STRONG.
    /// @return lp LP units minted (rounded down).
    /// @return amountX X taken (rounded up).
    /// @return amountU fUSD taken (rounded up).
    /// @return notionalUsd X leg x pHi + fUSD leg, rounded up.
    /// @return anchorLossUsd impermanent loss at the farther anchor, rounded up (0 for the first mint).
    function addLiquidityEx(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd)
    {
        return _addChecked(account, p, maxX, maxU, minLP, mode);
    }

    /// @inheritdoc IKeelPools
    /// @dev notionalUsd = X leg x pHi, rounded up.
    /// @custom:authority KeelAccounts only
    function removeLiquidity(address account, PoolId p, uint256 lp, uint256 minX, uint256 minU, SwapMode mode)
        external
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        _guard();
        _only(accounts);
        if (mode != SwapMode.EVERYDAY && mode != SwapMode.STRONG) revert Unauthorized();
        (amountX, amountU, notionalUsd) = _remove(account, PoolId.unwrap(p), lp, mode);
        if (amountX < minX || amountU < minU) revert InsufficientOutput();
        emit LiquidityChanged(account, p, false, lp, amountX, amountU);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelAccounts only
    function moveLP(address from, address to) external {
        _guard();
        _only(accounts);
        if (to == address(0) || to == from) revert BadDestination();
        uint8 n = _count;
        for (uint8 i; i < n; ++i) {
            uint256 u = _lp[i][from];
            if (u == 0) continue;
            _lp[i][from] = 0;
            _lp[i][to] += u;
        }
    }

    // ------------------------------------------------------------------ KeelCredit

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function liquidationSale(address account, PoolId p, bool sellX, uint256 amountIn, uint256 minOut)
        external
        returns (uint256 amountOut)
    {
        _guard();
        _only(credit);
        amountOut = _swap(account, p, !sellX, amountIn, minOut, SwapMode.LIQUIDATION).amountOut;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function liquidationUnwind(address account, PoolId p, uint256 lp)
        external
        returns (uint256 amountX, uint256 amountU)
    {
        _guard();
        _only(credit);
        (amountX, amountU,) = _remove(account, PoolId.unwrap(p), lp, SwapMode.LIQUIDATION);
        emit LiquidityChanged(account, p, false, lp, amountX, amountU);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function transferLP(PoolId p, address from, address to, uint256 lp) external {
        _guard();
        _only(credit);
        uint8 id = PoolId.unwrap(p);
        _listed(id);
        if (to == address(0) || to == from) revert BadDestination();
        uint256 bal = _lp[id][from];
        if (bal < lp) revert InsufficientBalance();
        _lp[id][from] = bal - lp;
        _lp[id][to] += lp;
    }

    // ------------------------------------------------------------------ KeelLedger

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelLedger only
    function onLoss(AssetId asset) external {
        if (msg.sender != address(LEDGER)) revert Unauthorized();
        uint8 a = AssetId.unwrap(asset);
        uint8 n = _count;
        for (uint8 i; i < n; ++i) {
            Pool storage P = _pools[i];
            if (P.lpTotal == 0 || P.x == 0 || P.y == 0 || (a != K.FUSD && a != P.asset)) continue;
            P.o.poke(P.x, P.y, block.timestamp);
            _rescale(P, _ilfs(P.asset));
        }
    }

    // ------------------------------------------------------------------ permissionless

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY
    function poke(PoolId p) external {
        _guard();
        Pool storage P = _listed(PoolId.unwrap(p));
        P.o.poke(P.x, P.y, block.timestamp);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY
    function fold(PoolId p) external {
        _guard();
        uint8 id = PoolId.unwrap(p);
        Pool storage P = _live(id);
        P.o.poke(P.x, P.y, block.timestamp);
        _fold(P, id, _ilfs(P.asset));
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolCount() external view returns (uint8 n) {
        return _count;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function pool(PoolId p) external view returns (PoolState memory s) {
        Pool storage P = _listed(PoolId.unwrap(p));
        s = PoolState({
            x: AssetId.wrap(P.asset),
            curveX: P.x,
            curveU: P.y,
            lpTotal: P.lpTotal,
            sharesX: P.sharesX,
            sharesU: P.sharesU
        });
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolOf(AssetId x) external view returns (PoolId p) {
        uint8 v = _poolOfAsset[AssetId.unwrap(x)];
        if (v == 0) revert NoLiquidity();
        return PoolId.wrap(v - 1);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolHolder(PoolId p) public view returns (address holder) {
        return address(uint160(uint256(keccak256(abi.encode(HOLDER_TAG, address(this), PoolId.unwrap(p))))));
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function oracle(PoolId p) external view returns (OracleView memory o) {
        Pool storage P = _listed(PoolId.unwrap(p));
        (o,) = P.o.view_(P.x, P.y, block.timestamp);
    }

    /// @notice The 7-day anchor (low7d, high7d), the trailing 7-day minimum depth, the all-time peak and floor of pO,
    ///         the conservative prices pHi / pLo, and the canonical ln(pO), as of now (as if poked). Prices are zero
    ///         for a pool without a priced curve (bornAt / lastTs / lnPO then show the stored state).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return e the extended oracle values (Wad prices).
    function oracleExt(PoolId p) external view returns (OracleExt memory e) {
        Pool storage P = _listed(PoolId.unwrap(p));
        e.bornAt = P.o.bornAt;
        e.lastTs = P.o.lastTs;
        e.lnPO = P.o.lnPO;
        if (P.x == 0 || P.y == 0) return e;
        OracleView memory o;
        (o, e.lnPO) = P.o.view_(P.x, P.y, block.timestamp);
        OracleLib.Ext memory x7 = P.o.ext(P.x, P.y, block.timestamp, e.lnPO);
        e.low7dWad = x7.low7dWad;
        e.high7dWad = x7.high7dWad;
        e.kMin7d = x7.kMin7d;
        e.peakWad = x7.peakWad;
        e.floorWad = x7.floorWad;
        uint256 hi = o.spotWad > x7.peakWad ? o.spotWad : x7.peakWad;
        if (o.high24Wad > hi) hi = o.high24Wad;
        if (x7.high7dWad > hi) hi = x7.high7dWad;
        uint256 lo = o.spotWad < x7.floorWad ? o.spotWad : x7.floorWad;
        if (o.low24Wad < lo) lo = o.low24Wad;
        if (x7.low7dWad < lo) lo = x7.low7dWad;
        e.pHiWad = hi;
        e.pLoWad = lo;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function lpOf(PoolId p, address account) external view returns (uint256 lp) {
        return _lp[PoolId.unwrap(p)][account];
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function quote(PoolId p, bool buyX, uint256 amountIn) external view returns (uint256 amountOut) {
        Pool storage P = _listed(PoolId.unwrap(p));
        if (P.x == 0 || P.y == 0 || amountIn > OracleLib.MAX_RESERVE) return 0;
        uint256 inEff = amountIn * (BPS - _params(PoolId.unwrap(p)).feeBps) / BPS;
        (uint256 rIn, uint256 rOut) = buyX ? (uint256(P.y), uint256(P.x)) : (uint256(P.x), uint256(P.y));
        return FPM.mulDiv(rOut, inEff, rIn + inEff);
    }

    // ================================================================== internals: swap

    function _swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode)
        internal
        returns (SwapResult memory r)
    {
        Trade memory t = _prepare(account, PoolId.unwrap(p), buyX, amountIn, mode);
        r.amountOut = _settle(_pools[t.id], t);
        if (mode != SwapMode.LIQUIDATION) _anchor(t, r);
        if (r.amountOut < minOut) revert InsufficientOutput();
        emit Swapped(account, p, buyX, amountIn, r.amountOut, mode, r.anchorLossUsd);
    }

    /// @dev Poke, then the pre-trade guards of `mode` (A8.4): EVERYDAY and AGENT need a warm pool, the spot within
    ///      E_BAND of pO and amountIn <= 2% of the input reserve; STRONG needs
    ///      amountIn <= 10% of the input reserve; LIQUIDATION has no pre-trade guard.
    function _prepare(address account, uint8 id, bool buyX, uint256 amountIn, SwapMode mode)
        internal
        returns (Trade memory t)
    {
        Pool storage P = _live(id);
        if (amountIn == 0 || amountIn > OracleLib.MAX_RESERVE) revert BadAmount();
        if (account == address(0)) revert BadDestination();
        P.o.poke(P.x, P.y, block.timestamp);
        PoolParams memory pp = _params(id);
        t.account = account;
        t.id = id;
        t.buyX = buyX;
        t.mode = mode;
        t.amountIn = amountIn;
        t.inEff = amountIn * (BPS - pp.feeBps) / BPS;
        t.proto = amountIn * pp.protocolFeeBps / BPS;
        t.px = _px(P);
        uint256 rIn = buyX ? P.y : P.x;
        if (mode == SwapMode.EVERYDAY || mode == SwapMode.AGENT) {
            _warm(P);
            _inBand(t.px.s36, t.px.pO36);
            if (amountIn * BPS > rIn * K.E_MAX_DEPTH_BPS) revert TooDeep();
        } else if (mode == SwapMode.STRONG) {
            if (amountIn * BPS > rIn * K.Q_MAX_DEPTH_BPS) revert TooDeep();
        }
    }

    /// @dev Fill rule (EVERYDAY / AGENT, unchanged from A8.4): out >= 99% of the 24 h anchor output net of the fee
    ///      (buy: inEff / low24; sell: inEff * high24). Counted figures (fee-inclusive), against (lowA, highA) =
    ///      (low24, high24) for EVERYDAY / AGENT and (min(low24, floor), max(high24, peak)) for STRONG (the listing
    ///      extremes: a manipulation already held longer than any window cannot hide a strong-key loss):
    ///      buy : gross = amountIn / lowA (X); loss = (gross - out) x lowA, up; notional = amountIn (the fUSD leg: a
    ///            buy loses at most what it pays).
    ///      sell: gross = amountIn * highA; loss = gross - out; notional = max(out, amountIn x pHi), up.
    function _anchor(Trade memory t, SwapResult memory r) internal pure {
        Px memory q = t.px;
        uint256 out = r.amountOut;
        uint256 fillAnchor;
        bool strong = t.mode == SwapMode.STRONG;
        if (t.buyX) {
            fillAnchor = FPM.mulDiv(t.inEff, E36, q.low36);
            uint256 lo = strong ? q.loS : q.low36;
            uint256 gross = FPM.mulDiv(t.amountIn, E36, lo);
            if (gross > out) r.anchorLossUsd = FPM.mulDivUp(gross - out, lo, E36);
            r.notionalUsd = t.amountIn;
        } else {
            fillAnchor = FPM.mulDiv(t.inEff, q.high36, E36);
            uint256 hi = strong ? q.hiS : q.high36;
            uint256 gross = FPM.mulDiv(t.amountIn, hi, E36);
            if (gross > out) r.anchorLossUsd = gross - out;
            uint256 xv = FPM.mulDivUp(t.amountIn, q.pHi, E36);
            r.notionalUsd = xv > out ? xv : out;
        }
        if ((t.mode == SwapMode.EVERYDAY || t.mode == SwapMode.AGENT) && out * BPS < fillAnchor * K.E_FILL_BPS) {
            revert PriceProtection();
        }
    }

    /// @dev Move the shares and update the curve. Returns the value credited to the account (rounded down).
    function _settle(Pool storage P, Trade memory t) internal returns (uint256 amountOut) {
        address holder = poolHolder(PoolId.wrap(t.id));
        (AssetId aIn, AssetId aOut) =
            t.buyX ? (AssetId.wrap(K.FUSD), AssetId.wrap(P.asset)) : (AssetId.wrap(P.asset), AssetId.wrap(K.FUSD));
        uint256 ilfOut = LEDGER.toAmount(aOut, RAY2);
        uint256 toPool = t.amountIn - t.proto;
        uint256 rIn = t.buyX ? P.y : P.x;
        uint256 rOut = t.buyX ? P.x : P.y;
        uint256 dOut = FPM.mulDiv(rOut, t.inEff, rIn + t.inEff); // < rOut
        uint256 sIn = FPM.mulDivUp(toPool, RAY2, LEDGER.toAmount(aIn, RAY2)); // debit: up
        uint256 sOut = FPM.mulDiv(dOut, RAY2, ilfOut); // credit: down
        LEDGER.moveShares(aIn, t.account, holder, sIn);
        if (t.proto != 0) LEDGER.toReserve(aIn, t.account, t.proto);
        if (sOut != 0) LEDGER.moveShares(aOut, holder, t.account, sOut);
        amountOut = FPM.mulDiv(sOut, ilfOut, RAY2);
        if (t.buyX) {
            _setCurve(P, rOut - dOut, rIn + toPool);
            P.sharesU = uint128(uint256(P.sharesU) + sIn);
            P.sharesX = uint128(uint256(P.sharesX) - sOut);
        } else {
            _setCurve(P, rIn + toPool, rOut - dOut);
            P.sharesX = uint128(uint256(P.sharesX) + sIn);
            P.sharesU = uint128(uint256(P.sharesU) - sOut);
        }
    }

    // ================================================================== internals: liquidity

    function _addChecked(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        internal
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd)
    {
        _guard();
        _only(accounts);
        if (mode != SwapMode.EVERYDAY && mode != SwapMode.STRONG) revert Unauthorized();
        if (account == address(0)) revert BadDestination();
        AddOut memory a = _add(account, PoolId.unwrap(p), maxX, maxU, mode);
        if (a.lp < minLP) revert InsufficientOutput();
        emit LiquidityChanged(account, p, true, a.lp, a.amountX, a.amountU);
        return (a.lp, a.amountX, a.amountU, a.notionalUsd, a.anchorLossUsd);
    }

    struct AddOut {
        uint256 lp;
        uint256 amountX;
        uint256 amountU;
        uint256 notionalUsd;
        uint256 anchorLossUsd;
    }

    function _add(address account, uint8 id, uint256 maxX, uint256 maxU, SwapMode mode)
        internal
        returns (AddOut memory a)
    {
        Pool storage P = _listed(id);
        Ilf memory f = _ilfs(P.asset);
        if (P.lpTotal == 0) {
            if (mode != SwapMode.STRONG) revert PriceProtection(); // no price exists to guard an everyday add
            a.lp = _firstMint(P, id, account, maxX, maxU, f);
            (a.amountX, a.amountU) = (maxX, maxU);
        } else {
            if (P.x == 0 || P.y == 0) revert NoLiquidity();
            P.o.poke(P.x, P.y, block.timestamp);
            _fold(P, id, f);
            Px memory q = _lpGuard(P, mode, true);
            (a.lp, a.amountX, a.amountU) = _mint(P, id, account, maxX, maxU, f);
            a.notionalUsd = FPM.mulDivUp(a.amountX, q.pHi, E36) + a.amountU;
            a.anchorLossUsd = _ilAtAnchors(a.amountX, a.amountU, q, mode == SwapMode.STRONG);
        }
    }

    function _firstMint(Pool storage P, uint8 id, address account, uint256 maxX, uint256 maxU, Ilf memory f)
        internal
        returns (uint256 lp)
    {
        if (maxX == 0 || maxU == 0) revert BadAmount();
        if (maxX > OracleLib.MAX_RESERVE || maxU > OracleLib.MAX_RESERVE) revert OutOfBounds();
        uint256 total = FPM.sqrt(maxX * maxU);
        if (total <= K.MIN_LP_BURN) revert BadAmount();
        uint256 sX = FPM.mulDivUp(maxX, RAY2, f.x); // taken: up, so the curve (maxX, maxU) is covered (I5)
        uint256 sU = FPM.mulDivUp(maxU, RAY2, f.u);
        _take(P, id, account, sX, sU);
        _setCurve(P, maxX, maxU);
        P.sharesX = uint128(sX);
        P.sharesU = uint128(sU);
        P.lpTotal = uint128(total);
        lp = total - K.MIN_LP_BURN;
        _lp[id][K.DEAD] += K.MIN_LP_BURN;
        _lp[id][account] += lp;
        P.o.init(maxX, maxU, block.timestamp);
    }

    /// @dev Move LP deposit shares from the account to the pool holder.
    function _take(Pool storage P, uint8 id, address account, uint256 sX, uint256 sU) internal {
        address holder = poolHolder(PoolId.wrap(id));
        LEDGER.moveShares(AssetId.wrap(P.asset), account, holder, sX);
        LEDGER.moveShares(AssetId.wrap(K.FUSD), account, holder, sU);
    }

    function _mint(Pool storage P, uint8 id, address account, uint256 maxX, uint256 maxU, Ilf memory f)
        internal
        returns (uint256 lp, uint256 amountX, uint256 amountU)
    {
        uint256 L = P.lpTotal;
        lp = _lpFor(P, maxX, maxU, f);
        uint256 sX = FPM.mulDivUp(P.sharesX, lp, L); // taken: up
        uint256 sU = FPM.mulDivUp(P.sharesU, lp, L);
        _take(P, id, account, sX, sU);
        amountX = FPM.mulDivUp(sX, f.x, RAY2);
        amountU = FPM.mulDivUp(sU, f.u, RAY2);
        _setCurve(P, P.x + FPM.mulDiv(P.x, lp, L), P.y + FPM.mulDiv(P.y, lp, L)); // curve grows: down
        P.sharesX = uint128(uint256(P.sharesX) + sX);
        P.sharesU = uint128(uint256(P.sharesU) + sU);
        P.lpTotal = uint128(L + lp);
        _lp[id][account] += lp;
    }

    /// @dev Units a deposit of at most (maxX, maxU) buys: min over sides of floor(floor(max / v) * L / sigma), so
    ///      the shares taken, ceil(sigma * lp / L), never exceed floor(max / v) and their value never exceeds max.
    function _lpFor(Pool storage P, uint256 maxX, uint256 maxU, Ilf memory f) internal view returns (uint256 lp) {
        uint256 L = P.lpTotal;
        uint256 sigX = P.sharesX;
        uint256 sigU = P.sharesU;
        if (sigX == 0 || sigU == 0) revert NoLiquidity();
        uint256 lx = FPM.mulDiv(FPM.mulDiv(maxX, RAY2, f.x), L, sigX);
        uint256 lu = FPM.mulDiv(FPM.mulDiv(maxU, RAY2, f.u), L, sigU);
        lp = lx < lu ? lx : lu;
        if (lp == 0) revert BadAmount();
    }

    /// @dev Remove (EVERYDAY / STRONG from KeelAccounts; LIQUIDATION = KeelCredit's unwind, no price rule).
    function _remove(address account, uint8 id, uint256 lp, SwapMode mode)
        internal
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        Pool storage P = _withLp(id);
        Ilf memory f = _ilfs(P.asset);
        P.o.poke(P.x, P.y, block.timestamp);
        _fold(P, id, f);
        Px memory q = _lpGuard(P, mode, false);
        (uint256 sX, uint256 sU) = _burnUnits(P, id, account, lp);
        _give(P, id, account, sX, sU);
        amountX = FPM.mulDiv(sX, f.x, RAY2);
        amountU = FPM.mulDiv(sU, f.u, RAY2);
        notionalUsd = FPM.mulDivUp(amountX, q.pHi, E36);
    }

    /// @dev Move LP withdrawal shares from the pool holder to the account.
    function _give(Pool storage P, uint8 id, address account, uint256 sX, uint256 sU) internal {
        address holder = poolHolder(PoolId.wrap(id));
        if (sX != 0) LEDGER.moveShares(AssetId.wrap(P.asset), holder, account, sX);
        if (sU != 0) LEDGER.moveShares(AssetId.wrap(K.FUSD), holder, account, sU);
    }

    /// @dev Burn `lp` units of `account`: returns floor(sigma * lp / L) shares of each side and shrinks the curve by
    ///      ceil(c * lp / L) (A5.5), then records the lower depth in the buckets.
    function _burnUnits(Pool storage P, uint8 id, address account, uint256 lp) internal returns (uint256 sX, uint256 sU) {
        if (lp == 0) revert BadAmount();
        uint256 bal = _lp[id][account];
        if (bal < lp) revert InsufficientBalance();
        uint256 L = P.lpTotal; // > lp, since DEAD's units are never burned
        sX = FPM.mulDiv(P.sharesX, lp, L); // returned: down
        sU = FPM.mulDiv(P.sharesU, lp, L);
        _lp[id][account] = bal - lp;
        P.lpTotal = uint128(L - lp);
        P.sharesX = uint128(uint256(P.sharesX) - sX);
        P.sharesU = uint128(uint256(P.sharesU) - sU);
        uint256 nx = P.x - FPM.mulDivUp(P.x, lp, L); // curve shrinks: up
        uint256 ny = P.y - FPM.mulDivUp(P.y, lp, L);
        P.x = uint128(nx);
        P.y = uint128(ny);
        P.o.noteK(nx, ny, block.timestamp);
    }

    /// @dev Fold interest surplus into the curve at the curve's own price (A5.5): fx = min(sX, sU * x / y), fu =
    ///      fx * y / x, both rounded down, so the price never rises and falls by less than one unit of y.
    function _fold(Pool storage P, uint8 id, Ilf memory f) internal {
        uint256 x = P.x;
        uint256 y = P.y;
        if (x == 0 || y == 0) return;
        uint256 vX = FPM.mulDiv(P.sharesX, f.x, RAY2);
        uint256 vU = FPM.mulDiv(P.sharesU, f.u, RAY2);
        if (vX <= x || vU <= y) return;
        uint256 fx = vX - x;
        uint256 cap = FPM.mulDiv(vU - y, x, y);
        if (cap < fx) fx = cap;
        uint256 fu = FPM.mulDiv(fx, y, x);
        if (fx == 0 || fu == 0) return;
        if (x + fx > OracleLib.MAX_RESERVE || y + fu > OracleLib.MAX_RESERVE) return; // stays as unfolded surplus
        P.x = uint128(x + fx);
        P.y = uint128(y + fu);
        emit Folded(PoolId.wrap(id), fx, fu);
    }

    /// @dev After a loss: scale x and y by min(v(sigmaX) / x, v(sigmaU) / y) if either exceeds its owned value
    ///      (price kept up to one unit of rounding; I5 restored), then record the lower depth.
    function _rescale(Pool storage P, Ilf memory f) internal {
        uint256 x = P.x;
        uint256 y = P.y;
        uint256 vX = FPM.mulDiv(P.sharesX, f.x, RAY2);
        uint256 vU = FPM.mulDiv(P.sharesU, f.u, RAY2);
        if (x <= vX && y <= vU) return;
        uint256 nx;
        uint256 ny;
        if (vX * y <= vU * x) {
            // (values and curve reserves are <= 2^112, so the products fit)
            nx = vX;
            ny = FPM.mulDiv(y, vX, x);
        } else {
            ny = vU;
            nx = FPM.mulDiv(x, vU, y);
        }
        P.x = uint128(nx);
        P.y = uint128(ny);
        P.o.noteK(nx, ny, block.timestamp);
    }

    // ================================================================== internals: guards and helpers

    function _listed(uint8 id) internal view returns (Pool storage P) {
        P = _pools[id];
        if (!P.listed) revert NoLiquidity();
    }

    function _withLp(uint8 id) internal view returns (Pool storage P) {
        P = _listed(id);
        if (P.lpTotal == 0) revert NoLiquidity();
    }

    function _live(uint8 id) internal view returns (Pool storage P) {
        P = _withLp(id);
        if (P.x == 0 || P.y == 0) revert NoLiquidity();
    }

    function _params(uint8 id) internal view returns (PoolParams memory pp) {
        pp = PARAMS.poolParams(PoolId.wrap(id));
        // KeelParams' fixed pool values (fee 30 Bps, protocol share 5 Bps) keep inEff and toPool positive
    }

    function _ilfs(uint8 asset) internal view returns (Ilf memory f) {
        f.x = LEDGER.toAmount(AssetId.wrap(asset), RAY2);
        f.u = LEDGER.toAmount(AssetId.wrap(K.FUSD), RAY2);
    }

    /// @dev Prices after this block's poke (spot 0 on a degenerate curve).
    function _px(Pool storage P) internal view returns (Px memory q) {
        if (P.x != 0 && P.y != 0) q.s36 = FPM.mulDiv(P.y, E36, P.x);
        OracleLib.Anchors memory a = P.o.anchors();
        (q.pO36, q.low36, q.high36) = (a.pO36, a.low36, a.high36);
        // strong-key anchors: the listing extremes widened by the 24 h ones (the 24 h values carry the 1-tick widening)
        q.loS = a.floor < a.low36 ? a.floor : a.low36;
        q.hiS = a.peak > a.high36 ? a.peak : a.high36;
        uint256 hi = q.s36 > q.hiS ? q.s36 : q.hiS;
        if (a.high7 > hi) hi = a.high7;
        q.pHi = hi;
    }

    /// @dev Liquidity price rules (after this block's poke and fold). Add (E and EQ, D14): spot within E_BAND of pO
    ///      and within [low24, high24] widened by 1%; E also needs the pool warm. Remove: E
    ///      needs the pool warm and spot within the widened [low24, high24]; EQ and KeelCredit's unwind have no price
    ///      rule and work even on a degenerate curve.
    function _lpGuard(Pool storage P, SwapMode mode, bool add) internal view returns (Px memory q) {
        q = _px(P);
        bool everyday = mode == SwapMode.EVERYDAY;
        if (!add && !everyday) return q;
        if (q.s36 == 0) revert NoLiquidity();
        if (everyday) _warm(P);
        if (add) _inBand(q.s36, q.pO36);
        if (q.s36 * BPS < q.low36 * (BPS - K.E_LP_BAND_BPS) || q.s36 * BPS > q.high36 * (BPS + K.E_LP_BAND_BPS)) {
            revert PriceProtection();
        }
    }

    /// @dev Impermanent loss of a deposit (a X, b fUSD) if the price returns to q: a*q + b - 2*sqrt(a*b*q) =
    ///      (sqrt(a*q) - sqrt(b))^2, maximised over q in {low24, high24} (EVERYDAY) or {min(low24, floor),
    ///      max(high24, peak)} (STRONG, the listing extremes). Rounded up: with u = sqrt(a*q) in [floor sqrt(floor(a*q)),
    ///      ceil sqrt(ceil(a*q))] and v = sqrt(b) likewise, |u - v| is at most the larger of the two cross
    ///      differences, which is then squared.
    function _ilAtAnchors(uint256 a, uint256 b, Px memory q, bool strong) internal pure returns (uint256) {
        uint256 lo = strong ? q.loS : q.low36;
        uint256 hi = strong ? q.hiS : q.high36;
        uint256 l1 = _ilAt(a, b, lo);
        uint256 l2 = _ilAt(a, b, hi);
        return l1 > l2 ? l1 : l2;
    }

    function _ilAt(uint256 a, uint256 b, uint256 q36) internal pure returns (uint256) {
        uint256 uLo = FPM.sqrt(FPM.mulDiv(a, q36, E36));
        uint256 uHi = _sqrtUp(FPM.mulDivUp(a, q36, E36));
        uint256 vLo = FPM.sqrt(b);
        uint256 vHi = _sqrtUp(b);
        uint256 d1 = uHi > vLo ? uHi - vLo : 0;
        uint256 d2 = vHi > uLo ? vHi - uLo : 0;
        uint256 d = d1 > d2 ? d1 : d2;
        return d * d;
    }

    function _sqrtUp(uint256 v) internal pure returns (uint256 r) {
        r = FPM.sqrt(v);
        if (r * r < v) r += 1;
    }

    function _warm(Pool storage P) internal view {
        if (block.timestamp < uint256(P.o.bornAt) + K.TWAP_WINDOW) revert PriceProtection();
    }

    /// @dev |spot - pO| <= 0.5% of pO.
    function _inBand(uint256 s36, uint256 pO36) internal pure {
        uint256 d = s36 > pO36 ? s36 - pO36 : pO36 - s36;
        if (d * BPS > pO36 * K.E_BAND_BPS) revert PriceProtection();
    }

    /// @dev Write the curve, enforcing the supported ranges (reserves <= 2^112, spot real 1e-14 .. 1e20).
    function _setCurve(Pool storage P, uint256 x, uint256 y) internal {
        if (x == 0 || y == 0 || x > OracleLib.MAX_RESERVE || y > OracleLib.MAX_RESERVE) revert OutOfBounds();
        uint256 s36 = FPM.mulDiv(y, E36, x);
        if (s36 < OracleLib.MIN_P36 || s36 > OracleLib.MAX_P36) revert OutOfBounds();
        P.x = uint128(x);
        P.y = uint128(y);
    }
}
