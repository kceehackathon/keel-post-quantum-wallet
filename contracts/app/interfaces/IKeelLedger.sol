// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, MarketState, MarketParams} from "./KeelTypes.sol";

/// @title IKeelLedger
/// @notice Holds every token and every balance. Per market: internal cash, supply shares, debt shares, supply and
///         borrow indices, reserve, loss factor. Per holder (accounts, pools, escrow, ClaimDesk, DEAD): supply
///         shares, debt shares, collateral flags. Value of s supply shares = s * I * lossFactor / RAY^2.
/// @dev Modules (fixed once by wire(); KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk) may call the
///      mutators; nobody else. Every mutator accrues the market first (first touch per block), reverts Reentrancy
///      while a token transfer is in flight (transient flag), and leaves invariants I1-I5 true. Tokens leave only
///      in withdrawTo (I11). No function lets anyone move a holder's value except the modules, and no admin
///      function exists here (I13). The deployer wires and lists once, then calls seal(); after that it has no power.
interface IKeelLedger {
    /// @notice Tokens flushed from a deposit box were credited (received = measured balance increase).
    event Deposited(address indexed account, AssetId asset, uint256 amount, uint256 repaid);
    /// @notice Debt was repaid.
    event Repaid(address indexed account, address indexed payer, AssetId asset, uint256 amount);
    /// @notice Bad debt beyond the reserve was socialised: every supplier's claim fell pro rata.
    event LossSocialised(AssetId indexed asset, address indexed account, uint256 fromReserve, uint256 socialised, uint256 newLossFactor);
    /// @notice A whole position moved (sheet or recovery).
    event PositionMoved(address indexed from, address indexed to);
    /// @notice Unattributed token balance (balanceOf - cash - reserve) was added to the reserve.
    event ReserveSwept(AssetId indexed asset, uint256 amount);
    /// @notice A market was listed (append-only registry).
    event MarketListed(AssetId indexed asset, address token, string symbol, uint8 decimals);
    /// @notice The deployment was sealed: from this block on no address can list, wire or change anything.
    event DeploymentSealed(uint8 markets);

    // ------------------------------------------------------------------ deployment
    /// @notice One-time wiring of module addresses, by the deployer, before any deposit. Then frozen forever.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts KeelAccounts.
    /// @param policy KeelPolicy.
    /// @param pools KeelPools.
    /// @param credit KeelCredit (address(0) before M3 deployments).
    /// @param claimDesk ClaimDesk.
    /// @param boxFactory DepositBoxFactory.
    /// @param params KeelParams.
    function wire(address accounts, address policy, address pools, address credit, address claimDesk, address boxFactory, address params)
        external;

    /// @notice List a market: deployer only, ids 0..3 (the launch markets of KeelParams), before the first deposit and
    ///         before {seal}. Seeds SEED_UNITS base units whose shares go to DEAD (tokens supplied by the caller's
    ///         prior transfer to the ledger).
    /// @custom:authority deployer during deployment, never after {seal} (Sealed)
    /// @param token ERC-20 address.
    /// @param symbol printed symbol.
    /// @return asset the new id.
    function listMarket(address token, string calldata symbol) external returns (AssetId asset);

    /// @notice One-shot and irreversible: end the deployment. Requires the ledger wired and every wired module
    ///         (KeelPolicy, KeelPools, KeelCredit) wired in turn. Afterwards no market (here) and no pool
    ///         (KeelPools.listPool reads {isSealed}) can be listed, every wire() already refuses, and the deployer
    ///         address has no power left in any Keel contract (FORMAL_SAFETY C10).
    /// @custom:authority deployer, once (Sealed afterwards)
    function seal() external;

    /// @notice True once {seal} ran.
    /// @custom:authority ANY (view)
    /// @return whether the deployment is sealed.
    function isSealed() external view returns (bool);

    // ------------------------------------------------------------------ deposits
    /// @notice Pull the whole balance of `token` from `owner`'s deposit box and credit it (measured delta). If the
    ///         owner has auto-repay on and debt in that asset, the credit repays first.
    /// @custom:authority ANY
    /// @param owner box owner (must be an open account).
    /// @param asset asset.
    /// @return credited amount credited.
    function flush(address owner, AssetId asset) external returns (uint256 credited);

    /// @notice Add unattributed balance (balanceOf - cash - reserve) to the reserve.
    /// @custom:authority ANY
    /// @param asset asset.
    function sweepToReserve(AssetId asset) external;

    // ------------------------------------------------------------------ module mutators
    /// @notice Move value: burns ceil(amount / v) shares from `from`, credits floor(amount / v) to `to`.
    /// @custom:authority modules only
    /// @param asset asset.
    /// @param from source holder.
    /// @param to destination holder.
    /// @param amount amount in token base units.
    /// @return sharesBurned shares taken from `from`.
    function transferValue(AssetId asset, address from, address to, uint256 amount) external returns (uint256 sharesBurned);

    /// @notice Move an exact number of supply shares (swaps, escrow, LP).
    /// @custom:authority modules only
    /// @param asset asset.
    /// @param from source holder.
    /// @param to destination holder.
    /// @param shares shares.
    function moveShares(AssetId asset, address from, address to, uint256 shares) external;

    /// @notice Burn shares from `holder` and add their value to the market's reserve (protocol share of the swap fee).
    /// @custom:authority KeelPools only
    /// @param asset asset.
    /// @param holder holder.
    /// @param amount amount in token base units (shares burned rounded up).
    function toReserve(AssetId asset, address holder, uint256 amount) external;

