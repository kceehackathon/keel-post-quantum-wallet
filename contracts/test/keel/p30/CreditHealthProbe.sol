// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Unhealthy} from "../../../app/interfaces/KeelErrors.sol";

/// @title CreditHealthProbe
/// @notice Stand-in for KeelCredit in front of the REAL KeelAccounts (A1, merged), used to show which KeelAccounts paths
///         apply the health rule (D20) on an account with debt. It is wired into KeelLedger as the credit module, so it
///         can create debt (KeelLedger.borrow) and enable collateral (setCollateralBit). With `strict`, every
///         requireHealthAfter reverts Unhealthy (as KeelCredit would for an outflow that leaves H_CF below the
///         minimum) and is counted. TEST ONLY.
contract CreditHealthProbe {
    bool public strict;
    uint256 public calls;

    function setStrict(bool on) external {
        strict = on;
    }

    /// @notice KeelCredit.requireHealthAfter as KeelAccounts calls it.
    function requireHealthAfter(address, uint256) external {
        calls += 1;
        if (strict) revert Unhealthy();
    }

    /// @notice Forward `data` to `target` as the credit module (reverts bubble up).
    function exec(address target, bytes calldata data) external returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
