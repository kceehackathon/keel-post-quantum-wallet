// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, MarketParams} from "../../../app/interfaces/KeelTypes.sol";

/// @notice Stand-in for any ledger module (KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk) in P10 tests.
///         exec() forwards arbitrary calldata from this address (reverts bubble up), so a test can call the ledger
///         "as" a wired module; it also answers the few views the ledger reads from modules: isOpen (accounts),
///         flagsOf (policy), poolCount / poolHolder / onLoss (pools). TEST ONLY.
contract LedgerModuleMock {
    mapping(address => bool) public isOpen;
    mapping(address => bool) public autoRepay;
    address[] public holders;
    uint256 public onLossCalls;
    uint8 public lastLossAsset;
    address public ledger;
    bool public probedBusy;
    uint256 public probes;

    /// @notice Answers KeelLedger.seal's wiring check (a wired module has a non-zero accounts()).
    function accounts() external view returns (address) {
        return address(this);
    }

    function setLedger(address l) external {
        ledger = l;
    }

    function setOpen(address a, bool on) external {
        isOpen[a] = on;
    }

    function setAutoRepay(address a, bool on) external {
        autoRepay[a] = on;
    }

    function addPoolHolder(address h) external {
        holders.push(h);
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

    /// @notice Read ledger.inTokenCall() (from a token hook) and record it.
    function probe() external {
        (bool ok, bytes memory ret) = ledger.staticcall(abi.encodeWithSignature("inTokenCall()"));
        require(ok, "probe");
        probedBusy = abi.decode(ret, (bool));
        probes++;
    }

    // ---- IKeelPolicy.flagsOf
    function flagsOf(address account) external view returns (bool autoRepay_, address agent) {
        return (autoRepay[account], address(0));
    }

    // ---- IKeelPools subset
    function poolCount() external view returns (uint8) {
        return uint8(holders.length);
    }

    function poolHolder(PoolId p) external view returns (address) {
        return holders[PoolId.unwrap(p)];
    }

    function onLoss(AssetId asset) external {
        onLossCalls++;
        lastLossAsset = AssetId.unwrap(asset);
    }

    /// @notice KeelParams.listAsset calls KeelPools.listPool; hand out ids from 3 (after the launch pools).
    uint8 public nextPool = 3;

    function listPool(AssetId) external returns (PoolId) {
        return PoolId.wrap(nextPool++);
    }

    receive() external payable {}
}

/// @notice Configurable IKeelParams.marketParams / fusdUnit for P10 tests. TEST ONLY.
contract LedgerParamsMock {
    mapping(uint8 => MarketParams) internal _p;
    uint256 public fusdUnit = 1e6;

    function set(uint8 a, uint16 r1, uint16 uStar, uint32 r2, uint16 rho) external {
        MarketParams storage p = _p[a];
        p.r1Bps = r1;
        p.uStarBps = uStar;
        p.r2Bps = r2;
        p.reserveFactorBps = rho;
        p.cfBps = 5_000;
        p.ltBps = 6_000;
        p.borrowCapUBps = 7_500;
        p.bufferBps = 3_000;
        p.collateralEnabled = true;
        p.borrowEnabled = true;
    }

    function marketParams(AssetId a) external view returns (MarketParams memory) {
        return _p[AssetId.unwrap(a)];
    }
}
