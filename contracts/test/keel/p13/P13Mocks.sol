// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, OracleView} from "../../../app/interfaces/KeelTypes.sol";
import {NoLiquidity} from "../../../app/interfaces/KeelErrors.sol";
import {KeelAccounts} from "../../../app/KeelAccounts.sol";
import {PoolsOracleExt} from "../../../app/KeelAccountsExt.sol";

/// @notice Stand-in for KeelPools (P20, not landed) with only what KeelAccounts A1 reads: poolOf and oracle (to value
///         non-fUSD outflows) and moveLP (sheet moves). TEST ONLY; prices are set by the test.
contract P13PoolsMock {
    mapping(uint8 => bool) public listed;
    mapping(uint8 => OracleView) internal _o;
    /// @notice Every moveLP call, for assertions.
    event LPMoved(address from, address to);

    function setOracle(uint8 asset, uint256 spot, uint256 pO, uint256 high24) external {
        listed[asset] = true;
        OracleView storage o = _o[asset];
        o.spotWad = spot;
        o.pOWad = pO;
        o.twapWad = pO;
        o.low24Wad = pO;
        o.high24Wad = high24;
    }

    function poolOf(AssetId x) external view returns (PoolId) {
        uint8 a = AssetId.unwrap(x);
        if (!listed[a]) revert NoLiquidity();
        return PoolId.wrap(a - 1);
    }

    function oracle(PoolId p) external view returns (OracleView memory) {
        return _o[PoolId.unwrap(p) + 1];
    }

    /// @notice KeelPools.oracleExt shape: pHi = max(spot, pO, high24) here (no 7-day or peak history in the mock).
    function oracleExt(PoolId p) external view returns (PoolsOracleExt memory e) {
        OracleView storage o = _o[PoolId.unwrap(p) + 1];
        uint256 hi = o.spotWad > o.pOWad ? o.spotWad : o.pOWad;
        if (o.high24Wad > hi) hi = o.high24Wad;
        e.pHiWad = hi;
        e.peakWad = hi;
        e.high7dWad = hi;
    }

    function moveLP(address from, address to) external {
        emit LPMoved(from, to);
    }

    function poolCount() external pure returns (uint8) {
        return 0;
    }

    function onLoss(AssetId) external {}
}

/// @notice KeelAccounts whose constructor sees another chain id (accounts.refuses_chain_9801). TEST ONLY.
contract P13ChainHarness is KeelAccounts {
    constructor(
        address _ledger,
        address _policy,
        address _render,
        address _pools,
        address _credit,
        address _claimDesk,
        address _guardians,
        address _params,
        bytes memory katPk,
        bytes memory katSig,
        bytes memory katMsg
    ) KeelAccounts(_ledger, _policy, _render, _pools, _credit, _claimDesk, _guardians, _params, katPk, katSig, katMsg) {}

    /// @dev 9801 on the local chain (31337); written in terms of block.chainid so the compiler cannot prove the
    ///      constructor always reverts (it would then refuse the unassigned immutables).
    function _chainId() internal view override returns (uint256) {
        return block.chainid - 31337 + 9801;
    }
}

/// @notice A token whose transfer calls back into KeelAccounts (reentrancy probe). TEST ONLY.
contract P13ReenterToken {
    string public constant name = "Reenter";
    string public constant symbol = "RE";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    address public target;
    bytes public data;
    bool public lastOk;
    bytes public lastRet;

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function setHook(address t, bytes calldata d) external {
        target = t;
        data = d;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        if (target != address(0)) {
            (lastOk, lastRet) = target.call(data);
        }
        return true;
    }
}