    /// @notice Withdraw tokens: burns ceil(amount / v) shares of `from`, cash -= amount, transfers `amount` to `to`
    ///         last. Reverts InsufficientCash if cash < amount.
    /// @custom:authority KeelAccounts, ClaimDesk, KeelCredit (keeper fee as tokens) only
    /// @param asset asset.
    /// @param from holder.
    /// @param to outside recipient.
    /// @param amount amount.
    function withdrawTo(AssetId asset, address from, address to, uint256 amount) external;

    /// @notice Withdraw the value of exactly `shares` supply shares of `from` as tokens to `to` (claim delivery,
    ///         escrow delivery): amount = floor(v(shares)); cash -= amount. Reverts InsufficientCash.
    /// @custom:authority KeelAccounts, ClaimDesk only
    /// @param asset asset.
    /// @param from holder.
    /// @param to outside recipient.
    /// @param shares shares to burn.
    /// @return amount tokens sent.
    function withdrawSharesTo(AssetId asset, address from, address to, uint256 shares) external returns (uint256 amount);

    /// @notice Borrow in place: debt shares += ceil(amount / B), supply shares += floor(amount / v). Cash unchanged.
    /// @dev KeelCredit checks health, ceilings, the utilisation cap and the buffer on projected cash first.
    /// @custom:authority KeelCredit only
    /// @param asset asset.
    /// @param account borrower.
    /// @param amount amount.
    function borrow(AssetId asset, address account, uint256 amount) external;

    /// @notice Repay `account`'s debt from `payer`'s supply: burns ceil(amount / v) supply shares of payer and
    ///         floor(amount / B) debt shares of account (a full repay charges the rounded-up debt).
    /// @custom:authority KeelAccounts, KeelCredit only
    /// @param asset asset.
    /// @param payer holder whose supply pays.
    /// @param account borrower.
    /// @param amount amount (type(uint256).max = all debt).
    /// @return repaid amount repaid.
    function repay(AssetId asset, address payer, address account, uint256 amount) external returns (uint256 repaid);

    /// @notice Set a collateral flag bit (asset a: bit a; pool p: bit 8 + p).
    /// @custom:authority KeelCredit only
    /// @param account account.
    /// @param bit flag bit.
    /// @param on value.
    function setCollateralBit(address account, uint8 bit, bool on) external;

    /// @notice Write off `account`'s remaining debt in `asset`: reserve first, then lower lossFactor pro rata.
    ///         KeelPools.onLoss is called for every pool holding the asset.
    /// @custom:authority KeelCredit only
    /// @param asset asset.
    /// @param account account with no collateral left.
    /// @return socialised amount that lowered the loss factor.
    function socialise(AssetId asset, address account) external returns (uint256 socialised);

    /// @notice Move every supply share of `from` to `to` (LP units move in KeelPools). Refused while `from` has any
    ///         debt (Unhealthy). Debt shares and collateral flags are never moved or merged: `to`'s debt and
    ///         collateral mask are unchanged and its supply only grows.
    /// @custom:authority KeelAccounts only
    /// @param from old holder (no debt).
    /// @param to new holder.
    function movePosition(address from, address to) external;

    // ------------------------------------------------------------------ views (all "as of now": accrued on the fly)
    /// @notice Number of listed markets.
    /// @custom:authority ANY (view)
    /// @return n count.
    function marketCount() external view returns (uint8 n);

    /// @notice Token, symbol, decimals of a listed asset (append-only, never changed).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return token token.
    /// @return symbol symbol.
    /// @return decimals decimals.
    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals);

    /// @notice Market state accrued to now.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return m state.
    function market(AssetId asset) external view returns (MarketState memory m);

    /// @notice Supply shares and their value now.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param holder holder.
    /// @return shares shares.
    /// @return amount value in token base units, rounded down.
    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount);

    /// @notice Convert an amount to supply shares at the current (accrued) value.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param amount amount in token base units.
    /// @param roundUp true to round up (amounts taken), false to round down (amounts credited).
    /// @return shares shares.
    function toShares(AssetId asset, uint256 amount, bool roundUp) external view returns (uint256 shares);

    /// @notice Value of `shares` supply shares now, rounded down.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param shares shares.
    /// @return amount amount in token base units.
    function toAmount(AssetId asset, uint256 shares) external view returns (uint256 amount);

    /// @notice Debt shares and debt now (rounded up).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param account account.
    /// @return shares debt shares.
    /// @return amount debt in token base units, rounded up.
    function debtOf(AssetId asset, address account) external view returns (uint256 shares, uint256 amount);

    /// @notice Collateral flags (bit a = asset a, bit 8 + p = pool p).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return mask flags.
    function collateralMask(address account) external view returns (uint16 mask);

    /// @notice Debt bitmask (bit a = has debt in asset a).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return mask flags.
    function debtMask(address account) external view returns (uint8 mask);

    /// @notice Whether the holder has any supply or debt in any market.
    /// @custom:authority ANY (view)
    /// @param holder holder.
    /// @return any true if a position exists.
    function hasPosition(address holder) external view returns (bool any);

    /// @notice Current supply and borrow rates (annual, Bps) and utilisation.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return supplyRateBps r_s.
    /// @return borrowRateBps r_b.
    /// @return utilisationBps U.
    function rates(AssetId asset) external view returns (uint256 supplyRateBps, uint256 borrowRateBps, uint256 utilisationBps);

    /// @notice Supply shares owned by all pools in this asset, and their value (for the buffer rule).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return amount value now.
    function poolOwnedSupply(AssetId asset) external view returns (uint256 amount);

    /// @notice Market parameters as read from KeelParams (convenience).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return p parameters.
    function marketParams(AssetId asset) external view returns (MarketParams memory p);

    /// @notice True while a token transfer is in flight (other modules check it on their own mutators).
    /// @custom:authority ANY (view)
    /// @return busy flag.
    function inTokenCall() external view returns (bool busy);
}
