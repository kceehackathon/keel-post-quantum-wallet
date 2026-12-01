// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title MockPqcPrecompile
/// @notice Local stand-in for the Diana precompiles pqcVerify (0x...0a01) and pqcKeyStatus (0x...0a02). TEST ONLY.
/// @dev It does NOT accept arbitrary signatures. pqcVerify answers true only for (pubkey, signature, message) triples
///      whose keccak256(abi.encode(pubkey, signature, message)) was registered with {allowTriple}; the test harness (see
///      sdk/mock.js) registers a triple only after verifying it off chain with noble post-quantum (real ML-DSA-87).
///      Every other triple answers false. The contract cannot check the lattice mathematics itself; the trust placed in
///      it is exactly "the off-chain verifier said yes for this exact triple".
///      pqcKeyStatus answers from a registry filled with {registerKey}.
///      Install the runtime bytecode at both precompile addresses with hardhat_setCode (storage is per address, so
///      register triples at 0xa01 and keys at 0xA02). Do not use immutables or a constructor: neither runs on setCode.
///      Switchable failure modes apply to both selectors: Empty (mainnet: success, zero bytes), ZeroWord (32 zero
///      bytes), Revert, and malformed answers NonBoolWord (the word 2), Short31 (31 bytes), Long64 (64 bytes). As measured on Diana, the pqcKeyStatus selector sent to 0xa01 answers one 32-byte zero word and
///      the pqcVerify selector sent to 0xA02 answers 160 zero bytes; unknown selectors revert.
contract MockPqcPrecompile {
    /// @notice Behaviour of the precompile.
    enum Mode {
        Normal,
        Empty,
        ZeroWord,
        Revert,
        NonBoolWord,
        Short31,
        Long64
    }

    struct KeyRec {
        bool registered;
        uint8 algorithmId;
        bytes pubkey;
        bool possessionProven;
    }

    address private constant A_VERIFY = 0x0000000000000000000000000000000000000a01;
    address private constant A_STATUS = 0x0000000000000000000000000000000000000a02;
    bytes4 private constant SEL_VERIFY = bytes4(keccak256("pqcVerify(bytes,bytes,bytes)"));
    bytes4 private constant SEL_STATUS = bytes4(keccak256("pqcKeyStatus(address)"));

    /// @notice Current behaviour.
    Mode public mode;
    /// @notice keccak256(abi.encode(pubkey, signature, message)) => verified off chain.
    mapping(bytes32 => bool) public verifiedTriple;
    mapping(address => KeyRec) private _keys;

    /// @notice Switch the failure mode.
    /// @param m new mode.
    function setMode(Mode m) external {
        mode = m;
    }

    /// @notice Mark a triple as valid. Call only after verifying it off chain.
    /// @param tripleHash keccak256(abi.encode(pubkey, signature, message)).
    function allowTriple(bytes32 tripleHash) external {
        verifiedTriple[tripleHash] = true;
    }

    /// @notice Register (or overwrite) the key status returned for `account`.
    /// @param account the address.
    /// @param algorithmId algorithm id to report (1 = ML-DSA-87).
    /// @param pubkey public key to report.
    /// @param possessionProven possession flag to report.
    function registerKey(address account, uint8 algorithmId, bytes calldata pubkey, bool possessionProven) external {
        _keys[account] = KeyRec(true, algorithmId, pubkey, possessionProven);
    }

    /// @notice Remove a key registration.
    /// @param account the address.
    function clearKey(address account) external {
        delete _keys[account];
    }

    /// @notice Precompile entry point: dispatches on the selector like the real precompiles.
    fallback(bytes calldata input) external returns (bytes memory output) {
        Mode m = mode;
        if (m == Mode.Revert) revert();
        if (m == Mode.Empty) return "";
        if (m == Mode.ZeroWord) return new bytes(32);
        if (m == Mode.NonBoolWord) return abi.encode(uint256(2));
        if (m == Mode.Short31) return new bytes(31);
        if (m == Mode.Long64) return new bytes(64);

        bytes4 sel = bytes4(input);
        if (sel == SEL_VERIFY) {
            if (address(this) == A_STATUS) return new bytes(160);
            (bytes memory pk, bytes memory sig, bytes memory msg_) = abi.decode(input[4:], (bytes, bytes, bytes));
            return abi.encode(verifiedTriple[keccak256(abi.encode(pk, sig, msg_))]);
        }
        if (sel == SEL_STATUS) {
            if (address(this) == A_VERIFY) return new bytes(32);
            address a = abi.decode(input[4:], (address));
            KeyRec storage r = _keys[a];
            return abi.encode(r.registered, r.algorithmId, r.pubkey, r.possessionProven);
        }
        revert();
    }
}
