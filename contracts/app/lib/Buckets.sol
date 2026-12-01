// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KeelConstants} from "../interfaces/KeelTypes.sol";
import {LimitExceeded} from "../interfaces/KeelErrors.sol";

/// @title Buckets
/// @notice Rolling sums of fUSD values for the limits of ARCHITECTURE 6.3: a per-day limit is enforced over the
///         current hour bucket plus the previous 24 (25 hourly buckets), and a per-30-day limit over the current day
///         bucket plus the previous 30 (31 daily buckets).
/// @dev Why this bounds every sliding window (A6.3): a charge at time t with h = floor(t / 3600) is accepted only if
///      the sum over hours [h - 24, h] (which starts at (h - 24) * 3600 <= t - 86,400) plus the charge is <= L. Take
///      any closed window [s, s + 86,400] and its last accepted charge t. Every earlier charge in the window lies in
///      [t - 86,400, t], hence in those 25 hours, so the window's total is <= L. Same with days: 31 daily buckets cover
///      [(d - 30) * 86,400, t] which contains [t - 30 days, t]. Test buckets.no_sliding_window_exceeds_limit.
///
///      Storage (one Rolling per account and bucket id; 21 slots used of 23 reserved; a steady-state charge touches
///      three: head, one hour slot, one day slot):
///        head    : hourSum (84 bits) | monthSum (84) | lastHour (32) | hourMask (25) | dayMask (31)
///        hourAmt : 25 hourly amounts, 3 x 84 bits per slot (index = hour mod 25)
///        dayAmt  : 31 daily amounts, 3 x 84 bits per slot (index = day mod 31)
///      A mask bit is set iff that ring lane holds the amount of a live hour (day). Lanes with a clear bit may hold
///      stale data, which is ignored and overwritten; nothing is ever zeroed, so a long gap costs nothing. Moving the
///      clock from hour L to hour h expires exactly the lanes of hours L+1 .. h (each held hour k - 25), subtracting
///      their amounts from the running sum; a gap of >= 25 hours clears everything. Days work the same way with day
///      = hour / 24. hourSum is the sum of the live hourly lanes, monthSum of the live daily lanes.
///
///      Units and rounding: amounts are fUSD base units, already rounded UP by the caller (A5.3). Sums are exact
///      (no rounding inside). A limit above MAX_SUM (2^84 - 1, about 1.9e25 base units = 19.3 million fUSD at 18
///      decimals, 77x the hard maximum daily total) is treated as MAX_SUM, which can only refuse more, never less.
///
///      Use one mode per Rolling: either always `charge(b, amount, dayLimit, ...)` (day only, buckets 6, 7, 8) or
///      always `charge(b, amount, dayLimit, monthLimit, ...)` (day and 30 days, buckets 1-4). Mixing would leave the
///      30-day ring incomplete. Time is never taken backwards: a `now` before the last recorded hour is treated as
///      that hour (charges then land in the newest bucket, which is conservative).
library Buckets {
    uint256 internal constant HOUR = 3_600;
    uint256 internal constant HOURS_PER_DAY = 24;
    uint256 internal constant NH = KeelConstants.HOUR_BUCKETS; // 25
    uint256 internal constant ND = KeelConstants.DAY_BUCKETS; // 31
    /// @notice Largest sum (and effective limit) a ring can hold.
    uint256 internal constant MAX_SUM = (uint256(1) << 84) - 1;

    uint256 private constant LANE = 84;
    uint256 private constant LANE_MASK = (uint256(1) << 84) - 1;
    uint256 private constant MONTH_SHIFT = 84;
    uint256 private constant LAST_SHIFT = 168;
    uint256 private constant HMASK_SHIFT = 200;
    uint256 private constant DMASK_SHIFT = 225;
    uint256 private constant HMASK_ALL = (uint256(1) << 25) - 1;
    uint256 private constant DMASK_ALL = (uint256(1) << 31) - 1;

    struct Rolling {
        uint256 head;
        uint256[11] hourAmt; // 25 lanes in slots 0..8; slots 9 and 10 are never touched (same type as dayAmt)
        uint256[11] dayAmt; // 31 lanes in slots 0..10
    }

    /// @dev Unpacked head.
    struct Head {
        uint256 hourSum;
        uint256 monthSum;
        uint256 lastHour;
        uint256 hourMask;
        uint256 dayMask;
    }

    // ------------------------------------------------------------------ charge

    /// @notice Charge `amount` against a per-day limit only (25 hourly buckets).
    /// @param b the ring.
    /// @param amount fUSD base units, rounded up by the caller. 0 is a no-op.
    /// @param dayLimit the limit per rolling day.
    /// @param which bucket id reported in LimitExceeded.
    /// @param nowTs block.timestamp (passed in so that callers and tests control the clock).
    function charge(Rolling storage b, uint256 amount, uint256 dayLimit, uint8 which, uint256 nowTs) internal {
        _charge(b, amount, dayLimit, 0, false, which, nowTs);
    }

    /// @notice Charge `amount` against a per-day limit (25 hourly buckets) and a per-30-day limit (31 daily buckets).
    /// @dev Reverts LimitExceeded(which) if either would be exceeded; nothing is recorded then.
    function charge(Rolling storage b, uint256 amount, uint256 dayLimit, uint256 monthLimit, uint8 which, uint256 nowTs)
        internal
    {
        _charge(b, amount, dayLimit, monthLimit, true, which, nowTs);
    }

    function _charge(
        Rolling storage b,
        uint256 amount,
        uint256 dayLimit,
        uint256 monthLimit,
        bool withMonth,
        uint8 which,
        uint256 nowTs
    ) private {
        if (amount == 0) return;
        (Head memory hd, uint256 h) = _advanced(b, nowTs, withMonth);

        if (!_fits(hd.hourSum, amount, dayLimit)) revert LimitExceeded(which);
        if (withMonth && !_fits(hd.monthSum, amount, monthLimit)) revert LimitExceeded(which);

        // Both sums stay <= MAX_SUM (checked by _fits), and each lane is <= its sum, so lanes never overflow 84 bits.
        uint256 i = h % NH;
        hd.hourMask = _add(b.hourAmt, hd.hourMask, i, amount);
        hd.hourSum += amount;
        if (withMonth) {
            uint256 j = (h / HOURS_PER_DAY) % ND;
            hd.dayMask = _add(b.dayAmt, hd.dayMask, j, amount);
            hd.monthSum += amount;
        }
        b.head = _pack(hd);
    }

    // ------------------------------------------------------------------ views

    /// @notice What a day-only charge would still accept right now: min(dayLimit, MAX_SUM) - live day sum, floor 0.
    /// @dev charge(b, x, dayLimit, ...) at the same time succeeds iff x <= this value.
    function remaining(Rolling storage b, uint256 dayLimit, uint256 nowTs) internal view returns (uint256 dayLeft) {
        (Head memory hd,) = _advanced(b, nowTs, false);
        dayLeft = _left(hd.hourSum, dayLimit);
    }

    /// @notice What a day-and-30-day charge would still accept right now, per window.
    /// @dev charge(b, x, dayLimit, monthLimit, ...) succeeds iff x <= min(dayLeft, monthLeft).
    function remaining(Rolling storage b, uint256 dayLimit, uint256 monthLimit, uint256 nowTs)
        internal
        view
        returns (uint256 dayLeft, uint256 monthLeft)
    {
        (Head memory hd,) = _advanced(b, nowTs, true);
        dayLeft = _left(hd.hourSum, dayLimit);
        monthLeft = _left(hd.monthSum, monthLimit);
    }

    /// @notice Live sums right now: over the last 25 hourly buckets and the last 31 daily buckets.
    function used(Rolling storage b, uint256 nowTs) internal view returns (uint256 daySum, uint256 monthSum) {
        (Head memory hd,) = _advanced(b, nowTs, true);
        return (hd.hourSum, hd.monthSum);
    }

    // ------------------------------------------------------------------ internals

    /// @dev The head as it would be at `nowTs` after expiring old lanes (reads only), and the current hour.
    function _advanced(Rolling storage b, uint256 nowTs, bool withMonth)
        private
        view
        returns (Head memory hd, uint256 h)
    {
        hd = _unpack(b.head);
        h = nowTs / HOUR;
        if (h > type(uint32).max) h = type(uint32).max; // year ~490,000; keeps lastHour in 32 bits
        uint256 last = hd.lastHour;
        if (h <= last) return (hd, last);

        // Hours L+1 .. h: lane k % 25 held hour k - 25, which is now older than h - 24.
        if (h - last >= NH) {
            hd.hourSum = 0;
            hd.hourMask = 0;
        } else {
            (hd.hourSum, hd.hourMask) = _expire(b.hourAmt, hd.hourSum, hd.hourMask, last, h, NH);
        }
        if (withMonth) {
            uint256 ld = last / HOURS_PER_DAY;
            uint256 d = h / HOURS_PER_DAY;
            if (d > ld) {
                if (d - ld >= ND) {
                    hd.monthSum = 0;
                    hd.dayMask = 0;
                } else {
                    (hd.monthSum, hd.dayMask) = _expire(b.dayAmt, hd.monthSum, hd.dayMask, ld, d, ND);
                }
            }
        }
        hd.lastHour = h;
    }

    /// @dev Expire the lanes of periods from+1 .. to (to - from < n) of a ring of n lanes: subtract live amounts.
    function _expire(uint256[11] storage ring, uint256 sum, uint256 mask, uint256 from, uint256 to, uint256 n)
        private
        view
        returns (uint256, uint256)
    {
        for (uint256 k = from + 1; k <= to; ++k) {
            uint256 i = k % n;
            uint256 bit = uint256(1) << i;
            if (mask & bit != 0) {
                sum -= (ring[i / 3] >> ((i % 3) * LANE)) & LANE_MASK; // checked: an inconsistent ring fails closed
                mask &= ~bit;
            }
        }
        return (sum, mask);
    }

    /// @dev Add `amount` to lane i (a clear mask bit means the lane is stale and counts as 0). Returns the new mask.
    function _add(uint256[11] storage ring, uint256 mask, uint256 i, uint256 amount) private returns (uint256) {
        uint256 bit = uint256(1) << i;
        uint256 shift = (i % 3) * LANE;
        uint256 word = ring[i / 3];
        uint256 old = mask & bit != 0 ? (word >> shift) & LANE_MASK : 0;
        ring[i / 3] = (word & ~(LANE_MASK << shift)) | ((old + amount) << shift);
        return mask | bit;
    }

    /// @dev True iff sum + amount <= min(limit, MAX_SUM), without overflow.
    function _fits(uint256 sum, uint256 amount, uint256 limit) private pure returns (bool) {
        if (limit > MAX_SUM) limit = MAX_SUM;
        return sum < limit && amount <= limit - sum;
    }

    /// @dev min(limit, MAX_SUM) - sum, floored at 0.
    function _left(uint256 sum, uint256 limit) private pure returns (uint256) {
        if (limit > MAX_SUM) limit = MAX_SUM;
        return sum >= limit ? 0 : limit - sum;
    }

    function _unpack(uint256 w) private pure returns (Head memory hd) {
        hd.hourSum = w & LANE_MASK;
        hd.monthSum = (w >> MONTH_SHIFT) & LANE_MASK;
        hd.lastHour = (w >> LAST_SHIFT) & 0xffffffff;
        hd.hourMask = (w >> HMASK_SHIFT) & HMASK_ALL;
        hd.dayMask = (w >> DMASK_SHIFT) & DMASK_ALL;
    }

    function _pack(Head memory hd) private pure returns (uint256) {
        return hd.hourSum | (hd.monthSum << MONTH_SHIFT) | (hd.lastHour << LAST_SHIFT) | (hd.hourMask << HMASK_SHIFT)
            | (hd.dayMask << DMASK_SHIFT);
    }
}
