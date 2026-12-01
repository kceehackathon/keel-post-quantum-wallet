// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title QorePQC
/// @notice Fail-closed wrapper for the QoreChain post-quantum precompiles (Diana testnet, EVM chain 9800).
/// @dev ABI as measured on Diana (see docs/BASE.md):
///        pqcVerify(bytes pubkey, bytes signature, bytes message) -> bool          at 0x...0a01
///        pqcKeyStatus(address) -> (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven) at 0x...0a02
///      Pure ML-DSA-87 with an empty context is what verifies. On mainnet both addresses answer with SUCCESS and EMPTY
///      return data, and the two precompiles answer each other's selectors with zero words, so every answer is checked
///      strictly: a call that fails, returns anything other than exactly 32 bytes, or returns a word other than 0 or 1
///      reverts with {PrecompileUnavailable}. There is no try/catch anywhere, and "unavailable" is never mapped to
///      true or false.
library QorePQC {
    /// @dev pqcVerify precompile address (compile-time constant).
    address internal constant VERIFY = 0x0000000000000000000000000000000000000a01;
    /// @dev pqcKeyStatus precompile address (compile-time constant).
    address internal constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    /// @dev ML-DSA-87 public key length in bytes.
    uint256 internal constant PK_LEN = 2592;
    /// @dev ML-DSA-87 signature length in bytes.
    uint256 internal constant SIG_LEN = 4627;
    /// @dev algorithmId reported by pqcKeyStatus for ML-DSA-87 (the REST API calls it "dilithium5").
    uint8 internal constant ALG_ML_DSA_87 = 1;
    /// @dev Gas that must remain before calling the verifier: above 64/63 * 175,254 (measured upper bound on the
    ///      precompile's execution gas, itself bounded via the calldata floor) plus call overhead.
    uint256 internal constant MIN_GAS = 260_000;

    bytes4 internal constant VERIFY_SELECTOR = bytes4(keccak256("pqcVerify(bytes,bytes,bytes)")); // 0xf52bde0a
    bytes4 internal constant KEY_STATUS_SELECTOR = bytes4(keccak256("pqcKeyStatus(address)")); // 0x850dfe51

    /// @notice The precompile failed, is inactive (empty return data), or returned a malformed answer.
    error PrecompileUnavailable();
    /// @notice Public key or signature has the wrong length.
    error BadLength();
    /// @notice Less than MIN_GAS remained when the verifier was about to be called.
    error LowGas();
    /// @notice The signature did not verify (used by {requireValid}).
    error InvalidSignature();
    /// @notice The account has no usable ML-DSA-87 key registered with proven possession.
    error NoPqKey();

    /// @notice Verify an ML-DSA-87 signature through the precompile; calldata key and signature.
    /// @dev Returns false only for a clean 32-byte zero word. Everything else that is not a clean 32-byte one reverts.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed (pure ML-DSA, empty context).
    /// @return valid true iff the precompile answered with the 32-byte word 1.
    function verify(bytes calldata pk, bytes calldata sig, bytes memory m) internal view returns (bool valid) {
        if (pk.length != PK_LEN || sig.length != SIG_LEN) revert BadLength();
        return _call(abi.encodeWithSelector(VERIFY_SELECTOR, pk, sig, m));
    }

    /// @notice Same as {verify} for memory arguments.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed.
    /// @return valid true iff the precompile answered with the 32-byte word 1.
    function verifyMemory(bytes memory pk, bytes memory sig, bytes memory m) internal view returns (bool valid) {
        if (pk.length != PK_LEN || sig.length != SIG_LEN) revert BadLength();
        return _call(abi.encodeWithSelector(VERIFY_SELECTOR, pk, sig, m));
    }

    /// @notice {verify} that reverts with {InvalidSignature} instead of returning false.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed.
    function requireValid(bytes calldata pk, bytes calldata sig, bytes memory m) internal view {
        if (!verify(pk, sig, m)) revert InvalidSignature();
    }

    /// @notice Read the key registered for `account` and require a usable ML-DSA-87 key.
    /// @dev Requires: call success, at least 160 bytes returned, registered, algorithmId == 1, possessionProven, and
    ///      a 2,592-byte key. A malformed ABI payload makes abi.decode revert (still fail-closed).
    /// @param account address whose key is read.
    /// @return pk the registered 2,592-byte public key.
    function registeredKey(address account) internal view returns (bytes memory pk) {
        (bool ok, bytes memory ret) = KEY_STATUS.staticcall(abi.encodeWithSelector(KEY_STATUS_SELECTOR, account));
        if (!ok || ret.length < 160) revert PrecompileUnavailable();
        (bool registered, uint8 alg, bytes memory k, bool proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        if (!(registered && alg == ALG_ML_DSA_87 && proven && k.length == PK_LEN)) revert NoPqKey();
        return k;
    }

    function _call(bytes memory data) private view returns (bool) {
        if (gasleft() < MIN_GAS) revert LowGas();
        (bool ok, bytes memory ret) = VERIFY.staticcall(data);
        if (!ok || ret.length != 32) revert PrecompileUnavailable();
        uint256 v = abi.decode(ret, (uint256));
        if (v > 1) revert PrecompileUnavailable();
        return v == 1;
    }
}
