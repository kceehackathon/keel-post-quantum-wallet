// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FixedPointMath} from "../../../app/lib/FixedPointMath.sol";

/// @title FixedPointMathHarness
/// @notice Test-only wrapper exposing FixedPointMath (P01), with batch entry points so the tests can check many
///         thousands of inputs per eth_call.
contract FixedPointMathHarness {
    /// @notice lnWad(x).
    /// @custom:authority ANY (pure test harness)
    function lnWad(int256 x) external pure returns (int256) {
        return FixedPointMath.lnWad(x);
    }

    /// @notice expWad(x).
    /// @custom:authority ANY (pure test harness)
    function expWad(int256 x) external pure returns (int256) {
        return FixedPointMath.expWad(x);
    }

    /// @notice lnWad over an array.
    /// @custom:authority ANY (pure test harness)
    function lnBatch(int256[] calldata xs) external pure returns (int256[] memory r) {
        r = new int256[](xs.length);
        for (uint256 i; i < xs.length; ++i) r[i] = FixedPointMath.lnWad(xs[i]);
    }

    /// @notice expWad over an array.
    /// @custom:authority ANY (pure test harness)
    function expBatch(int256[] calldata xs) external pure returns (int256[] memory r) {
        r = new int256[](xs.length);
        for (uint256 i; i < xs.length; ++i) r[i] = FixedPointMath.expWad(xs[i]);
    }

    /// @notice expWad(lnWad(x)) over an array.
    /// @custom:authority ANY (pure test harness)
    function expLnBatch(int256[] calldata xs) external pure returns (int256[] memory r) {
        r = new int256[](xs.length);
        for (uint256 i; i < xs.length; ++i) r[i] = FixedPointMath.expWad(FixedPointMath.lnWad(xs[i]));
    }

    /// @notice lnWad(expWad(y)) over an array.
    /// @custom:authority ANY (pure test harness)
    function lnExpBatch(int256[] calldata ys) external pure returns (int256[] memory r) {
        r = new int256[](ys.length);
        for (uint256 i; i < ys.length; ++i) r[i] = FixedPointMath.lnWad(FixedPointMath.expWad(ys[i]));
    }

    /// @notice powBpsTime(rateBps, dt, period).
    /// @custom:authority ANY (pure test harness)
    function powBpsTime(uint256 rateBps, uint256 dt, uint256 period) external pure returns (uint256) {
        return FixedPointMath.powBpsTime(rateBps, dt, period);
    }

    /// @notice powBpsTime over arrays of equal length.
    /// @custom:authority ANY (pure test harness)
    function powBatch(uint256[] calldata rates, uint256[] calldata dts, uint256[] calldata periods)
        external
        pure
        returns (uint256[] memory r)
    {
        r = new uint256[](rates.length);
        for (uint256 i; i < rates.length; ++i) r[i] = FixedPointMath.powBpsTime(rates[i], dts[i], periods[i]);
    }

    /// @notice sqrt(x).
    /// @custom:authority ANY (pure test harness)
    function sqrt(uint256 x) external pure returns (uint256) {
        return FixedPointMath.sqrt(x);
    }

    /// @notice sqrt over an array.
    /// @custom:authority ANY (pure test harness)
    function sqrtBatch(uint256[] calldata xs) external pure returns (uint256[] memory r) {
        r = new uint256[](xs.length);
        for (uint256 i; i < xs.length; ++i) r[i] = FixedPointMath.sqrt(xs[i]);
    }

    /// @notice mulDiv(x, y, d), floor.
    /// @custom:authority ANY (pure test harness)
    function mulDiv(uint256 x, uint256 y, uint256 d) external pure returns (uint256) {
        return FixedPointMath.mulDiv(x, y, d);
    }

    /// @notice mulDivUp(x, y, d), ceiling.
    /// @custom:authority ANY (pure test harness)
    function mulDivUp(uint256 x, uint256 y, uint256 d) external pure returns (uint256) {
        return FixedPointMath.mulDivUp(x, y, d);
    }

    /// @notice Gas used by one powBpsTime call (for the report).
    /// @custom:authority ANY (pure test harness)
    function powGas(uint256 rateBps, uint256 dt, uint256 period) external view returns (uint256 g) {
        g = gasleft();
        FixedPointMath.powBpsTime(rateBps, dt, period);
        g -= gasleft();
    }

    /// @notice Gas used by one lnWad and one expWad call (for the report).
    /// @custom:authority ANY (pure test harness)
    function lnExpGas(int256 x) external view returns (uint256 gLn, uint256 gExp) {
        gLn = gasleft();
        int256 l = FixedPointMath.lnWad(x);
        gLn -= gasleft();
        gExp = gasleft();
        FixedPointMath.expWad(l);
        gExp -= gasleft();
    }
}
