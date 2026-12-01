// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IClaimDesk} from "../../../app/interfaces/IClaimDesk.sol";

/// @notice Attack helper (P14 tests only): commits and reveals inside one transaction.
contract CommitRevealOneTx {
    IClaimDesk public immutable desk;

    constructor(IClaimDesk d) { desk = d; }

    function go(uint256 id, bytes32 secret) external {
        desk.commit(keccak256(abi.encode(id, secret, address(this))));
        desk.reveal(id, secret, address(this));
    }
}
