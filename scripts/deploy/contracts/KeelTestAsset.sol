// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title KeelTestAsset
/// @notice TEST TOKEN (fETH with 18 decimals, fBTC with 8) for the Keel demo on QoreChain Diana (testnet) and local
///         Hardhat. No value; not the organisers' token. Anyone may mint up to FAUCET_MAX_WHOLE whole units per call.
/// @dev Compiled by scripts/deploy/lib/compile.js (solc-js 0.8.28, the Hardhat settings), outside artifacts/.
contract KeelTestAsset is ERC20 {
    /// @notice Most whole units one mint call may create.
    uint256 public constant FAUCET_MAX_WHOLE = 100;

    uint8 private immutable _DECIMALS;

    /// @notice A mint asked for more than FAUCET_MAX_WHOLE whole units.
    error FaucetCapExceeded(uint256 maxPerCall);

    /// @param name_ token name (should say TEST).
    /// @param symbol_ token symbol.
    /// @param decimals_ decimals (fETH 18, fBTC 8).
    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _DECIMALS = decimals_;
    }

    /// @notice The decimals chosen at deployment.
    /// @return d decimals.
    function decimals() public view override returns (uint8 d) {
        return _DECIMALS;
    }

    /// @notice Largest base-unit amount one mint call may create.
    /// @return m FAUCET_MAX_WHOLE x 10^decimals.
    function maxPerCall() public view returns (uint256 m) {
        return FAUCET_MAX_WHOLE * 10 ** uint256(_DECIMALS);
    }

    /// @notice Public faucet: mint `amount` base units (at most maxPerCall) to `to`.
    /// @custom:authority ANY (test token)
    /// @param to recipient.
    /// @param amount base units.
    function mint(address to, uint256 amount) external {
        uint256 cap = maxPerCall();
        if (amount > cap) revert FaucetCapExceeded(cap);
        _mint(to, amount);
    }

    /// @notice Public faucet to the caller.
    /// @custom:authority ANY (test token)
    /// @param amount base units, at most maxPerCall.
    function faucet(uint256 amount) external {
        uint256 cap = maxPerCall();
        if (amount > cap) revert FaucetCapExceeded(cap);
        _mint(msg.sender, amount);
    }
}
