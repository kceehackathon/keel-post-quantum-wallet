// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {KeelConstants} from "../interfaces/KeelTypes.sol";
import {OutOfBounds} from "../interfaces/KeelErrors.sol";

/// @title FixedPointMath
/// @notice Wad (1e18) logarithm and exponential for the oracle (ARCHITECTURE 8.1, 8.2), the speed-limit factor
///         1.1^(dt/1800), and thin wrappers over OpenZeppelin `Math` for square root and full-precision mulDiv.
/// @dev `lnWad` and `expWad` are ported from Solady `FixedPointMathLib` (MIT, https://github.com/Vectorized/solady,
///      tag v0.1.26, src/utils/FixedPointMathLib.sol), which credits Remco Bloemen (MIT, https://2π.com/22/exp-ln).
///      The rational approximations and constants are copied verbatim. Changes in the port: the domain checks revert
///      with Solidity custom errors (same names and selectors as Solady) so they appear in callers' ABIs.
///
///      Rounding, per function (tested in test/app/lib/fixed-point-math.test.js against an independent BigInt
///      reference with 60 significant digits):
///        - lnWad:   approximation, |error| < 1.06 wei measured over the whole domain, almost always below the
///                   exact value (98.6% of cases) but NOT strictly directed; over-estimates are < 1 wei.
///                   Monotonically non-decreasing.
///        - expWad:  approximation with relative error < 1e-17 (+ integer truncation of the result); NOT directed.
///                   Monotonically non-decreasing. Returns 0 for x <= ln(0.5e-18).
///        - powBpsTime: rounds DOWN (result <= the exact value, never above), within 1e-12 relative for the
///                   oracle's use (1.1 per 1,800 s). Exactly 1e18 when dt == 0 or rateBps == 0. Saturates at 1e36.
///        - sqrt:    floor.
///        - mulDiv:  floor. mulDivUp: ceiling. Both revert if the result does not fit in uint256 or d == 0.
library FixedPointMath {
    /// @notice lnWad of a non-positive number.
    error LnWadUndefined();
    /// @notice expWad of an input whose result does not fit in int256 (x >= ~135.3e18).
    error ExpOverflow();

    uint256 internal constant WAD = KeelConstants.WAD;

    /// @notice Saturation value of powBpsTime: 1e18 as a real factor (1e36 Wad). A factor this large already spans
    ///         the 1e-12 to 1e30 Wad price range in a few steps, and pO x POW_MAX still fits in uint256.
    uint256 internal constant POW_MAX = 1e36;
    /// @dev floor(ln(1e18) * 1e18): exponents at or above this saturate to POW_MAX.
    int256 private constant POW_MAX_X = 41_446_531_673_892_822_312;
    /// @dev Downward guard on ln(base) in powBpsTime, in wei. The measured |lnWad error| is <= 1 wei.
    int256 private constant LN_GUARD = 1;
    /// @dev Downward guard on the final exponential in powBpsTime: one part in 1e14, plus 1 wei.
    uint256 private constant EXP_GUARD_DIV = 1e14;

    /// @notice Natural logarithm of a Wad number, in Wad.
    /// @param x the argument, Wad; must be > 0.
    /// @return r ln(x / 1e18) * 1e18 (negative for x < 1e18).
    function lnWad(int256 x) internal pure returns (int256 r) {
        if (x <= 0) revert LnWadUndefined();
        /// @solidity memory-safe-assembly
        assembly {
            // We want to convert `x` from `10**18` fixed point to `2**96` fixed point.
            // We do this by multiplying by `2**96 / 10**18`. But since
            // `ln(x * C) = ln(x) + ln(C)`, we can simply do nothing here
            // and add `ln(2**96 / 10**18)` at the end.

            // Compute `k = log2(x) - 96`, `r = 159 - k = 255 - log2(x) = 255 ^ log2(x)`.
            r := shl(7, lt(0xffffffffffffffffffffffffffffffff, x))
            r := or(r, shl(6, lt(0xffffffffffffffff, shr(r, x))))
            r := or(r, shl(5, lt(0xffffffff, shr(r, x))))
            r := or(r, shl(4, lt(0xffff, shr(r, x))))
            r := or(r, shl(3, lt(0xff, shr(r, x))))
            // forgefmt: disable-next-item
            r := xor(r, byte(and(0x1f, shr(shr(r, x), 0x8421084210842108cc6318c6db6d54be)),
                0xf8f9f9faf9fdfafbf9fdfcfdfafbfcfef9fafdfafcfcfbfefafafcfbffffffff))

            // Reduce range of x to (1, 2) * 2**96
            // ln(2^k * x) = k * ln(2) + ln(x)
            x := shr(159, shl(r, x))

            // Evaluate using a (8, 8)-term rational approximation.
            // `p` is made monic, we will multiply by a scale factor later.
            // forgefmt: disable-next-item
            let p := sub( // This heavily nested expression is to avoid stack-too-deep for via-ir.
                sar(96, mul(add(43456485725739037958740375743393,
                sar(96, mul(add(24828157081833163892658089445524,
                sar(96, mul(add(3273285459638523848632254066296,
                    x), x))), x))), x)), 11111509109440967052023855526967)
            p := sub(sar(96, mul(p, x)), 45023709667254063763336534515857)
            p := sub(sar(96, mul(p, x)), 14706773417378608786704636184526)
            p := sub(mul(p, x), shl(96, 795164235651350426258249787498))
            // We leave `p` in `2**192` basis so we don't need to scale it back up for the division.

            // `q` is monic by convention.
            let q := add(5573035233440673466300451813936, x)
            q := add(71694874799317883764090561454958, sar(96, mul(x, q)))
            q := add(283447036172924575727196451306956, sar(96, mul(x, q)))
            q := add(401686690394027663651624208769553, sar(96, mul(x, q)))
            q := add(204048457590392012362485061816622, sar(96, mul(x, q)))
            q := add(31853899698501571402653359427138, sar(96, mul(x, q)))
            q := add(909429971244387300277376558375, sar(96, mul(x, q)))

            // `p / q` is in the range `(0, 0.125) * 2**96`.

            // Finalization, we need to:
            // - Multiply by the scale factor `s = 5.549…`.
            // - Add `ln(2**96 / 10**18)`.
            // - Add `k * ln(2)`.
            // - Multiply by `10**18 / 2**96 = 5**18 >> 78`.

            // The q polynomial is known not to have zeros in the domain.
            // No scaling required because p is already `2**96` too large.
            p := sdiv(p, q)
            // Multiply by the scaling factor: `s * 5**18 * 2**96`, base is now `5**18 * 2**192`.
            p := mul(1677202110996718588342820967067443963516166, p)
            // Add `ln(2) * k * 5**18 * 2**192`.
            // forgefmt: disable-next-item
            p := add(mul(16597577552685614221487285958193947469193820559219878177908093499208371, sub(159, r)), p)
            // Add `ln(2**96 / 10**18) * 5**18 * 2**192`.
            p := add(600920179829731861736702779321621459595472258049074101567377883020018308, p)
            // Base conversion: mul `2**18 / 2**192`.
            r := sar(174, p)
        }
    }

    /// @notice e^x for a Wad exponent, in Wad.
    /// @param x the exponent, Wad; must be < ~135.3e18.
    /// @return r exp(x / 1e18) * 1e18 (0 when the result is below 0.5 wei).
    function expWad(int256 x) internal pure returns (int256 r) {
        unchecked {
            // When the result is less than 0.5 we return zero.
            // This happens when `x <= (log(1e-18) * 1e18) ~ -4.15e19`.
            if (x <= -41446531673892822313) return r;

            // When the result is greater than `(2**255 - 1) / 1e18` we can not represent it as
            // an int. This happens when `x >= floor(log((2**255 - 1) / 1e18) * 1e18) ≈ 135`.
            if (x >= 135305999368893231589) revert ExpOverflow();

            // `x` is now in the range `(-42, 136) * 1e18`. Convert to `(-42, 136) * 2**96`
            // for more intermediate precision and a binary basis. This base conversion
            // is a multiplication by 1e18 / 2**96 = 5**18 / 2**78.
            x = (x << 78) / 5 ** 18;

            // Reduce range of x to (-½ ln 2, ½ ln 2) * 2**96 by factoring out powers
            // of two such that exp(x) = exp(x') * 2**k, where k is an integer.
            // Solving this gives k = round(x / log(2)) and x' = x - k * log(2).
            int256 k = ((x << 96) / 54916777467707473351141471128 + 2 ** 95) >> 96;
            x = x - k * 54916777467707473351141471128;

            // `k` is in the range `[-61, 195]`.

            // Evaluate using a (6, 7)-term rational approximation.
            // `p` is made monic, we'll multiply by a scale factor later.
            int256 y = x + 1346386616545796478920950773328;
            y = ((y * x) >> 96) + 57155421227552351082224309758442;
            int256 p = y + x - 94201549194550492254356042504812;
            p = ((p * y) >> 96) + 28719021644029726153956944680412240;
            p = p * x + (4385272521454847904659076985693276 << 96);

            // We leave `p` in `2**192` basis so we don't need to scale it back up for the division.
            int256 q = x - 2855989394907223263936484059900;
            q = ((q * x) >> 96) + 50020603652535783019961831881945;
            q = ((q * x) >> 96) - 533845033583426703283633433725380;
            q = ((q * x) >> 96) + 3604857256930695427073651918091429;
            q = ((q * x) >> 96) - 14423608567350463180887372962807573;
            q = ((q * x) >> 96) + 26449188498355588339934803723976023;

            /// @solidity memory-safe-assembly
            assembly {
                // Div in assembly because solidity adds a zero check despite the unchecked.
                // The q polynomial won't have zeros in the domain as all its roots are complex.
                // No scaling is necessary because p is already `2**96` too large.
                r := sdiv(p, q)
            }

            // r should be in the range `(0.09, 0.25) * 2**96`.

            // We now need to multiply r by:
            // - The scale factor `s ≈ 6.031367120`.
            // - The `2**k` factor from the range reduction.
            // - The `1e18 / 2**96` factor for base conversion.
            // We do this all at once, with an intermediate result in `2**213`
            // basis, so the final right shift is always by a positive amount.
            r = int256((uint256(r) * 3822833074963236453042738258902158003155416615667) >> uint256(195 - k));
        }
    }

    /// @notice (1 + rateBps / 10,000) ^ (dt / period) in Wad, rounded DOWN, saturating at POW_MAX.
    /// @dev Used for the oracle speed limit f = 1.1^(dt/1800) (rateBps = SPEED_LIMIT_BPS, period = TWAP_WINDOW).
    ///      Computed as expWad(lnWad(base) * dt / period) with two downward guards (1 wei on the log, then 1e-14
    ///      relative + 1 wei on the result), so the value is never above the exact power. The result is at least
    ///      1e18 (the exact value is >= 1). Rounding down makes the speed limit slightly tighter, never looser.
    /// @param rateBps growth per period in basis points (1,000 = +10%).
    /// @param dt elapsed time, seconds.
    /// @param period length of one period, seconds; must be > 0.
    /// @return f the factor, Wad, in [1e18, POW_MAX].
    function powBpsTime(uint256 rateBps, uint256 dt, uint256 period) internal pure returns (uint256 f) {
        if (period == 0) revert OutOfBounds();
        if (dt == 0 || rateBps == 0) return WAD;
        if (rateBps > type(uint128).max) revert OutOfBounds(); // keeps base far below 2^255
        int256 l = lnWad(int256(WAD + rateBps * 1e14)) - LN_GUARD;
        if (l <= 0) return WAD; // unreachable for rateBps >= 1 (ln(1.0001) ~ 1e14 wei); kept for safety
        if (dt > type(uint128).max) dt = type(uint128).max; // the result saturates long before this
        uint256 xu = Math.mulDiv(uint256(l), dt, period); // floor
        if (xu >= uint256(POW_MAX_X)) return POW_MAX;
        f = uint256(expWad(int256(xu)));
        unchecked {
            f -= f / EXP_GUARD_DIV + 1; // f >= ~1e18 here, so no underflow
        }
        if (f < WAD) return WAD;
        if (f > POW_MAX) return POW_MAX;
    }

    /// @notice Integer square root, rounded down (OpenZeppelin Math.sqrt).
    /// @param x the radicand.
    /// @return r floor(sqrt(x)).
    function sqrt(uint256 x) internal pure returns (uint256 r) {
        r = Math.sqrt(x);
    }

    /// @notice floor(x * y / d) with a 512-bit intermediate (OpenZeppelin Math.mulDiv).
    /// @dev Reverts if d == 0 or the result overflows uint256.
    function mulDiv(uint256 x, uint256 y, uint256 d) internal pure returns (uint256) {
        return Math.mulDiv(x, y, d);
    }

    /// @notice ceil(x * y / d) with a 512-bit intermediate (OpenZeppelin Math.mulDiv, Rounding.Ceil).
    /// @dev Reverts if d == 0 or the result overflows uint256.
    function mulDivUp(uint256 x, uint256 y, uint256 d) internal pure returns (uint256) {
        return Math.mulDiv(x, y, d, Math.Rounding.Ceil);
    }
}
