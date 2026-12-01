// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title TestToken
/// @notice Standard ERC-20 with EIP-2612 permit (OpenZeppelin), plus an open mint for tests. Baseline experiment only.
contract TestToken is ERC20, ERC20Permit {
    /// @param name_ token name.
    /// @param symbol_ token symbol.
    constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) ERC20Permit(name_) {}

    /// @notice Mint `amount` to `to`. Unrestricted: test token.
    /// @param to recipient.
    /// @param amount amount in base units.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
