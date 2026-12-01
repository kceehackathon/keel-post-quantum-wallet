// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title KeelTestFUSD
/// @notice TEST TOKEN for the Keel demo on QoreChain Diana (testnet) and local Hardhat. It has no value and is not
///         the organisers' fUSD. 6 decimals, like the fUSD the Keel design assumes. Anyone may mint up to
///         FAUCET_MAX_PER_CALL per call (a public faucet), so demo users can fund their deposit box.
/// @dev Compiled by scripts/deploy/lib/compile.js (solc-js 0.8.28, the Hardhat settings), outside artifacts/.
contract KeelTestFUSD is ERC20 {
    /// @notice Most base units one mint call may create: 10,000 test fUSD.
    uint256 public constant FAUCET_MAX_PER_CALL = 10_000 * 1e6;

    /// @notice Plain-language label, readable on chain.
    string public constant NOTICE = "TEST TOKEN for the Keel demo on QoreChain Diana testnet. No value. Public faucet: at most 10,000 per call.";

    /// @notice A mint asked for more than FAUCET_MAX_PER_CALL.
    error FaucetCapExceeded(uint256 maxPerCall);

    constructor() ERC20("Keel TEST fUSD (testnet, no value)", "tfUSD") {}

    /// @notice 6 decimals.
    /// @return d 6.
    function decimals() public pure override returns (uint8 d) {
        return 6;
    }

    /// @notice Public faucet: mint `amount` base units (at most FAUCET_MAX_PER_CALL) to `to`.
    /// @custom:authority ANY (test token)
    /// @param to recipient (for example a Keel deposit box).
    /// @param amount base units, 1 test fUSD = 1,000,000.
    function mint(address to, uint256 amount) external {
        if (amount > FAUCET_MAX_PER_CALL) revert FaucetCapExceeded(FAUCET_MAX_PER_CALL);
        _mint(to, amount);
    }

    /// @notice Public faucet to the caller: mint `amount` base units (at most FAUCET_MAX_PER_CALL).
    /// @custom:authority ANY (test token)
    /// @param amount base units.
    function faucet(uint256 amount) external {
        if (amount > FAUCET_MAX_PER_CALL) revert FaucetCapExceeded(FAUCET_MAX_PER_CALL);
        _mint(msg.sender, amount);
    }
}
