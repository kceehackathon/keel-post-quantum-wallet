// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {RiskLib} from "../../../app/lib/RiskLib.sol";
import {OracleLib} from "../../../app/lib/OracleLib.sol";
import {OracleView} from "../../../app/interfaces/KeelTypes.sol";

/// @title LibProps (TEST ONLY)
/// @notice Exposes RiskLib's pure functions and an OracleLib state machine for the property tests of
///         test/app/invariants/libs.test.js (no Foundry / Halmos in this environment: properties are checked by
///         exhaustive edge grids and seeded random sequences in Hardhat instead).
contract LibProps {
    using OracleLib for OracleLib.State;

    OracleLib.State internal _o;
    uint256 internal _x;
    uint256 internal _y;

    function refReserves(uint256 kr, uint256 pr) external pure returns (uint256, uint256) { return RiskLib.refReserves(kr, pr); }
    function exitValue(uint256 xr, uint256 yr, uint256 q) external pure returns (uint256) { return RiskLib.exitValue(xr, yr, q); }
    function buyBack(uint256 xr, uint256 yr, uint256 q) external pure returns (uint256) { return RiskLib.buyBack(xr, yr, q); }
    function lpValue(uint256 yr, uint256 lp, uint256 L) external pure returns (uint256) { return RiskLib.lpValue(yr, lp, L); }
    function healthBps(uint256 w, uint256 d) external pure returns (uint256) { return RiskLib.healthBps(w, d); }
    function ceilingRaw(uint256 c, uint256 k, uint256 lo, uint256 pO) external pure returns (uint256) { return RiskLib.ceilingRaw(c, k, lo, pO); }
    function debtCeiling(uint256 c, uint256 k, uint256 hi, uint256 pO) external pure returns (uint256) { return RiskLib.debtCeiling(c, k, hi, pO); }
    function ratchet(uint256 raw, uint256 v, uint256 t, uint256 nowTs) external pure returns (uint256) { return RiskLib.ratchet(raw, v, t, nowTs); }
    function discountBps(uint256 h) external pure returns (uint256) { return RiskLib.discountBps(h); }
    function saleMinOut(uint256 xr, uint256 yr, bool sellX, uint256 a, uint256 fee) external pure returns (uint256) { return RiskLib.saleMinOut(xr, yr, sellX, a, fee); }
    function liqRepay(RiskLib.LiqIn memory x) external pure returns (uint256) { return RiskLib.liqRepay(x); }

    /// @notice Batched ratchet (for monotonicity sweeps).
    function ratchetBatch(uint256 raw, uint256 v, uint256 t, uint256[] calldata nows) external pure returns (uint256[] memory out) {
        out = new uint256[](nows.length);
        for (uint256 i; i < nows.length; ++i) out[i] = RiskLib.ratchet(raw, v, t, nows[i]);
    }

    // ------------------------------------------------------------------ OracleLib state machine

    struct Step {
        uint8 op; // 0 poke, 1 noteK (curve changed by liquidity), 2 set curve then poke (a trade)
        uint256 x;
        uint256 y;
        uint256 t;
    }

    struct Seen {
        uint256 pO;
        uint256 low24;
        uint256 high24;
        uint256 spot;
        uint256 kNow;
        uint256 kMin24;
        uint256 low7d;
        uint256 high7d;
        uint256 kMin7d;
        uint256 peak;
        uint256 floor;
        uint256 t;
    }

    /// @notice init at (x, y, t0), then run `steps`; returns the oracle as seen right after each step.
    function runOracle(uint256 x0, uint256 y0, uint256 t0, Step[] calldata steps) external returns (Seen[] memory seen) {
        delete _o;
        _o.init(x0, y0, t0);
        _x = x0;
        _y = y0;
        seen = new Seen[](steps.length);
        for (uint256 i; i < steps.length; ++i) {
            Step calldata s = steps[i];
            if (s.op == 2) {
                _o.poke(_x, _y, s.t); // oracle writes happen before any trade in a block (I15)
                _x = s.x;
                _y = s.y;
            } else if (s.op == 1) {
                _x = s.x;
                _y = s.y;
                _o.noteK(_x, _y, s.t);
            } else {
                _o.poke(_x, _y, s.t);
            }
            (OracleView memory v, int256 ln) = _o.view_(_x, _y, s.t);
            OracleLib.Ext memory e = _o.ext(_x, _y, s.t, ln);
            seen[i] = Seen(v.pOWad, v.low24Wad, v.high24Wad, v.spotWad, v.kNow, v.kMin24, e.low7dWad, e.high7dWad, e.kMin7d, e.peakWad, e.floorWad, s.t);
        }
    }
}
