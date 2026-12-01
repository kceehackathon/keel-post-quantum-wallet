// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title PqNonces
/// @notice Per-account bitmap nonces: word = nonce >> 8, bit = nonce & 255. Any unused nonce can be used in any order,
///         so one withheld action never blocks later ones (no head-of-line blocking). To cancel a signed but unsubmitted
///         action, sign a harmless action with the same nonce and submit it first.
/// @dev Consuming a nonce and then reverting later in the same transaction undoes the consumption, so nothing is burned
///      unless the whole action succeeds. Signatures are not unique (hedged signatures verify), so replay protection
///      must come from the nonce, never from the signature bytes.
abstract contract PqNonces {
    mapping(address account => mapping(uint256 word => uint256 bits)) private _nonceBits;

    /// @notice The nonce was already consumed for this account.
    error NonceUsed();

    /// @notice Whether `nonce` has been consumed for `account`.
    /// @param account the user.
    /// @param nonce the nonce to look up.
    /// @return true if consumed.
    function nonceUsed(address account, uint256 nonce) public view returns (bool) {
        return _nonceBits[account][nonce >> 8] & (uint256(1) << (nonce & 255)) != 0;
    }

    /// @notice The raw 256-bit word `word` of the account's nonce bitmap.
    /// @param account the user.
    /// @param word word index (nonce >> 8).
    /// @return the bitmap word.
    function nonceWord(address account, uint256 word) external view returns (uint256) {
        return _nonceBits[account][word];
    }

    function _useNonce(address account, uint256 nonce) internal {
        uint256 w = nonce >> 8;
        uint256 bit = uint256(1) << (nonce & 255);
        uint256 bits = _nonceBits[account][w];
        if (bits & bit != 0) revert NonceUsed();
        _nonceBits[account][w] = bits | bit;
    }
}
