// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, MarketState, MarketParams, PoolParams, Limits, DestType, Authority, HeldKind, HeldItem, KeelConstants as K} from "../../../app/interfaces/KeelTypes.sol";
import {IKeelLedger} from "../../../app/interfaces/IKeelLedger.sol";
import {IKeelParams} from "../../../app/interfaces/IKeelParams.sol";
import {IKeelPolicy} from "../../../app/interfaces/IKeelPolicy.sol";
import {InsufficientBalance} from "../../../app/interfaces/KeelErrors.sol";

/// @notice Configurable stand-in for KeelLedger (P12 tests only): supply shares per (asset, holder) and one value per
///         share (WAD) per asset. No module authority is enforced. Everything KeelPolicy and the driver do not use
///         reverts "unused".
contract P12LedgerMock is IKeelLedger {
    mapping(uint8 => mapping(address => uint256)) public sharesOf;
    mapping(uint8 => uint256) public rateWad;

    /// @notice Every moveShares call, for assertions.
    event Moved(uint8 asset, address from, address to, uint256 shares);

    function _rate(uint8 a) internal view returns (uint256 r) {
        r = rateWad[a];
        if (r == 0) r = 1e18;
    }

    function setRate(uint8 a, uint256 r) external { rateWad[a] = r; }
    function mint(uint8 a, address holder, uint256 shares) external { sharesOf[a][holder] += shares; }

    function moveShares(AssetId asset, address from, address to, uint256 shares) public {
        uint8 a = AssetId.unwrap(asset);
        if (sharesOf[a][from] < shares) revert InsufficientBalance();
        sharesOf[a][from] -= shares;
        sharesOf[a][to] += shares;
        emit Moved(a, from, to, shares);
    }

    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        shares = sharesOf[a][holder];
        amount = (shares * _rate(a)) / 1e18;
    }

    function toShares(AssetId asset, uint256 amount, bool roundUp) external view returns (uint256 q) {
        uint256 r = _rate(AssetId.unwrap(asset));
        q = (amount * 1e18) / r;
        if (roundUp && q * r < amount * 1e18) q++;
    }

    function toAmount(AssetId asset, uint256 shares) external view returns (uint256) {
        return (shares * _rate(AssetId.unwrap(asset))) / 1e18;
    }

    function wire(address, address, address, address, address, address, address) external pure { revert("unused"); }
    function listMarket(address, string calldata) external pure returns (AssetId) { revert("unused"); }
    function seal() external pure { revert("unused"); }
    function isSealed() external pure returns (bool) { return false; }
    function flush(address, AssetId) external pure returns (uint256) { revert("unused"); }
    function sweepToReserve(AssetId) external pure { revert("unused"); }
    function transferValue(AssetId, address, address, uint256) external pure returns (uint256) { revert("unused"); }
    function toReserve(AssetId, address, uint256) external pure { revert("unused"); }
    function withdrawTo(AssetId, address, address, uint256) external pure { revert("unused"); }
    function withdrawSharesTo(AssetId, address, address, uint256) external pure returns (uint256) { revert("unused"); }
    function borrow(AssetId, address, uint256) external pure { revert("unused"); }
    function repay(AssetId, address, address, uint256) external pure returns (uint256) { revert("unused"); }
    function setCollateralBit(address, uint8, bool) external pure { revert("unused"); }
    function socialise(AssetId, address) external pure returns (uint256) { revert("unused"); }
    function movePosition(address, address) external pure { revert("unused"); }
    function marketCount() external pure returns (uint8) { revert("unused"); }
    function assetInfo(AssetId) external pure returns (address, string memory, uint8) { revert("unused"); }
    function market(AssetId) external pure returns (MarketState memory) { revert("unused"); }
    function debtOf(AssetId, address) external pure returns (uint256, uint256) { revert("unused"); }
    function collateralMask(address) external pure returns (uint16) { revert("unused"); }
    function debtMask(address) external pure returns (uint8) { revert("unused"); }
    function hasPosition(address) external pure returns (bool) { revert("unused"); }
    function rates(AssetId) external pure returns (uint256, uint256, uint256) { revert("unused"); }
    function poolOwnedSupply(AssetId) external pure returns (uint256) { revert("unused"); }
    function marketParams(AssetId) external pure returns (MarketParams memory) { revert("unused"); }
    function inTokenCall() external pure returns (bool) { return false; }
}

