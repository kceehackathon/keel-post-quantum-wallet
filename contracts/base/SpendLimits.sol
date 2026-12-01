// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SpendLimits
/// @notice Fixed-window spending cap: at most `perPeriod` units per window of `periodSec` seconds, where the window
///         index is block.timestamp / periodSec. Ported from the prototype account's `_spend`.
/// @dev The caller owns the storage (one Cap and one Spent per key, e.g. per account and token) and decides who may
///      change a Cap. Fixed windows allow up to twice `perPeriod` across a window boundary (see docs/BASE.md).
library SpendLimits {
    /// @notice A cap: `perPeriod` units per `periodSec` seconds. periodSec == 0 means "no cap configured".
    struct Cap {
        uint128 perPeriod;
        uint32 periodSec;
    }

    /// @notice Spending recorded in a window.
    struct Spent {
        uint64 period;
        uint192 amount;
    }

    /// @notice No cap is configured (periodSec == 0).
    error NoCap();
    /// @notice The amount would exceed the cap for the current window.
    error CapExceeded();

    /// @notice Record `amt` against the cap, reverting if it does not fit.
    /// @param cp the configured cap.
    /// @param s storage slot holding the window's running total.
    /// @param amt amount to spend.
    function spend(Cap memory cp, Spent storage s, uint256 amt) internal {
        if (cp.periodSec == 0) revert NoCap();
        if (amt > cp.perPeriod) revert CapExceeded(); // also keeps the sum below from overflowing
        uint64 period = uint64(block.timestamp / cp.periodSec);
        Spent memory cur = s;
        uint256 total = (cur.period == period ? uint256(cur.amount) : 0) + amt;
        if (total > cp.perPeriod) revert CapExceeded();
        s.period = period;
        s.amount = uint192(total);
    }

    /// @notice Amount still available in the current window.
    /// @param cp the configured cap.
    /// @param s the running total.
    /// @return remaining units that can still be spent now (0 if no cap is configured).
    function remaining(Cap memory cp, Spent storage s) internal view returns (uint256) {
        if (cp.periodSec == 0) return 0;
        uint64 period = uint64(block.timestamp / cp.periodSec);
        Spent memory cur = s;
        uint256 used = cur.period == period ? uint256(cur.amount) : 0;
        return used >= cp.perPeriod ? 0 : cp.perPeriod - used;
    }
}
