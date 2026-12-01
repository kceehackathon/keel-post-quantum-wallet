// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, SwapMode, SwapResult, OracleView, PoolState} from "./KeelTypes.sol";

/// @title IKeelPools
/// @notice Constant-product pools (X, fUSD) whose reserves are supply shares owned in KeelLedger, so they earn
///         interest while swaps move shares and never tokens. Owns: curve reserves (x, y), LP units per account,
///         pool-owned share counts, the oracle (64-slot observation ring of cumulative ln p and ln k, the
///         speed-limited price pO, 25 hourly anchor buckets of min/max pO and min k).
/// @dev Every mutator first pokes the oracle (first touch in a block, BEFORE any trade, records the pre-trade
///      state), refuses while KeelLedger.inTokenCall(), and keeps I5 (x*y never decreases on a swap; x <= value of
///      sigmaX, y <= value of sigmaU). Each pool's ledger holder address is poolHolder(p).
interface IKeelPools {
    /// @notice A swap executed.
    event Swapped(address indexed account, PoolId indexed pool, bool buyX, uint256 amountIn, uint256 amountOut, SwapMode mode, uint256 anchorLossUsd);
    /// @notice Liquidity added (lp > 0, add = true) or removed.
    event LiquidityChanged(address indexed account, PoolId indexed pool, bool add, uint256 lp, uint256 amountX, uint256 amountU);
    /// @notice Interest surplus folded into the curve.
    event Folded(PoolId indexed pool, uint256 addX, uint256 addU);
    /// @notice A pool was listed.
    event PoolListed(PoolId indexed pool, AssetId x);

    // ------------------------------------------------------------------ deployment and listing
    /// @notice List the pool (X, fUSD). Deployment only, the three launch pools, before KeelLedger.seal.
    /// @custom:authority deployer during deployment (launch ids 0..2), never after KeelLedger.seal (Sealed)
    /// @param x the volatile asset.
    /// @return p the new pool id.
    function listPool(AssetId x) external returns (PoolId p);

