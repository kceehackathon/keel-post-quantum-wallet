// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title MockPqcGas
/// @notice A copy of the base MockPqcPrecompile (same registry semantics, failure modes and selectors) whose pqcVerify
///         additionally burns a configurable amount of gas, to test gas floors and budgets. TEST ONLY.
/// @dev Like the base mock it never accepts an unregistered triple; register triples only after off-chain verification
///      (see test/app/helpers). The base file stays untouched. Install the runtime code at 0xa01 and 0xA02 with
///      hardhat_setCode. No immutables or constructor logic is used.
contract MockPqcGas {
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
    /// @notice Gas burned by each pqcVerify answer (in addition to the mock's own work).
    uint256 public burnGas;
    /// @notice keccak256(abi.encode(pubkey, signature, message)) => verified off chain.
    mapping(bytes32 => bool) public verifiedTriple;
    mapping(address => KeyRec) private _keys;

    /// @notice Switch the failure mode.
    /// @param m new mode.
    function setMode(Mode m) external {
        mode = m;
    }

    /// @notice Set the gas burned by pqcVerify.
    /// @param gasToBurn gas units to burn.
    function setBurnGas(uint256 gasToBurn) external {
        burnGas = gasToBurn;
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
            bool ok = verifiedTriple[keccak256(abi.encode(pk, sig, msg_))];
            _burn(burnGas);
            return abi.encode(ok);
        }
        if (sel == SEL_STATUS) {
            if (address(this) == A_VERIFY) return new bytes(32);
            address a = abi.decode(input[4:], (address));
            KeyRec storage r = _keys[a];
            return abi.encode(r.registered, r.algorithmId, r.pubkey, r.possessionProven);
        }
        revert();
    }

    function _burn(uint256 amount) private view {
        if (amount == 0) return;
        uint256 g = gasleft();
        uint256 stop = g > amount ? g - amount : 0;
        while (gasleft() > stop) {} // solhint-disable-line no-empty-blocks
    }
}
