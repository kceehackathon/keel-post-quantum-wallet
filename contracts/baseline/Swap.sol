// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title SwapPool
/// @notice Constant-product pool (x * y = k) with a 0.3% fee on the input amount, in the Uniswap-V2 style: tokens are
///         sent to the pool first, then {swap} pays out. LP shares are tracked internally (not a token). Baseline only.
contract SwapPool {
    using SafeERC20 for IERC20;

    /// @notice First token of the pair.
    IERC20 public immutable token0;
    /// @notice Second token of the pair.
    IERC20 public immutable token1;
    /// @notice Reserve of token0 as of the last update.
    uint256 public reserve0;
    /// @notice Reserve of token1 as of the last update.
    uint256 public reserve1;
    /// @notice Total LP shares.
    uint256 public totalLp;
    /// @notice LP shares by holder.
    mapping(address => uint256) public lp;

    /// @notice Output rounds to zero or violates the minimum.
    error InsufficientOutput();
    /// @notice Token is not one of the pair.
    error BadToken();
    /// @notice Pool has no liquidity.
    error NoLiquidity();

    /// @param a token A.
    /// @param b token B.
    constructor(IERC20 a, IERC20 b) {
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);
    }

    /// @notice Add liquidity, pulling both tokens from the caller with transferFrom.
    /// @param a0 amount of token0.
    /// @param a1 amount of token1.
    /// @return shares LP shares minted to the caller.
    function addLiquidity(uint256 a0, uint256 a1) external returns (uint256 shares) {
        token0.safeTransferFrom(msg.sender, address(this), a0);
        token1.safeTransferFrom(msg.sender, address(this), a1);
        shares = totalLp == 0 ? Math.sqrt(a0 * a1) : Math.min(a0 * totalLp / reserve0, a1 * totalLp / reserve1);
        lp[msg.sender] += shares;
        totalLp += shares;
        reserve0 += a0;
        reserve1 += a1;
    }

    /// @notice Burn LP shares and receive the proportional reserves.
    /// @param shares LP shares to burn.
    /// @param to recipient.
    /// @return a0 token0 paid out.
    /// @return a1 token1 paid out.
    function removeLiquidity(uint256 shares, address to) external returns (uint256 a0, uint256 a1) {
        a0 = shares * reserve0 / totalLp;
        a1 = shares * reserve1 / totalLp;
        lp[msg.sender] -= shares;
        totalLp -= shares;
        reserve0 -= a0;
        reserve1 -= a1;
        token0.safeTransfer(to, a0);
        token1.safeTransfer(to, a1);
    }

    /// @notice Swap whatever `tokenIn` has been sent to the pool since the last update, paying the other token to `to`.
    /// @param tokenIn the token that was sent in.
    /// @param to recipient of the output token.
    /// @return out amount of output token paid.
    function swap(address tokenIn, address to) external returns (uint256 out) {
        if (reserve0 == 0 || reserve1 == 0) revert NoLiquidity();
        bool zeroForOne;
        if (tokenIn == address(token0)) zeroForOne = true;
        else if (tokenIn != address(token1)) revert BadToken();
        (IERC20 tIn, IERC20 tOut, uint256 rIn, uint256 rOut) =
            zeroForOne ? (token0, token1, reserve0, reserve1) : (token1, token0, reserve1, reserve0);
        uint256 amountIn = tIn.balanceOf(address(this)) - rIn;
        uint256 inWithFee = amountIn * 997;
        out = inWithFee * rOut / (rIn * 1000 + inWithFee);
        if (out == 0) revert InsufficientOutput();
        tOut.safeTransfer(to, out);
        if (zeroForOne) {
            reserve0 = rIn + amountIn;
            reserve1 = rOut - out;
        } else {
            reserve1 = rIn + amountIn;
            reserve0 = rOut - out;
        }
    }
}

/// @title SwapFactory
/// @notice Permissionless pool creation: anyone can create the pool for a token pair, as on Uniswap V2.
contract SwapFactory {
    /// @notice Pool for a pair, keyed by (token with lower address, token with higher address).
    mapping(address => mapping(address => address)) public getPool;

    /// @notice A pool already exists for the pair.
    error PoolExists();

    /// @notice Create the pool for a pair.
    /// @param a token A.
    /// @param b token B.
    /// @return pool the new pool.
    function createPool(address a, address b) external returns (address pool) {
        (address x, address y) = a < b ? (a, b) : (b, a);
        if (getPool[x][y] != address(0)) revert PoolExists();
        pool = address(new SwapPool(IERC20(x), IERC20(y)));
        getPool[x][y] = pool;
    }
}

/// @title SwapRouter
/// @notice Router that pulls the input token from the caller via ERC-20 allowance and swaps through the factory's pool.
///         Users typically approve it once for an unlimited amount.
contract SwapRouter {
    using SafeERC20 for IERC20;

    /// @notice The factory used to find pools.
    SwapFactory public immutable factory;

    /// @notice No pool exists for the pair.
    error NoPool();
    /// @notice Output was below the caller's minimum.
    error Slippage();

    /// @param factory_ pool factory.
    constructor(SwapFactory factory_) {
        factory = factory_;
    }

    /// @notice Swap an exact input amount, pulled from msg.sender by allowance.
    /// @param tokenIn input token.
    /// @param tokenOut output token.
    /// @param amountIn exact input amount.
    /// @param minOut minimum acceptable output.
    /// @param to recipient of the output.
    /// @return out the output amount.
    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address to)
        external
        returns (uint256 out)
    {
        (address x, address y) = tokenIn < tokenOut ? (tokenIn, tokenOut) : (tokenOut, tokenIn);
        address pool = factory.getPool(x, y);
        if (pool == address(0)) revert NoPool();
        IERC20(tokenIn).safeTransferFrom(msg.sender, pool, amountIn);
        out = SwapPool(pool).swap(tokenIn, to);
        if (out < minOut) revert Slippage();
    }
}