    // ------------------------------------------------------------------ module mutators (KeelAccounts)
    /// @notice Swap for `account` under `mode`'s guard (ARCHITECTURE 8.4). Returns the figures KeelPolicy needs.
    /// @dev EVERYDAY: spot within E_BAND of pO; amountIn <= E_MAX_DEPTH of the input reserve; out >= E_FILL x anchor
    ///      output. STRONG: amountIn <= Q_MAX_DEPTH; out >= minOut. AGENT:
    ///      EVERYDAY price rules, no notional accounting. Fee 0.30% on input: 0.25% stays in the curve, 0.05% goes
    ///      to the input market's reserve.
    /// @custom:authority KeelAccounts only (modes EVERYDAY, STRONG, AGENT)
    /// @param account the account (ledger holder).
    /// @param p pool.
    /// @param buyX true = fUSD in, X out.
    /// @param amountIn input.
    /// @param minOut minimum output.
    /// @param mode guard.
    /// @return r output, notional and anchor loss.
    function swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode) external returns (SwapResult memory r);

    /// @notice Add liquidity pro rata to the pool's owned shares (after a fold); curve reserves scale by the same
    ///         fraction. EVERYDAY and STRONG: spot within E_BAND of pO and within [low24, high24] widened by 1%.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param maxX most X.
    /// @param maxU most fUSD.
    /// @param minLP minimum LP units.
    /// @param mode EVERYDAY or STRONG.
    /// @return lp LP units minted (rounded down).
    /// @return amountX X taken (rounded up).
    /// @return amountU fUSD taken (rounded up).
    /// @return notionalUsd value of the X leg in fUSD.
    function addLiquidity(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd);

    /// @notice Remove liquidity pro rata (after a fold). EVERYDAY: spot within [low24, high24] widened by 1%.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param lp LP units.
    /// @param minX minimum X.
    /// @param minU minimum fUSD.
    /// @param mode EVERYDAY or STRONG.
    /// @return amountX X credited (rounded down).
    /// @return amountU fUSD credited (rounded down).
    /// @return notionalUsd value of the X leg in fUSD.
    function removeLiquidity(address account, PoolId p, uint256 lp, uint256 minX, uint256 minU, SwapMode mode)
        external
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd);

    /// @notice Move all LP units of `from` to `to` (sheet and recovery moves).
    /// @custom:authority KeelAccounts only
    /// @param from old account.
    /// @param to new account.
    function moveLP(address from, address to) external;

    // ------------------------------------------------------------------ module mutators (KeelCredit)
    /// @notice Liquidation pool sale: sell `amountIn` of the borrower's collateral side into pool p and credit the
    ///         output to the borrower (KeelCredit then repays from it). Refuses if out < minOut.
    /// @custom:authority KeelCredit only
    /// @param account borrower (ledger holder).
    /// @param p pool.
    /// @param sellX true = sell X for fUSD.
    /// @param amountIn input.
    /// @param minOut minimum output (quote at the liquidation reference x 0.97).
    /// @return amountOut output.
    function liquidationSale(address account, PoolId p, bool sellX, uint256 amountIn, uint256 minOut) external returns (uint256 amountOut);

    /// @notice Burn `lp` LP units of `account` pro rata into its balance (liquidation of LP collateral).
    /// @custom:authority KeelCredit only
    /// @param account borrower.
    /// @param p pool.
    /// @param lp LP units.
    /// @return amountX X credited.
    /// @return amountU fUSD credited.
    function liquidationUnwind(address account, PoolId p, uint256 lp) external returns (uint256 amountX, uint256 amountU);

    /// @notice Move LP units between accounts (mode A liquidation of LP collateral).
    /// @custom:authority KeelCredit only
    /// @param p pool.
    /// @param from borrower.
    /// @param to liquidator.
    /// @param lp LP units.
    function transferLP(PoolId p, address from, address to, uint256 lp) external;

    /// @notice After a LossSocialised on `asset`: scale down the curve of every pool whose curve reserve now exceeds
    ///         the value of its owned shares, keeping the price (x and y scaled by the same factor).
    /// @custom:authority KeelLedger only
    /// @param asset the asset whose loss factor fell.
    function onLoss(AssetId asset) external;

    // ------------------------------------------------------------------ permissionless
    /// @notice Record the oracle observation for this block if not yet recorded (no trade).
    /// @custom:authority ANY
    /// @param p pool.
    function poke(PoolId p) external;

    /// @notice Fold interest surplus into the curve: fx = min(surplusX, surplusU * x / y), fu = fx * y / x.
    /// @custom:authority ANY
    /// @param p pool.
    function fold(PoolId p) external;

    // ------------------------------------------------------------------ views
    /// @notice Number of listed pools.
    /// @custom:authority ANY (view)
    /// @return n count.
    function poolCount() external view returns (uint8 n);

    /// @notice Pool state.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return s state.
    function pool(PoolId p) external view returns (PoolState memory s);

    /// @notice Pool id for asset X (reverts NoLiquidity if none).
    /// @custom:authority ANY (view)
    /// @param x asset.
    /// @return p pool.
    function poolOf(AssetId x) external view returns (PoolId p);

    /// @notice The ledger holder address of pool p (a fixed pseudo-address derived from the pool id).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return holder address.
    function poolHolder(PoolId p) external view returns (address holder);

    /// @notice Oracle values as of now (as if poked; pure function of stored state and block.timestamp).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return o oracle view.
    function oracle(PoolId p) external view returns (OracleView memory o);

    /// @notice LP units of an account.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @param account account.
    /// @return lp units.
    function lpOf(PoolId p, address account) external view returns (uint256 lp);

    /// @notice Quote a swap with no guard (for the app; not used for authority).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @param buyX direction.
    /// @param amountIn input.
    /// @return amountOut output.
    function quote(PoolId p, bool buyX, uint256 amountIn) external view returns (uint256 amountOut);
}
