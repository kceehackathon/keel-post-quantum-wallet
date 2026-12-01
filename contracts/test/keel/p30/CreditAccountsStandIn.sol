// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {
    AssetId,
    PoolId,
    Authority,
    CollateralRef,
    SwapMode,
    SwapResult,
    PoolState,
    PoolParams,
    KeelConstants as K
} from "../../../app/interfaces/KeelTypes.sol";
import {IKeelPools} from "../../../app/interfaces/IKeelPools.sol";
import {IKeelCredit} from "../../../app/interfaces/IKeelCredit.sol";
import {IKeelPolicy} from "../../../app/interfaces/IKeelPolicy.sol";
import {IKeelLedger} from "../../../app/interfaces/IKeelLedger.sol";
import {IKeelParams} from "../../../app/interfaces/IKeelParams.sol";
import {PhoneKeyRequired, Unauthorized} from "../../../app/interfaces/KeelErrors.sol";
import {FixedPointMath as FPM} from "../../../app/lib/FixedPointMath.sol";

interface ICreditExtra {
    function pokeCeiling(AssetId asset) external returns (uint256 ceiling);
}

/// @title CreditAccountsStandIn
/// @notice Stand-in for KeelAccounts in P30 tests, wired into the REAL KeelLedger, KeelPools, KeelPolicy, KeelParams
///         and KeelCredit. It does what KeelAccounts A2/A3 must do around KeelCredit:
///           - borrow and setCollateral only with the Approver key (`strong`), else PhoneKeyRequired (F7);
///           - repay through KeelCredit.repayFor (msg.sender check is the test's business);
///           - the health rule after a value-reducing action on an account with debt (D20): after a strong-key swap
///             whose input asset is an enabled collateral, after a removal of enabled LP collateral, after a
///             liquidity add whose X or fUSD is an enabled collateral: KeelCredit.requireHealthAfter(account,
///             10,000);
///           - mode-A liquidation passes msg.sender's account as the liquidator (KeelCredit checks liquidator mode).
///         Test extras: a whale that splits a large trade into strong-key swaps of <= 9.99% of the input reserve
///         (several in one transaction), a keeper/whale step for crash scenarios, and `pokeFirst`, which calls
///         KeelCredit.pokeCeiling before each pool touch exactly where the reference model updates its ratchet
///         (first poke of a pool in a block; borrow and liquidate poke every pool). TEST ONLY.
contract CreditAccountsStandIn {
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;

    IKeelPools public pools;
    IKeelCredit public credit;
    IKeelPolicy public policy;
    IKeelLedger public ledger;
    IKeelParams public params;
    bool public pokeFirst;
    mapping(address => bool) public closed;

    // last keeper step
    bool public lastLiqOk;
    bytes4 public lastLiqError;
    uint256 public lastRepaid;
    bool public lastSocialised;
    uint256 public lastSocialisedAmount;
    uint256 public swapsDone;

    event StepResult(bool liqOk, bytes4 err, uint256 repaid, bool socialised, uint256 socialisedAmount);

    function setup(address pools_, address credit_, address policy_, address ledger_, address params_) external {
        pools = IKeelPools(pools_);
        credit = IKeelCredit(credit_);
        policy = IKeelPolicy(policy_);
        ledger = IKeelLedger(ledger_);
        params = IKeelParams(params_);
    }

    function setPokeFirst(bool on) external {
        pokeFirst = on;
    }

    function setClosed(address a, bool c) external {
        closed[a] = c;
    }

    // ---- module views KeelLedger and KeelCredit read
    function isOpen(address a) external view returns (bool) {
        return !closed[a];
    }

    /// @notice Forward `data` to `target` as KeelAccounts (reverts bubble up).
    function exec(address target, bytes calldata data) external returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    // ---- ratchet updates where the model makes them
    function _pokeCeil(uint8 p) internal {
        if (!pokeFirst) return;
        PoolState memory s = pools.pool(PoolId.wrap(p));
        if (s.lpTotal != 0) ICreditExtra(address(credit)).pokeCeiling(s.x);
    }

    /// @dev The model's borrow and liquidate poke every pool (oracle writes and the ratchet). KeelCredit does not
    ///      poke (the oracle view is "as if poked", so the figures in the block are the same); with pokeFirst the
    ///      stand-in pokes so that the ring observations, and so the later TWAP, stay identical to the model's.
    function _pokeAll() internal {
        if (!pokeFirst) return;
        uint8 n = pools.poolCount();
        for (uint8 p; p < n; ++p) {
            if (pools.pool(PoolId.wrap(p)).lpTotal != 0) {
                _pokeCeil(p);
                pools.poke(PoolId.wrap(p));
            }
        }
    }

    // ---- pools (strong key)
    function swap(address account, uint8 p, bool buyX, uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        _pokeCeil(p);
        SwapResult memory r = pools.swap(account, PoolId.wrap(p), buyX, amountIn, minOut, SwapMode.STRONG);
        PoolState memory s = pools.pool(PoolId.wrap(p));
        uint8 inA = buyX ? K.FUSD : AssetId.unwrap(s.x);
        _healthIfColl(account, uint16(1) << inA);
        return r.amountOut;
    }

    function addLiquidity(address account, uint8 p, uint256 maxX, uint256 maxU) external returns (uint256 lp) {
        PoolState memory s = pools.pool(PoolId.wrap(p));
        bool first = s.lpTotal == 0;
        if (!first) _pokeCeil(p);
        (lp,,,) = pools.addLiquidity(account, PoolId.wrap(p), maxX, maxU, 0, SwapMode.STRONG);
        // the model starts the ratchet at the first mint
        if (first && pokeFirst) ICreditExtra(address(credit)).pokeCeiling(s.x);
        _healthIfColl(account, (uint16(1) << AssetId.unwrap(s.x)) | 1);
    }

    function removeLiquidity(address account, uint8 p, uint256 lp) external returns (uint256 ax, uint256 au) {
        _pokeCeil(p);
        (ax, au,) = pools.removeLiquidity(account, PoolId.wrap(p), lp, 0, 0, SwapMode.STRONG);
        _healthIfColl(account, uint16(1) << (8 + p));
    }

    function _healthIfColl(address account, uint16 bits) internal {
        if (ledger.debtMask(account) != 0 && ledger.collateralMask(account) & bits != 0) {
            credit.requireHealthAfter(account, 10_000);
        }
    }

    /// @notice A whale trade through Keel's strong-key swaps: chunks of at most 9.99% of the input reserve.
    function whaleSwap(address account, uint8 p, bool buyX, uint256 amountIn) public returns (uint256 out) {
        _pokeCeil(p);
        uint256 left = amountIn;
        while (left != 0) {
            PoolState memory s = pools.pool(PoolId.wrap(p));
            uint256 cap = (buyX ? s.curveU : s.curveX) * 999 / BPS;
            uint256 chunk = left < cap ? left : cap;
            if (chunk == 0) break;
            out += pools.swap(account, PoolId.wrap(p), buyX, chunk, 0, SwapMode.STRONG).amountOut;
            left -= chunk;
            swapsDone += 1;
        }
    }

    /// @notice Move the spot of pool p to within 1 bp of targetWad (exact-input amounts as the model's amountToPrice,
    ///         repeated because the protocol fee leaves the curve).
    function pushTo(address whale, uint8 p, uint256 targetWad) public {
        for (uint256 i; i < 12; ++i) {
            PoolState memory s = pools.pool(PoolId.wrap(p));
            uint256 spot = s.curveU * WAD / s.curveX;
            uint256 d = spot > targetWad ? spot - targetWad : targetWad - spot;
            if (d * BPS <= targetWad) return;
            uint256 k = s.curveX * s.curveU;
            uint256 f = BPS - params.poolParams(PoolId.wrap(p)).feeBps;
            if (targetWad > spot) {
                uint256 u1 = FPM.sqrt(FPM.mulDiv(k, targetWad, WAD));
                if (u1 <= s.curveU) return;
                whaleSwap(whale, p, true, FPM.mulDivUp(u1 - s.curveU, BPS, f));
            } else {
                uint256 x1 = FPM.sqrt(FPM.mulDiv(k, WAD, targetWad));
                if (x1 <= s.curveX) return;
                whaleSwap(whale, p, false, FPM.mulDivUp(x1 - s.curveX, BPS, f));
            }
        }
    }

    // ---- credit (Approver key only for borrow and collateral, F7)
    function borrow(address account, uint8 asset, uint256 amount, bool strong) external {
        if (!strong) revert PhoneKeyRequired();
        _pokeAll();
        credit.borrow(account, AssetId.wrap(asset), amount, Authority.EQ);
    }

    /// @notice Raw call with any authority (to test KeelCredit's own refusal of E).
    function borrowAs(address account, uint8 asset, uint256 amount, Authority by) external {
        credit.borrow(account, AssetId.wrap(asset), amount, by);
    }

    function setCollateral(address account, uint8 id, bool isPool, bool on, bool strong) external {
        if (!strong) revert PhoneKeyRequired();
        credit.setCollateral(account, CollateralRef(id, isPool), on, Authority.EQ);
    }

    function setCollateralAs(address account, uint8 id, bool isPool, bool on, Authority by) external {
        credit.setCollateral(account, CollateralRef(id, isPool), on, by);
    }

    function repay(address account, uint8 asset, uint256 amount) external returns (uint256) {
        return credit.repayFor(account, AssetId.wrap(asset), amount);
    }

    function healthAfter(address account, uint256 minBps) external {
        credit.requireHealthAfter(account, minBps);
    }

    function setAutoRepay(address account, bool on) external {
        policy.setAutoRepay(account, on);
    }

    function liquidate(address liquidator, address account, uint8 debt, uint8 collId, bool isPool, uint256 maxRepay)
        external
        returns (uint256 repaid)
    {
        _pokeAll();
        repaid = credit.liquidate(liquidator, account, AssetId.wrap(debt), CollateralRef(collId, isPool), maxRepay);
    }

    // ---- scenario steps (one transaction each)

    /// @notice Hold step: poke every pool, then push pool p to target (if non-zero).
    function holdStep(address whale, uint8 p, uint256 targetWad) external {
        _pokeAllPools();
        if (targetWad != 0) pushTo(whale, p, targetWad);
    }

    struct Keep {
        address whale;
        uint8 p;
        uint256 target; // 0 = no push
        address victim;
        uint8 debt;
        uint8 collId;
        bool collIsPool;
        address keeper;
        bool socialise;
    }

    /// @notice Keeper step of the model's keeperLoop: (push), noteUnhealthy, a mode-B liquidation if the victim has
    ///         debt and collateral, socialise if the victim has debt and no collateral.
    function keeperStep(Keep calldata k) external {
        _pokeAllPools();
        if (k.target != 0) pushTo(k.whale, k.p, k.target);
        credit.noteUnhealthy(k.victim);
        lastLiqOk = false;
        lastLiqError = bytes4(0);
        lastRepaid = 0;
        lastSocialised = false;
        lastSocialisedAmount = 0;
        (uint256 dsh,) = ledger.debtOf(AssetId.wrap(k.debt), k.victim);
        uint256 coll = k.collIsPool
            ? pools.lpOf(PoolId.wrap(k.collId), k.victim)
            : _sharesOf(k.collId, k.victim);
        if (dsh != 0 && coll != 0) {
            _pokeAll();
            try credit.liquidate(k.keeper, k.victim, AssetId.wrap(k.debt), CollateralRef(k.collId, k.collIsPool), type(uint256).max)
            returns (uint256 r) {
                lastLiqOk = true;
                lastRepaid = r;
            } catch (bytes memory e) {
                lastLiqError = e.length >= 4 ? bytes4(e) : bytes4(0);
            }
        }
        (dsh,) = ledger.debtOf(AssetId.wrap(k.debt), k.victim);
        coll = k.collIsPool ? pools.lpOf(PoolId.wrap(k.collId), k.victim) : _sharesOf(k.collId, k.victim);
        if (k.socialise && dsh != 0 && coll == 0) {
            try credit.socialise(k.victim, AssetId.wrap(k.debt)) returns (uint256 s) {
                lastSocialised = true;
                lastSocialisedAmount = s;
            } catch {}
        }
        emit StepResult(lastLiqOk, lastLiqError, lastRepaid, lastSocialised, lastSocialisedAmount);
    }

    function _sharesOf(uint8 a, address h) internal view returns (uint256 sh) {
        (sh,) = ledger.supplyOf(AssetId.wrap(a), h);
    }

    function _pokeAllPools() internal {
        uint8 n = pools.poolCount();
        for (uint8 p; p < n; ++p) {
            if (pools.pool(PoolId.wrap(p)).lpTotal != 0) {
                _pokeCeil(p);
                pools.poke(PoolId.wrap(p));
            }
        }
    }

    /// @notice Poke every pool (keeper) and update the ratchets if pokeFirst.
    function pokeAll() external {
        _pokeAllPools();
    }
}

/// @title CreditHookToken
/// @notice ERC-20 whose transfers out of the ledger call back a configured target (a reentrancy probe), recording
///         whether the callback succeeded and its revert selector. TEST ONLY.
contract CreditHookToken {
    string public name = "Hook fUSD";
    string public symbol = "hUSD";
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    address public hookTarget;
    bytes public hookData;
    address public hookFrom;
    bool public hookCalled;
    bool public hookOk;
    bytes4 public hookErr;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(uint8 d) {
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function setHook(address from, address target, bytes calldata data) external {
        hookFrom = from;
        hookTarget = target;
        hookData = data;
        hookCalled = false;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        if (hookTarget != address(0) && msg.sender == hookFrom && !hookCalled) {
            hookCalled = true;
            (bool ok, bytes memory ret) = hookTarget.call(hookData);
            hookOk = ok;
            hookErr = ret.length >= 4 ? bytes4(ret) : bytes4(0);
        }
        return true;
    }

    function approve(address s, uint256 amount) external returns (bool) {
        allowance[msg.sender][s] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}
