// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Buckets} from "../../../app/lib/Buckets.sol";
import {LimitExceeded} from "../../../app/interfaces/KeelErrors.sol";

/// @title BucketsHarness
/// @notice Test-only wrapper exposing Buckets (P01). One ring per uint256 key. `runSequence` replays a whole list of
///         charges in one call (each through an external self-call so a refused charge is caught and recorded), which
///         lets the fuzz tests try hundreds of thousands of charges with eth_call.
contract BucketsHarness {
    using Buckets for Buckets.Rolling;

    mapping(uint256 => Buckets.Rolling) internal rings;

    /// @notice Gas measured around one Buckets.charge with block.timestamp (library call only, cold slots included).
    event ChargeGas(uint256 gasUsed);

    /// @notice Day-only charge at an explicit time.
    /// @custom:authority ANY (test harness)
    function chargeDay(uint256 key, uint256 amount, uint256 dayLimit, uint8 which, uint256 nowTs) external {
        rings[key].charge(amount, dayLimit, which, nowTs);
    }

    /// @notice Day and 30-day charge at an explicit time.
    /// @custom:authority ANY (test harness)
    function chargeBoth(uint256 key, uint256 amount, uint256 dayLimit, uint256 monthLimit, uint8 which, uint256 nowTs)
        external
    {
        rings[key].charge(amount, dayLimit, monthLimit, which, nowTs);
    }

    /// @notice Day and 30-day charge at block.timestamp, emitting the gas used by the library call.
    /// @custom:authority ANY (test harness)
    function chargeMeasured(uint256 key, uint256 amount, uint256 dayLimit, uint256 monthLimit, uint8 which) external {
        uint256 g = gasleft();
        rings[key].charge(amount, dayLimit, monthLimit, which, block.timestamp);
        g -= gasleft();
        emit ChargeGas(g);
    }

    /// @notice Day-only charge at block.timestamp, emitting the gas used by the library call.
    /// @custom:authority ANY (test harness)
    function chargeDayMeasured(uint256 key, uint256 amount, uint256 dayLimit, uint8 which) external {
        uint256 g = gasleft();
        rings[key].charge(amount, dayLimit, which, block.timestamp);
        g -= gasleft();
        emit ChargeGas(g);
    }

    /// @notice Day-only remaining allowance.
    /// @custom:authority ANY (test harness)
    function remainingDay(uint256 key, uint256 dayLimit, uint256 nowTs) external view returns (uint256) {
        return rings[key].remaining(dayLimit, nowTs);
    }

    /// @notice Day and 30-day remaining allowances.
    /// @custom:authority ANY (test harness)
    function remainingBoth(uint256 key, uint256 dayLimit, uint256 monthLimit, uint256 nowTs)
        external
        view
        returns (uint256 dayLeft, uint256 monthLeft)
    {
        return rings[key].remaining(dayLimit, monthLimit, nowTs);
    }

    /// @notice Live day and 30-day sums.
    /// @custom:authority ANY (test harness)
    function usedAt(uint256 key, uint256 nowTs) external view returns (uint256 daySum, uint256 monthSum) {
        return rings[key].used(nowTs);
    }

    /// @notice Configuration of one replayed sequence.
    struct Seq {
        uint256 key;
        uint256 dayLimit;
        uint256 monthLimit;
        bool withMonth;
        uint8 which;
    }

    /// @notice Replay charges on ring `s.key`; ok[i] says whether charge i was accepted. A refusal must be exactly
    ///         LimitExceeded(s.which); anything else bubbles up and fails the call.
    /// @custom:authority ANY (test harness; use with eth_call)
    function runSequence(Seq calldata s, uint256[] calldata times, uint256[] calldata amounts)
        external
        returns (bool[] memory ok)
    {
        ok = new bool[](times.length);
        bytes32 expected = keccak256(abi.encodeWithSelector(LimitExceeded.selector, s.which));
        for (uint256 i; i < times.length; ++i) {
            try this.chargeOne(s, amounts[i], times[i]) {
                ok[i] = true;
            } catch (bytes memory err) {
                if (keccak256(err) != expected) {
                    assembly {
                        revert(add(err, 32), mload(err))
                    }
                }
            }
        }
    }

    /// @notice One charge for runSequence (external so a revert can be caught).
    /// @custom:authority ANY (test harness)
    function chargeOne(Seq calldata s, uint256 amount, uint256 nowTs) external {
        if (s.withMonth) rings[s.key].charge(amount, s.dayLimit, s.monthLimit, s.which, nowTs);
        else rings[s.key].charge(amount, s.dayLimit, s.which, nowTs);
    }
}
