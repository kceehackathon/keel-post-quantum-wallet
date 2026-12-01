// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KeelConstants as K} from "../interfaces/KeelTypes.sol";
import {FixedPointMath as FPM} from "./FixedPointMath.sol";

/// @title RiskLib
/// @notice Pure risk arithmetic of KeelCredit (ARCHITECTURE 5.6, 8.3, 8.5, 8.6, 8.8, with the v2 rules of
///         docs/MODEL_FINDINGS.md): reference reserves, exit value, buy-back cost, LP value, the collateral and
///         volatile-debt ceilings with the x1.25-per-7-days ratchet, and the liquidation size to health 1.10.
/// @dev Internal library (compiled into KeelCredit, no linking). Every formula mirrors model/credit.js exactly,
///      including its rounding, unless a line says otherwise:
///      - x_r = floor sqrt(floor(k_r * 1e18 / p_r)), y_r = floor sqrt(floor(k_r * p_r / 1e18));
///      - V(q) = floor(y_r q / (x_r + q)); C(q) = ceil(y_r q / (x_r - q)), INF if q >= x_r;
///      - V_LP(lp) = floor(y_r lp (2L - lp) / L^2);
///      - raw collateral ceiling = floor(ceilingBps * floor sqrt(floor(kMin7d * min(low7d, pO) / 1e18)) / BPS);
///      - volatile-debt ceiling = floor(ceilingBps * floor sqrt(floor(kMin7d * 1e18 / max(high7d, pO))) / BPS);
///      - ratchet: min(raw, floor(v * expWad(floor(ln(1.25) * dt / 7 days)) / 1e18)).
///      "Infinite" is INF = 2^128 - 1 (the model uses 2^255): sums saturate at INF, so every comparison against a
///      finite figure gives the model's answer. Products stay inside 256 bits through FixedPointMath.mulDiv for curve
///      reserves up to 2^112 (KeelPools' supported range) as long as the reference price is within the pool's
///      supported price range; outside it the call reverts (never a wrong figure).
library RiskLib {
    uint256 internal constant WAD = K.WAD;
    uint256 internal constant BPS = K.BPS;
    /// @dev "Infinite" buy-back cost or debt (saturating).
    uint256 internal constant INF = type(uint128).max;
    /// @dev ln(1.25) in Wad, as model/math.js lnWad(1.25e18) computes it.
    int256 internal constant LN_1_25 = 223_143_551_314_209_756;
    uint256 internal constant WEEK = 7 days;
    /// @dev Above this exponent the grown ceiling is irrelevant (a factor > e^100): the raw ceiling binds.
    int256 internal constant MAX_GROWTH_EXP = 100e18;

    // ------------------------------------------------------------------ exit value (A5.6)

    /// @notice Reference reserves for price `pr` (Wad) and depth `kr`.
    function refReserves(uint256 kr, uint256 pr) internal pure returns (uint256 xr, uint256 yr) {
        if (pr == 0 || kr == 0) return (0, 0);
        xr = FPM.sqrt(FPM.mulDiv(kr, WAD, pr));
        yr = FPM.sqrt(FPM.mulDiv(kr, pr, WAD));
    }

    /// @notice Exit value of q units of X: y_r q / (x_r + q), rounded down (0 for an unpriced pool).
    function exitValue(uint256 xr, uint256 yr, uint256 q) internal pure returns (uint256) {
        if (q == 0 || yr == 0) return 0;
        return FPM.mulDiv(yr, q, xr + q);
    }

    /// @notice Buy-back cost of q units of X: y_r q / (x_r - q), rounded up; INF if q >= x_r (or the pool is unpriced).
    function buyBack(uint256 xr, uint256 yr, uint256 q) internal pure returns (uint256) {
        if (q == 0) return 0;
        if (q >= xr) return INF;
        uint256 c = FPM.mulDivUp(yr, q, xr - q);
        return c > INF ? INF : c;
    }

    /// @notice Curve value of lp units out of L: y_r f (2 - f) with f = lp / L, rounded down.
    function lpValue(uint256 yr, uint256 lp, uint256 L) internal pure returns (uint256) {
        if (lp == 0 || L == 0 || yr == 0) return 0;
        if (lp > L) lp = L;
        return FPM.mulDiv(yr, lp * (2 * L - lp), L * L);
    }

    /// @notice a + b saturating at INF.
    function addSat(uint256 a, uint256 b) internal pure returns (uint256) {
        if (a >= INF || b >= INF) return INF;
        uint256 s = a + b;
        return s > INF ? INF : s;
    }

    /// @notice Health in Bps from a Bps-weighted collateral sum and a debt (type(uint256).max without debt, 0 if the
    ///         debt is infinite).
    function healthBps(uint256 weighted, uint256 debt) internal pure returns (uint256) {
        if (debt == 0) return type(uint256).max;
        if (debt >= INF) return 0;
        return weighted / debt;
    }

    // ------------------------------------------------------------------ ceilings (v2: F1, F3)

    /// @notice Raw collateral ceiling of X in fUSD: ceilingBps x sqrt(kMin7d x min(low7d, pO)) (the fUSD side at the
    ///         trailing 7-day minimum depth and price).
    function ceilingRaw(uint256 ceilingBps, uint256 kMin7d, uint256 low7d, uint256 pO) internal pure returns (uint256) {
        uint256 p = low7d < pO ? low7d : pO;
        if (p == 0 || kMin7d == 0) return 0;
        return FPM.mulDiv(ceilingBps, FPM.sqrt(FPM.mulDiv(kMin7d, p, WAD)), BPS);
    }

    /// @notice Volatile-debt ceiling of X in X units: ceilingBps x sqrt(kMin7d / max(high7d, pO)).
    function debtCeiling(uint256 ceilingBps, uint256 kMin7d, uint256 high7d, uint256 pO) internal pure returns (uint256) {
        uint256 p = high7d > pO ? high7d : pO;
        if (p == 0 || kMin7d == 0) return 0;
        return FPM.mulDiv(ceilingBps, FPM.sqrt(FPM.mulDiv(kMin7d, WAD, p)), BPS);
    }

    /// @notice The ratchet: the effective ceiling follows `raw` down at once and grows from the stored value `v`
    ///         (stored at `t`) by at most x1.25 per 7 days.
    function ratchet(uint256 raw, uint256 v, uint256 t, uint256 nowTs) internal pure returns (uint256) {
        if (nowTs <= t) return raw < v ? raw : v;
        int256 e = (LN_1_25 * int256(nowTs - t)) / int256(WEEK);
        if (e >= MAX_GROWTH_EXP) return raw;
        uint256 grown = FPM.mulDiv(v, uint256(FPM.expWad(e)), WAD);
        return raw < grown ? raw : grown;
    }

    // ------------------------------------------------------------------ liquidation (A8.6, D60, D70)

    /// @notice Inputs of the liquidation size.
    struct LiqIn {
        uint256 dv; // sum of buy-back costs at the liquidation reference (fUSD)
        uint256 cvBps; // sum LT x V at the liquidation reference (Bps-weighted fUSD)
        uint256 ltC; // LT of the seized collateral (Bps)
        uint256 dBps; // discount (mode A) or sale cost (mode B)
        uint256 debtUsd; // the debt in the repaid asset, valued at pO (fUSD, rounded down)
        uint256 collUsd; // the seized collateral's balance, valued at pO (fUSD, rounded down)
        uint256 maxRepay; // the caller's bound (fUSD)
        uint256 smallDebt; // SMALL_DEBT_FULL (fUSD base units)
        bool dust; // the seized collateral's value at the reference is below SMALL_DEBT_FULL: the 25% clamp lifts
    }

    /// @notice Repay value r (fUSD): (1.10 Dv - Cv) / (1.10 - LT_c (1 + d)) rounded up, the whole debt if Dv < 100
    ///         fUSD (or infinite), clamped to the debt, to maxRepay and (unless dust) to 25% of the collateral's value.
    function liqRepay(LiqIn memory x) internal pure returns (uint256 r) {
        if (x.dv < x.smallDebt || x.dv >= INF) {
            r = x.debtUsd;
        } else {
            uint256 num = uint256(K.LIQ_TARGET_BPS) * x.dv;
            if (num > x.cvBps) {
                uint256 den = uint256(K.LIQ_TARGET_BPS) - (x.ltC * (BPS + x.dBps)) / BPS;
                r = FPM.mulDivUp(num - x.cvBps, 1, den);
            }
        }
        if (r > x.debtUsd) r = x.debtUsd;
        if (r > x.maxRepay) r = x.maxRepay;
        if (!x.dust) {
            uint256 cap = (x.collUsd * K.LIQ_MAX_SEIZE_BPS) / BPS;
            if (r > cap) r = cap;
        }
    }

    /// @notice Mode A discount d = clamp(1 - H_LT, 2%, 10%) in Bps.
    function discountBps(uint256 hLtBps) internal pure returns (uint256 d) {
        d = hLtBps >= BPS ? 0 : BPS - hLtBps;
        if (d < K.LIQ_MIN_DISCOUNT_BPS) d = K.LIQ_MIN_DISCOUNT_BPS;
        if (d > K.LIQ_MAX_DISCOUNT_BPS) d = K.LIQ_MAX_DISCOUNT_BPS;
    }

    /// @notice Pool-sale minimum output: the quote at the liquidation reference net of the pool fee, x 0.97.
    function saleMinOut(uint256 xr, uint256 yr, bool sellX, uint256 amountIn, uint256 feeBps) internal pure returns (uint256) {
        uint256 eff = (amountIn * (BPS - feeBps)) / BPS;
        uint256 quote = sellX ? FPM.mulDiv(yr, eff, xr + eff) : FPM.mulDiv(xr, eff, yr + eff);
        return FPM.mulDiv(quote, BPS - K.POOL_SALE_SLIPPAGE_BPS, BPS);
    }
}
