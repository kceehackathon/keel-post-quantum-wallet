// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice READ-ONLY probe, never deployed: scripts/deploy/check-token.mjs runs it by eth_call with a state override
///         (its code at a scratch address, a token balance written into the token's storage) to see what one transfer
///         really moves: the deploy script's fee-on-transfer check, without holding the token or sending a tx.
interface IERC20Probe {
    function balanceOf(address) external view returns (uint256);
}

contract TokenProbe {
    function probe(address token, address to, uint256 amount)
        external
        returns (bool ok, uint256 debited, uint256 received, uint256 gasUsed)
    {
        uint256 b0 = IERC20Probe(token).balanceOf(address(this));
        uint256 r0 = IERC20Probe(token).balanceOf(to);
        uint256 g = gasleft();
        (bool s, bytes memory d) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        gasUsed = g - gasleft();
        ok = s && (d.length == 0 || abi.decode(d, (bool)));
        debited = b0 - IERC20Probe(token).balanceOf(address(this));
        received = IERC20Probe(token).balanceOf(to) - r0;
    }
}
