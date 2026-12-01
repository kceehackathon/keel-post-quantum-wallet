// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoolId, SwapMode, SwapResult, OracleView} from "../../../app/interfaces/KeelTypes.sol";
import {IKeelPools} from "../../../app/interfaces/IKeelPools.sol";
import {Buckets} from "../../../app/lib/Buckets.sol";
import {FixedPointMath as FPM} from "../../../app/lib/FixedPointMath.sol";

interface IPoolsEx {
    function addLiquidityEx(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd);
}

/// @title PoolsModuleHarness
/// @notice Stand-in for KeelAccounts / KeelCredit / KeelPolicy / ClaimDesk in P20 tests, wired into the REAL
///         KeelLedger and KeelPools. exec() forwards arbitrary calldata from this address (reverts bubble up). It
///         answers the module views the ledger reads (isOpen: every address is open; flagsOf: nothing set).
///
///         It also models the wallet key's (E) swap and liquidity path of KeelAccounts A2 with the REAL Buckets
///         library: eSwap / eAdd / eRemove call KeelPools in EVERYDAY mode and charge bucket 3 (eSwap notional,
///         default 500 / 2,500 per rolling day / 30 days) and bucket 4 (eLoss, 10 / 50), reverting
///         LimitExceeded(3 | 4) exactly as KeelPolicy would. `rules` selects which figures are charged:
///           0 = ARCHITECTURE as written (A6.3, A8.4, D14): swap notional = the fUSD leg (buy: amountIn; sell:
///               amountOut), loss = max(0, inEff x 24 h anchor - out) (fee excluded), liquidity notional = X leg at
///               max(spot, pO, high24) taken from the oracle view before the call;
///           1 = the coordinator's 2026-11-28 rules: the figures KeelPools returns (notional = larger leg at pHi;
///               loss fee-inclusive against the 7-day-widened anchor; adds also charge their anchor loss to eLoss).
///         TEST ONLY.
contract PoolsModuleHarness {
    using Buckets for Buckets.Rolling;

    uint256 public immutable unit;
    uint8 public rules;
    uint256 public swapDay;
    uint256 public lossDay;
    mapping(address => Buckets.Rolling) internal _swapB;
    mapping(address => Buckets.Rolling) internal _lossB;

    /// @notice Last everyday result (for tests reading figures of a state-changing call).
    uint256 public lastOut;
    uint256 public lastNotional;
    uint256 public lastLoss;

    constructor(uint256 fusdUnit) {
        unit = fusdUnit;
        swapDay = 500 * fusdUnit;
        lossDay = 10 * fusdUnit;
    }

    function setRules(uint8 r) external {
        rules = r;
    }

    function setLimits(uint256 swapDay_, uint256 lossDay_) external {
        swapDay = swapDay_;
        lossDay = lossDay_;
    }

    // ---- module views the ledger reads
    function isOpen(address) external pure returns (bool) {
        return true;
    }

    function flagsOf(address) external pure returns (bool, bool, address) {
        return (false, false, address(0));
    }

    /// @notice Forward `data` to `target` as this contract.
    function exec(address target, bytes calldata data) external payable returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    // ---- the wallet key's swap and liquidity path (E)

    function eSwap(IKeelPools pools, address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut)
        external
        returns (SwapResult memory r)
    {
        OracleView memory o = pools.oracle(p);
        r = pools.swap(account, p, buyX, amountIn, minOut, SwapMode.EVERYDAY);
        uint256 notional = r.notionalUsd;
        uint256 loss = r.anchorLossUsd;
        if (rules == 0) {
            uint256 inEff = amountIn * 9_970 / 10_000;
            if (buyX) {
                notional = amountIn;
                uint256 a = FPM.mulDiv(inEff, 1e18, o.low24Wad);
                loss = a > r.amountOut ? FPM.mulDivUp(a - r.amountOut, o.low24Wad, 1e18) : 0;
            } else {
                notional = r.amountOut;
                uint256 a = FPM.mulDiv(inEff, o.high24Wad, 1e18);
                loss = a > r.amountOut ? a - r.amountOut : 0;
            }
        }
        _charge(account, notional, loss);
        (lastOut, lastNotional, lastLoss) = (r.amountOut, notional, loss);
    }

    function eAdd(IKeelPools pools, address account, PoolId p, uint256 maxX, uint256 maxU)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU)
    {
        OracleView memory o = pools.oracle(p);
        uint256 notional;
        uint256 loss;
        (lp, amountX, amountU, notional, loss) =
            IPoolsEx(address(pools)).addLiquidityEx(account, p, maxX, maxU, 0, SwapMode.EVERYDAY);
        if (rules == 0) {
            notional = FPM.mulDivUp(amountX, _max3(o.spotWad, o.pOWad, o.high24Wad), 1e18);
            loss = 0;
        }
        _charge(account, notional, loss);
        (lastOut, lastNotional, lastLoss) = (lp, notional, loss);
    }

    function eRemove(IKeelPools pools, address account, PoolId p, uint256 lp)
        external
        returns (uint256 amountX, uint256 amountU)
    {
        OracleView memory o = pools.oracle(p);
        uint256 notional;
        (amountX, amountU, notional) = pools.removeLiquidity(account, p, lp, 0, 0, SwapMode.EVERYDAY);
        if (rules == 0) notional = FPM.mulDivUp(amountX, _max3(o.spotWad, o.pOWad, o.high24Wad), 1e18);
        _charge(account, notional, 0);
        (lastOut, lastNotional, lastLoss) = (amountX, notional, 0);
    }

    // ---- the strong key's swap and liquidity path (EQ, both keys stolen): anchor loss of swaps and adds is charged to
    //      qStranger (bucket 6, 1,000 a rolling day, D12 and the coordinator's rules); no notional cap
    mapping(address => Buckets.Rolling) internal _qB;

    function qSwap(IKeelPools pools, address account, PoolId p, bool buyX, uint256 amountIn)
        external
        returns (SwapResult memory r)
    {
        r = pools.swap(account, p, buyX, amountIn, 0, SwapMode.STRONG);
        _qB[account].charge(r.anchorLossUsd, 1_000 * unit, 6, block.timestamp);
        (lastOut, lastNotional, lastLoss) = (r.amountOut, r.notionalUsd, r.anchorLossUsd);
    }

    function qAdd(IKeelPools pools, address account, PoolId p, uint256 maxX, uint256 maxU) external {
        (uint256 l,,, uint256 n, uint256 loss) = IPoolsEx(address(pools)).addLiquidityEx(account, p, maxX, maxU, 0, SwapMode.STRONG);
        _qB[account].charge(loss, 1_000 * unit, 6, block.timestamp);
        (lastOut, lastNotional, lastLoss) = (l, n, loss);
    }

    // ---- uncharged calls in any mode, recording the figures (tests read them after the transaction)
    uint256 public lastAX;
    uint256 public lastAU;

    function swapAs(IKeelPools pools, address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode)
        external
        returns (SwapResult memory r)
    {
        r = pools.swap(account, p, buyX, amountIn, minOut, mode);
        (lastOut, lastNotional, lastLoss) = (r.amountOut, r.notionalUsd, r.anchorLossUsd);
    }

    function addAs(IKeelPools pools, address account, PoolId p, uint256 maxX, uint256 maxU, SwapMode mode)
        external
        returns (uint256 lp)
    {
        (uint256 l, uint256 ax, uint256 au, uint256 n, uint256 loss) =
            IPoolsEx(address(pools)).addLiquidityEx(account, p, maxX, maxU, 0, mode);
        (lastOut, lastAX, lastAU, lastNotional, lastLoss) = (l, ax, au, n, loss);
        return l;
    }

    function removeAs(IKeelPools pools, address account, PoolId p, uint256 lp, SwapMode mode) external {
        (uint256 ax, uint256 au, uint256 n) = pools.removeLiquidity(account, p, lp, 0, 0, mode);
        (lastOut, lastAX, lastAU, lastNotional, lastLoss) = (lp, ax, au, n, 0);
    }

    function used(address account) external view returns (uint256 swapD, uint256 swapM, uint256 lossD, uint256 lossM) {
        (swapD, swapM) = _swapB[account].used(block.timestamp);
        (lossD, lossM) = _lossB[account].used(block.timestamp);
    }

    function _charge(address account, uint256 notional, uint256 loss) internal {
        _swapB[account].charge(notional, swapDay, swapDay * 5, 3, block.timestamp);
        _lossB[account].charge(loss, lossDay, lossDay * 5, 4, block.timestamp);
    }

    function _max3(uint256 a, uint256 b, uint256 c) internal pure returns (uint256 m) {
        m = a > b ? a : b;
        if (c > m) m = c;
    }

    receive() external payable {}
}
