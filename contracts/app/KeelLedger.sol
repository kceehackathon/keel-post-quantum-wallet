// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelAccounts} from "./interfaces/IKeelAccounts.sol";
import {IDepositBox, IDepositBoxFactory} from "./interfaces/IDepositBox.sol";
import {AssetId, PoolId, MarketState, MarketParams, KeelConstants as K} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    NotOpen,
    UnknownAsset,
    InsufficientBalance,
    InsufficientCash,
    BadAmount,
    BadDestination,
    Reentrancy,
    AlreadyWired,
    NothingToFlush,
    OutOfBounds,
    Unhealthy,
    BadSymbol,
    Sealed,
    NotWired
} from "./interfaces/KeelErrors.sol";
import {FixedPointMath as FPM} from "./lib/FixedPointMath.sol";

/// @dev The one getter seal() reads from KeelPolicy, KeelPools and KeelCredit: non-zero once their wire() ran.
interface IWiredModule {
    function accounts() external view returns (address);
}

/// @title KeelLedger
/// @notice Holds every Keel token and is the only place value is accounted (ARCHITECTURE section 5). Per market:
///         internal cash, supply shares S, debt shares D, supply index I, borrow index B, reserve, loss factor LF.
///         Value of s supply shares = s * I * LF / RAY^2; debt of d debt shares = d * B / RAY.
/// @dev Accounting conventions (see the report in test/app/ledger):
///      - `cash` counts every token the market owns, INCLUDING the tokens that back the reserve. The reserve is a
///        junior claim recorded next to the suppliers' claims, so I1 reads cash + floor(D*B) + 2 >= ceil(S*I*LF) +
///        reserve and I2 reads balanceOf(this) >= cash. sweepToReserve adds the unattributed balance
///        balanceOf - cash to BOTH cash and reserve. (Section 5.4 / I2 write "balanceOf - cash - reserve"; with
///        interest accruing into the reserve that formula cannot hold, see the P10 report.)
///      - Rounding (section 5.3): credits round shares down, debits round shares up, borrow rounds debt shares up,
///        repay rounds debt shares burned down (a full repay charges the rounded-up debt), index increments round
///        down, B rounds up.
///      - Share value comes from the indices, never from balanceOf or a ratio of totals, so a donation cannot move it
///        (first-depositor inflation is impossible by construction; the SEED_UNITS shares at DEAD keep S > 0).
///      - Every mutator refuses while a token call is in flight (transient flag, section 12), checks its caller,
///        accrues the market, applies its effects, and makes at most one token call, last.
///      - When D == 0 no interest can accrue, so the accrual timestamp is not written (saves a store on every L1
///        operation); borrow() stamps it before debt first appears.
contract KeelLedger is IKeelLedger {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint256 internal constant RAY = K.RAY;
    uint256 internal constant RAY2 = K.RAY * K.RAY;
    uint8 internal constant LAUNCH_ASSETS = 4; // ids 0..3 (KeelParams' launch markets), deployer only, before seal
    uint256 internal constant MAX_SYMBOL_BYTES = 16;

    struct Mkt {
        uint128 cash;
        uint128 reserve;
        uint128 supplyShares;
        uint128 debtShares;
        uint256 supplyIndex;
        uint256 borrowIndex;
        uint128 lossFactor;
        uint64 lastAccrual; // 0 = not listed
        uint8 decimals;
        address token;
    }

    /// @notice The address that deployed the ledger; it alone may wire, and list the launch markets before deposits.
    address public immutable deployer;

    /// @notice KeelAccounts (module).
    address public accounts;
    /// @notice KeelPolicy (module).
    address public policy;
    /// @notice KeelPools (module).
    address public pools;
    /// @notice KeelCredit (module; address(0) before M3).
    address public credit;
    /// @notice ClaimDesk (module).
    address public claimDesk;
    /// @notice DepositBoxFactory.
    address public boxFactory;
    /// @notice KeelParams.
    address public params;
    /// @notice True once wire() ran.
    bool public wired;
    /// @notice True once the first deposit was credited; the deployer can no longer list markets.
    bool public live;
    /// @inheritdoc IKeelLedger
    bool public isSealed;

    uint8 internal _count;
    mapping(uint8 => Mkt) internal _m;
    mapping(uint8 => string) internal _symbol;
    mapping(address => bool) internal _tokenListed;
    mapping(bytes32 => bool) internal _symbolListed; // keccak256(symbol) => listed: symbols are unique (C5)
    mapping(uint8 => mapping(address => uint256)) internal _supply;
    mapping(uint8 => mapping(address => uint256)) internal _debt;
    mapping(address => uint16) internal _collateral;
    mapping(address => uint8) internal _debtBits;

    bool transient _inTokenCall;

    constructor() {
        deployer = msg.sender;
    }

    // ------------------------------------------------------------------ guards

    modifier guarded() {
        if (_inTokenCall) revert Reentrancy();
        _;
    }

    function _isModule(address a) internal view returns (bool) {
        return a != address(0)
            && (a == accounts || a == policy || a == pools || a == credit || a == claimDesk);
    }

    function _only(address a) internal view {
        if (msg.sender != a || a == address(0)) revert Unauthorized();
    }

    function _only2(address a, address b) internal view {
        if (msg.sender == address(0) || (msg.sender != a && msg.sender != b)) revert Unauthorized();
    }

    // ------------------------------------------------------------------ deployment

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    function wire(address accounts_, address policy_, address pools_, address credit_, address claimDesk_, address boxFactory_, address params_)
        external
        guarded
    {
        if (wired || msg.sender != deployer) revert AlreadyWired();
        wired = true;
        accounts = accounts_;
        policy = policy_;
        pools = pools_;
        credit = credit_;
        claimDesk = claimDesk_;
        boxFactory = boxFactory_;
        params = params_;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer, before seal (Sealed afterwards)
    function seal() external guarded {
        if (isSealed) revert Sealed();
        if (msg.sender != deployer) revert Unauthorized();
        if (!wired || !_moduleWired(policy) || !_moduleWired(pools) || !_moduleWired(credit)) revert NotWired();
        isSealed = true;
        emit DeploymentSealed(_count);
    }

    /// @dev A module that is wired once with a non-zero accounts address (KeelPolicy, KeelPools, KeelCredit): after
    ///      that its wire() refuses everyone. A zero module address (not deployed in this milestone) is accepted.
    function _moduleWired(address m) private view returns (bool) {
        return m == address(0) || IWiredModule(m).accounts() != address(0);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer during deployment (ids 0..3, before the first deposit and before seal)
    function listMarket(address token, string calldata symbol) external guarded returns (AssetId asset) {
        if (isSealed) revert Sealed();
        uint8 n = _count;
        if (msg.sender != deployer || n >= LAUNCH_ASSETS || live) revert Unauthorized();
        if (_tokenListed[token]) revert OutOfBounds();
        if (token == address(0) || token.code.length == 0) revert BadDestination();
        _checkSymbol(symbol);
        // a symbol already listed is refused: one symbol names one asset (FORMAL_SAFETY C5; the signed texts also
        // print the token address, so they stay injective even without this rule)
        bytes32 sh = keccak256(bytes(symbol));
        if (_symbolListed[sh]) revert BadSymbol();
        _symbolListed[sh] = true;
        uint8 dec = _readDecimals(token);
        if (IERC20(token).balanceOf(address(this)) < K.SEED_UNITS) revert BadAmount();

        _tokenListed[token] = true;
        _count = n + 1;
        Mkt storage m = _m[n];
        m.token = token;
        m.decimals = dec;
        m.supplyIndex = RAY;
        m.borrowIndex = RAY;
        m.lossFactor = uint128(RAY);
        m.lastAccrual = uint64(block.timestamp);
        // seed: SEED_UNITS base units at I = LF = RAY give SEED_UNITS shares, owned by DEAD forever
        m.cash = uint128(K.SEED_UNITS);
        m.supplyShares = uint128(K.SEED_UNITS);
        _supply[n][K.DEAD] = K.SEED_UNITS;
        _symbol[n] = symbol;
        asset = AssetId.wrap(n);
        emit MarketListed(asset, token, symbol, dec);
    }

    // ------------------------------------------------------------------ deposits

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (credits only the box owner, measured delta)
    function flush(address owner, AssetId asset) external guarded returns (uint256 credited) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        address factory = boxFactory;
        if (factory == address(0)) revert NothingToFlush();
        if (!IKeelAccounts(accounts).isOpen(owner)) revert NotOpen();
        address box = IDepositBoxFactory(factory).deploy(owner);
        IERC20 token = IERC20(m.token);

        uint256 before = token.balanceOf(address(this));
        _inTokenCall = true;
        IDepositBox(box).sweep(address(token));
        _inTokenCall = false;
        uint256 afterBal = token.balanceOf(address(this));
        if (afterBal <= before) revert NothingToFlush();
        credited = afterBal - before;

        uint256 shares = FPM.mulDiv(credited, RAY2, _ilf(m)); // deposit -> shares: down
        m.cash = (uint256(m.cash) + credited).toUint128();
        m.supplyShares = (uint256(m.supplyShares) + shares).toUint128();
        _supply[a][owner] += shares;
        if (!live) live = true;

        uint256 repaid;
        if (_debtBits[owner] & (uint8(1) << a) != 0 && policy != address(0)) {
            (bool autoRepay,) = IKeelPolicy(policy).flagsOf(owner);
            if (autoRepay) repaid = _autoRepay(a, m, owner, credited);
        }
        emit Deposited(owner, asset, credited, repaid);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY
    function sweepToReserve(AssetId asset) external guarded {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 bal = IERC20(m.token).balanceOf(address(this));
        uint256 cash = m.cash;
        if (bal <= cash) return; // nothing unattributed (or a negative rebase, excluded by listing policy)
        uint256 surplus = bal - cash;
        // the surplus becomes market-owned cash whose claim is the reserve's: no holder gains anything
        m.cash = bal.toUint128();
        m.reserve = (uint256(m.reserve) + surplus).toUint128();
        emit ReserveSwept(asset, surplus);
    }

    // ------------------------------------------------------------------ module mutators

    /// @inheritdoc IKeelLedger
    /// @custom:authority modules only (KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk)
    function transferValue(AssetId asset, address from, address to, uint256 amount)
        external
        guarded
        returns (uint256 sharesBurned)
    {
        if (!_isModule(msg.sender)) revert Unauthorized();
        if (to == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        if (amount == 0) return 0;
        uint256 ilf = _ilf(m);
        sharesBurned = FPM.mulDivUp(amount, RAY2, ilf); // debit: up
        uint256 credit_ = FPM.mulDiv(amount, RAY2, ilf); // credit: down
        _burn(a, from, sharesBurned);
        _supply[a][to] += credit_;
        // the rounding dust (0 or 1 share) leaves S: it becomes unowned surplus of the market
        m.supplyShares = (uint256(m.supplyShares) - sharesBurned + credit_).toUint128();
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority modules only (KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk)
    function moveShares(AssetId asset, address from, address to, uint256 shares) external guarded {
        if (!_isModule(msg.sender)) revert Unauthorized();
        if (to == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        _accrue(a);
        if (shares == 0) return;
        _burn(a, from, shares);
        _supply[a][to] += shares;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelPools only
    function toReserve(AssetId asset, address holder, uint256 amount) external guarded {
        _only(pools);
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        if (amount == 0) return;
        uint256 shares = FPM.mulDivUp(amount, RAY2, _ilf(m)); // debit: up
        _burn(a, holder, shares);
        m.supplyShares = (uint256(m.supplyShares) - shares).toUint128();
        m.reserve = (uint256(m.reserve) + amount).toUint128();
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, ClaimDesk, KeelCredit (keeper fee as tokens) only
    function withdrawTo(AssetId asset, address from, address to, uint256 amount) external guarded {
        if (msg.sender == address(0) || (msg.sender != accounts && msg.sender != claimDesk && msg.sender != credit)) {
            revert Unauthorized();
        }
        if (amount == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 shares = FPM.mulDivUp(amount, RAY2, _ilf(m)); // debit: up
        _withdraw(a, m, from, to, shares, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, ClaimDesk only
    function withdrawSharesTo(AssetId asset, address from, address to, uint256 shares)
        external
        guarded
        returns (uint256 amount)
    {
        _only2(accounts, claimDesk);
        if (shares == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        amount = FPM.mulDiv(shares, _ilf(m), RAY2); // value paid out: down
        _withdraw(a, m, from, to, shares, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only
    function borrow(AssetId asset, address account, uint256 amount) external guarded {
        _only(credit);
        if (amount == 0) revert BadAmount();
        if (account == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        // debt can appear now: interest runs from this instant (see the contract notes)
        m.lastAccrual = uint64(block.timestamp);
        uint256 dsh = FPM.mulDivUp(amount, RAY, m.borrowIndex); // borrow -> debt shares: up
        uint256 ssh = FPM.mulDiv(amount, RAY2, _ilf(m)); // credit: down
        m.debtShares = (uint256(m.debtShares) + dsh).toUint128();
        m.supplyShares = (uint256(m.supplyShares) + ssh).toUint128();
        _debt[a][account] += dsh;
        _supply[a][account] += ssh;
        _debtBits[account] |= uint8(1) << a;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, KeelCredit only
    function repay(AssetId asset, address payer, address account, uint256 amount)
        external
        guarded
        returns (uint256 repaid)
    {
        _only2(accounts, credit);
        if (amount == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        repaid = _repay(a, m, payer, account, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only
    function setCollateralBit(address account, uint8 bit, bool on) external guarded {
        _only(credit);
        if (bit >= 16) revert OutOfBounds();
        uint16 mask = _collateral[account];
        _collateral[account] = on ? mask | (uint16(1) << bit) : mask & ~(uint16(1) << bit);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only (KeelCredit checks that no collateral is left)
    function socialise(AssetId asset, address account) external guarded returns (uint256 socialised) {
        _only(credit);
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 dsh = _debt[a][account];
        if (dsh == 0) return 0;
        uint256 loss = FPM.mulDivUp(dsh, m.borrowIndex, RAY); // the debt, rounded up
        // assets fall by floor(D*B) - floor((D - dsh)*B) <= loss
        _debt[a][account] = 0;
        _debtBits[account] &= ~(uint8(1) << a);
        m.debtShares = (uint256(m.debtShares) - dsh).toUint128();

        uint256 res = m.reserve;
        uint256 fromReserve = loss < res ? loss : res;
        m.reserve = (res - fromReserve).toUint128();
        socialised = loss - fromReserve;
        uint256 lf = m.lossFactor;
        if (socialised > 0) {
            // claims C = ceil(S*I*LF/RAY^2); LF' = floor(LF * (C - socialised) / (C + 1)) makes the new claims
            // strictly below C - socialised, so I1 keeps its margin exactly.
            uint256 c = FPM.mulDivUp(m.supplyShares, _ilf(m), RAY2);
            uint256 nlf = socialised >= c ? 0 : FPM.mulDiv(lf, c - socialised, c + 1);
            if (nlf == 0) nlf = 1; // every claim is (practically) worthless; keep divisions defined
            lf = nlf;
            m.lossFactor = uint128(nlf);
        }
        emit LossSocialised(asset, account, fromReserve, socialised, lf);
        if (socialised > 0 && pools != address(0)) IKeelPools(pools).onLoss(asset);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts only
    /// @dev Supply shares only, by construction: a source with any debt is refused (Unhealthy), and no collateral bit
    ///      or debt bit of either holder is written, so the destination's debt and collateral mask never change and
    ///      its supply never falls. The source keeps its own (now idle) collateral bits.
    function movePosition(address from, address to) external guarded {
        _only(accounts);
        if (to == address(0) || to == from) revert BadDestination();
        if (_debtBits[from] != 0) revert Unhealthy();
        uint8 n = _count;
        for (uint8 a; a < n; ++a) {
            uint256 s = _supply[a][from];
            if (s == 0) continue;
            _accrue(a);
            _supply[a][from] = 0;
            _supply[a][to] += s;
        }
        emit PositionMoved(from, to);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function marketCount() external view returns (uint8 n) {
        return _count;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        return (m.token, _symbol[a], m.decimals);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function market(AssetId asset) external view returns (MarketState memory s) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        (uint256 bIdx, uint256 sIdx, uint256 res) = _accrued(a, m);
        s = MarketState({
            cash: m.cash,
            supplyShares: m.supplyShares,
            debtShares: m.debtShares,
            supplyIndex: sIdx,
            borrowIndex: bIdx,
            reserve: res,
            lossFactor: m.lossFactor,
            lastAccrual: uint64(block.timestamp)
        });
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        shares = _supply[a][holder];
        amount = FPM.mulDiv(shares, _ilfNow(a), RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function toShares(AssetId asset, uint256 amount, bool roundUp) external view returns (uint256 shares) {
        uint256 ilf = _ilfNow(AssetId.unwrap(asset));
        return roundUp ? FPM.mulDivUp(amount, RAY2, ilf) : FPM.mulDiv(amount, RAY2, ilf);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function toAmount(AssetId asset, uint256 shares) external view returns (uint256 amount) {
        return FPM.mulDiv(shares, _ilfNow(AssetId.unwrap(asset)), RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function debtOf(AssetId asset, address account) external view returns (uint256 shares, uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        shares = _debt[a][account];
        if (shares == 0) return (0, 0);
        (uint256 bIdx,,) = _accrued(a, m);
        amount = FPM.mulDivUp(shares, bIdx, RAY);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function collateralMask(address account) external view returns (uint16 mask) {
        return _collateral[account];
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function debtMask(address account) external view returns (uint8 mask) {
        return _debtBits[account];
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function hasPosition(address holder) external view returns (bool any) {
        if (_debtBits[holder] != 0) return true;
        uint8 n = _count;
        for (uint8 a; a < n; ++a) {
            if (_supply[a][holder] != 0 || _debt[a][holder] != 0) return true;
        }
        return false;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function rates(AssetId asset)
        external
        view
        returns (uint256 supplyRateBps, uint256 borrowRateBps, uint256 utilisationBps)
    {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        (uint256 bIdx,,) = _accrued(a, m);
        MarketParams memory p = _params(a);
        uint256 debtVal = FPM.mulDiv(m.debtShares, bIdx, RAY);
        (uint256 rb, uint256 u) = _borrowRate(m.cash, debtVal, p);
        borrowRateBps = rb * K.BPS / RAY;
        utilisationBps = u * K.BPS / RAY;
        uint256 rs = FPM.mulDiv(rb, u, RAY) * (K.BPS - _rho(p)) / K.BPS;
        supplyRateBps = rs * K.BPS / RAY;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function poolOwnedSupply(AssetId asset) external view returns (uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        uint256 ilf = _ilfNow(a);
        address p = pools;
        if (p == address(0)) return 0;
        uint8 n = IKeelPools(p).poolCount();
        uint256 shares;
        for (uint8 i; i < n; ++i) {
            shares += _supply[a][IKeelPools(p).poolHolder(PoolId.wrap(i))];
        }
        return FPM.mulDiv(shares, ilf, RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function marketParams(AssetId asset) external view returns (MarketParams memory p) {
        uint8 a = AssetId.unwrap(asset);
        _listed(a);
        return _params(a);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function inTokenCall() external view returns (bool busy) {
        return _inTokenCall;
    }

    // ------------------------------------------------------------------ internals: value movement

    function _burn(uint8 a, address from, uint256 shares) internal {
        uint256 bal = _supply[a][from];
        if (bal < shares) revert InsufficientBalance();
        unchecked {
            _supply[a][from] = bal - shares;
        }
    }

    /// @dev Burns `shares` of `from`, takes `amount` out of cash and transfers it to `to`, last, under the flag.
    function _withdraw(uint8 a, Mkt storage m, address from, address to, uint256 shares, uint256 amount) internal {
        if (to == address(0) || to == address(this)) revert BadDestination();
        _burn(a, from, shares);
        uint256 cash = m.cash;
        if (cash < amount) revert InsufficientCash();
        m.cash = uint128(cash - amount);
        m.supplyShares = (uint256(m.supplyShares) - shares).toUint128();
        if (amount == 0) return;
        _inTokenCall = true;
        IERC20(m.token).safeTransfer(to, amount);
        _inTokenCall = false;
    }

    /// @dev Repay `account`'s debt from `payer`'s supply. amount >= the rounded-up debt (or max) is a full repay that
    ///      charges exactly the rounded-up debt; otherwise floor(amount / B) debt shares are burned for `amount`.
    function _repay(uint8 a, Mkt storage m, address payer, address account, uint256 amount)
        internal
        returns (uint256 repaid)
    {
        uint256 dsh = _debt[a][account];
        if (dsh == 0) revert BadAmount();
        uint256 bIdx = m.borrowIndex;
        uint256 debtUp = FPM.mulDivUp(dsh, bIdx, RAY);
        uint256 burnDebt;
        if (amount >= debtUp) {
            repaid = debtUp;
            burnDebt = dsh;
        } else {
            repaid = amount;
            burnDebt = FPM.mulDiv(amount, RAY, bIdx); // repay -> debt shares burned: down
            if (burnDebt == 0) revert BadAmount();
        }
        uint256 ssh = FPM.mulDivUp(repaid, RAY2, _ilf(m)); // payer's shares: up
        _burn(a, payer, ssh);
        m.supplyShares = (uint256(m.supplyShares) - ssh).toUint128();
        m.debtShares = (uint256(m.debtShares) - burnDebt).toUint128();
        _debt[a][account] = dsh - burnDebt;
        if (dsh == burnDebt) _debtBits[account] &= ~(uint8(1) << a);
        emit Repaid(account, payer, AssetId.wrap(a), repaid);
    }

    /// @dev Auto-repay from a fresh deposit. Never reverts the deposit: the repay is capped by the credited amount
    ///      and by the owner's whole supply value (so the rounded-up share burn always fits). A partial repay never
    ///      leaves debt below MIN_DEBT_FUSD in fUSD; in other assets (which the ledger cannot value) only a repay
    ///      of the whole debt happens automatically.
    function _autoRepay(uint8 a, Mkt storage m, address owner, uint256 credited) internal returns (uint256) {
        uint256 cap = FPM.mulDiv(_supply[a][owner], _ilf(m), RAY2);
        if (credited < cap) cap = credited;
        uint256 debtUp = FPM.mulDivUp(_debt[a][owner], m.borrowIndex, RAY);
        uint256 amount;
        if (cap >= debtUp) {
            amount = debtUp;
        } else if (a == K.FUSD) {
            uint256 minDebt = K.MIN_DEBT_FUSD * 10 ** uint256(m.decimals);
            if (debtUp <= minDebt) return 0;
            amount = debtUp - minDebt;
            if (cap < amount) amount = cap;
            // the floor of the burned debt shares leaves the debt >= minDebt
        } else {
            return 0;
        }
        if (amount == 0 || (amount < debtUp && FPM.mulDiv(amount, RAY, m.borrowIndex) == 0)) return 0;
        return _repay(a, m, owner, owner, amount);
    }

    // ------------------------------------------------------------------ internals: accrual

    function _listed(uint8 a) internal view returns (Mkt storage m) {
        m = _m[a];
        if (m.lastAccrual == 0) revert UnknownAsset();
    }

    function _ilf(Mkt storage m) internal view returns (uint256) {
        return m.supplyIndex * uint256(m.lossFactor);
    }

    function _ilfNow(uint8 a) internal view returns (uint256) {
        Mkt storage m = _listed(a);
        (, uint256 sIdx,) = _accrued(a, m);
        return sIdx * uint256(m.lossFactor);
    }

    /// @dev Accrue market `a` to now (first touch in a block) and return it.
    function _accrue(uint8 a) internal returns (Mkt storage m) {
        m = _listed(a);
        if (m.lastAccrual == block.timestamp || m.debtShares == 0) return m;
        (uint256 bIdx, uint256 sIdx, uint256 res) = _accrued(a, m);
        m.borrowIndex = bIdx;
        m.supplyIndex = sIdx;
        m.reserve = res.toUint128();
        m.lastAccrual = uint64(block.timestamp);
    }

    /// @dev A5.2 as of now, without writing: returns (B', I', reserve').
    function _accrued(uint8 a, Mkt storage m) internal view returns (uint256 bIdx, uint256 sIdx, uint256 res) {
        bIdx = m.borrowIndex;
        sIdx = m.supplyIndex;
        res = m.reserve;
        uint256 dsh = m.debtShares;
        uint256 dt = block.timestamp - m.lastAccrual;
        if (dt == 0 || dsh == 0) return (bIdx, sIdx, res);
        MarketParams memory p = _params(a);
        uint256 debtOld = FPM.mulDiv(dsh, bIdx, RAY);
        (uint256 rb,) = _borrowRate(m.cash, debtOld, p);
        if (rb == 0) return (bIdx, sIdx, res);
        bIdx += FPM.mulDivUp(bIdx, rb * dt, K.YEAR * RAY); // B' = B (1 + r_b dt / YEAR), up
        uint256 interest = FPM.mulDiv(dsh, bIdx, RAY) - debtOld; // down
        uint256 toRes = interest * _rho(p) / K.BPS; // down
        res += toRes;
        uint256 lfS = uint256(m.supplyShares) * uint256(m.lossFactor);
        if (lfS != 0) sIdx += FPM.mulDiv(interest - toRes, RAY2, lfS); // index increment: down
    }

    /// @dev Annual borrow rate (Ray) and utilisation (Ray) for the given cash and debt value (A5.2, R0 = 0).
    function _borrowRate(uint256 cash, uint256 debtVal, MarketParams memory p)
        internal
        pure
        returns (uint256 rb, uint256 u)
    {
        if (debtVal == 0) return (0, 0);
        u = FPM.mulDiv(debtVal, RAY, cash + debtVal);
        uint256 uStar = p.uStarBps;
        if (uStar == 0 || uStar >= K.BPS) return (0, u); // never within KeelParams' bounds; no rate rather than a division by zero
        uint256 uStarRay = uStar * RAY / K.BPS;
        if (u <= uStarRay) {
            rb = uint256(p.r1Bps) * u / uStar;
        } else {
            rb = uint256(p.r1Bps) * RAY / K.BPS + uint256(p.r2Bps) * (u - uStarRay) / (K.BPS - uStar);
        }
    }

    function _rho(MarketParams memory p) internal pure returns (uint256) {
        return p.reserveFactorBps > K.BPS ? K.BPS : p.reserveFactorBps;
    }

    function _params(uint8 a) internal view returns (MarketParams memory p) {
        address pr = params;
        if (pr != address(0)) p = IKeelParams(pr).marketParams(AssetId.wrap(a));
    }

    // ------------------------------------------------------------------ internals: listing

    function _readDecimals(address token) internal view returns (uint8) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!ok || ret.length != 32) revert OutOfBounds();
        uint256 d = abi.decode(ret, (uint256));
        if (d < 6 || d > 18) revert OutOfBounds();
        return uint8(d);
    }

    /// @dev The symbol is printed in signed texts (KeelRender), so it must be 1..16 printable ASCII bytes without a
    ///      space or a line break: a listed symbol can never forge a line of a signed text.
    function _checkSymbol(string calldata symbol) internal pure {
        bytes calldata b = bytes(symbol);
        if (b.length == 0 || b.length > MAX_SYMBOL_BYTES) revert OutOfBounds();
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x21 || c > 0x7e) revert OutOfBounds();
        }
    }
}