/// @notice Configurable stand-in for KeelParams (P12 tests only): default limits and the fUSD unit.
contract P12ParamsMock is IKeelParams {
    Limits internal _def;
    uint256 internal immutable _unit;

    constructor(uint8 decimals) {
        uint256 u = 10 ** uint256(decimals);
        _unit = u;
        _def = Limits(uint128(100 * u), uint128(500 * u), uint128(500 * u), uint128(250 * u), uint128(25_000 * u));
    }

    function setDefaults(Limits calldata l) external { _def = l; }
    function defaultLimits() external view returns (Limits memory) { return _def; }
    function fusdUnit() external view returns (uint256) { return _unit; }

    function marketParams(AssetId) external pure returns (MarketParams memory) { revert("unused"); }
    function poolParams(PoolId) external pure returns (PoolParams memory) { revert("unused"); }
}

/// @notice Stand-in for KeelAccounts (P12 tests only): wired as KeelPolicy's `accounts`, it forwards any call and runs
///         the A6.6 send / execute / cancel flows atomically against P12LedgerMock, so tests (and the randomized thief)
///         exercise the policy exactly as KeelAccounts will call it. It performs NO authority checks itself: the test
///         decides which authority each call represents.
contract P12AccountsDriver {
    IKeelPolicy public immutable policy;
    P12LedgerMock public immutable ledger;

    /// @notice Outcome of a driver send (heldId 0 = delivered now).
    event SendDone(address indexed account, address indexed to, uint256 heldId, uint256 valueUsd);
    /// @notice Gas used inside one forwarded policy call.
    event PolicyGas(uint256 gasUsed);

    constructor(IKeelPolicy policy_, P12LedgerMock ledger_) {
        policy = policy_;
        ledger = ledger_;
    }

    /// @notice Forward raw calldata to the policy as KeelAccounts; bubbles any revert.
    function fwd(bytes calldata data) public returns (bytes memory ret) {
        bool ok;
        (ok, ret) = address(policy).call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    /// @notice As fwd, emitting the gas used by the policy call alone.
    function measure(bytes calldata data) external {
        uint256 g = gasleft();
        fwd(data);
        emit PolicyGas(g - gasleft());
    }

    /// @notice A6.6 send: recordOutflow; if held, escrow the shares, queue SEND and record the escrow; else deliver.
    ///         KeelAccounts passes allowHold = (by == EQ); tests may pass anything to probe the policy.
    function send(
        address account,
        address to,
        uint8 asset,
        uint256 amount,
        uint256 valueUsd,
        DestType dest,
        Authority by,
        bool allowHold
    ) public returns (uint256 heldId) {
        bool hold = policy.recordOutflow(account, to, valueUsd, dest, by, allowHold);
        uint256 shares = ledger.toShares(AssetId.wrap(asset), amount, true);
        if (hold) {
            ledger.moveShares(AssetId.wrap(asset), account, policy.escrowHolder(), shares);
            heldId = policy.queue(account, HeldKind.SEND, abi.encode(to, asset, amount, dest), K.HOLD_OUTFLOW);
            policy.setEscrow(heldId, AssetId.wrap(asset), shares);
        } else {
            ledger.moveShares(AssetId.wrap(asset), account, to, shares);
        }
        emit SendDone(account, to, heldId, valueUsd);
    }

    /// @notice A6.6 execute for SEND: consume, then deliver the escrowed shares to `to`.
    function execute(uint256 heldId, bytes calldata content) external returns (HeldItem memory item) {
        item = policy.consume(heldId, content);
        if (item.kind == HeldKind.SEND || item.kind == HeldKind.WITHDRAW) {
            (address to,,,) = abi.decode(content, (address, uint8, uint256, DestType));
            (AssetId a, uint256 s) = policy.escrowOf(heldId);
            ledger.moveShares(a, address(policy), to, s);
        }
    }

    /// @notice Wallet-key cancel: quota first, then cancel (as KeelAccounts.cancel with an empty signature).
    function cancelE(address account, uint256 heldId) external {
        policy.useECancel(account);
        policy.cancel(heldId, Authority.E);
    }
}
