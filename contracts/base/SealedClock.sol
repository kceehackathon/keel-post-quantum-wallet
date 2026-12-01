// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SealedClock
/// @notice Stall-safe upper bound on real submission time.
/// @dev CometBFT BFT time: block b's timestamp is the weighted median of the precommits for block b-1, so after a stall
///      block b can carry a stale time and still contain transactions submitted during the stall. The timestamp of any
///      LATER block is >= the honest precommit times for b, which are >= the submission time of every tx in b.
///      sealedTime(b) = timestamp of the first touch of this contract in a block strictly after b. This is reasoning
///      from the CometBFT specification plus a local test; the stale-timestamp behaviour has not been observed on Diana.
abstract contract SealedClock {
    uint64 private _lastBlock;
    mapping(uint256 => uint64) private _sealOf;

    function _tick() internal {
        uint64 lb = _lastBlock;
        if (block.number > lb) {
            if (lb != 0) _sealOf[lb] = uint64(block.timestamp);
            _lastBlock = uint64(block.number);
        }
    }

    /// @notice Permissionless; relayers and watchtowers call it once per block near a deadline to seal the previous
    ///         touched block.
    function tick() external {
        _tick();
    }

    /// @notice Sealed time of block `b`.
    /// @param b block number.
    /// @return the timestamp of the first touch in a later block, or 0 if `b` is not sealed yet (or was never touched).
    function sealedTime(uint256 b) public view returns (uint64) {
        return _sealOf[b];
    }
}
