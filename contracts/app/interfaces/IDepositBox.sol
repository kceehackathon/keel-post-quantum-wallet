// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IDepositBox
/// @notice A per-account CREATE2 contract that receives tokens from outside wallets ("your deposit address"), so no
///         ERC-20 approval is ever needed (I12). It has no key, so nobody can sign a permit for its tokens.
/// @dev Immutable owner and ledger. sweep() is callable only by KeelLedger.flush, which measures the balance it
///      receives. Native QOR sent to the box is wrapped to WQOR on sweepNative().
interface IDepositBox {
    /// @notice The Keel account credited for this box.
    /// @custom:authority ANY (view)
    /// @return account the owner.
    function owner() external view returns (address account);

    /// @notice Transfer the box's whole balance of `token` to KeelLedger.
    /// @custom:authority KeelLedger only
    /// @param token token.
    /// @return amount the balance the box held before the transfer.
    function sweep(address token) external returns (uint256 amount);

    /// @notice Wrap the box's native QOR into WQOR (held by the box until the next sweep).
    /// @custom:authority ANY
    /// @return amount wrapped amount.
    function wrapNative() external returns (uint256 amount);
}

/// @title IDepositBoxFactory
/// @notice Deploys deposit boxes at deterministic CREATE2 addresses (salt = owner).
interface IDepositBoxFactory {
    /// @notice A box was deployed.
    event BoxDeployed(address indexed owner, address box);

    /// @notice The deterministic box address of `owner` (deployed or not).
    /// @custom:authority ANY (view)
    /// @param owner the account.
    /// @return box address.
    function boxOf(address owner) external view returns (address box);

    /// @notice Deploy the box of `owner` if not yet deployed.
    /// @custom:authority ANY
    /// @param owner the account.
    /// @return box address.
    function deploy(address owner) external returns (address box);

    /// @notice Whether `box` is a box deployed by this factory.
    /// @custom:authority ANY (view)
    /// @param box address.
    /// @return yes true if so.
    function isBox(address box) external view returns (bool yes);
}
