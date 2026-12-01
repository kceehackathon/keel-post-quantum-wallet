// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";

/// @title Vault
/// @notice Standard ERC-4626 vault (OpenZeppelin) whose share token also supports EIP-2612 permit, as many deployed
///         yield tokens do. Holds the asset 1:1 with shares at the start; no strategy. Baseline experiment only.
contract Vault is ERC20Permit, ERC4626 {
    /// @param asset_ underlying token.
    constructor(IERC20 asset_) ERC20("Vault Share", "vSHARE") ERC20Permit("Vault Share") ERC4626(asset_) {}

    /// @inheritdoc ERC4626
    function decimals() public view override(ERC20, ERC4626) returns (uint8) {
        return ERC4626.decimals();
    }
}
