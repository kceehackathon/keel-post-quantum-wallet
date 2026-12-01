// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {WrongChain} from "../interfaces/KeelErrors.sol";

/// @title ClearText
/// @notice Builder for the human-readable ASCII text every Keel strong-key signature covers (ARCHITECTURE 7.3).
///         The JavaScript mirror is sdk/keel/cleartext.js; both must produce identical bytes (test
///         cleartext.parity_10000_random).
/// @dev Grammar (frozen): ASCII 0x20-0x7E only, lines separated by LF (0x0A), no trailing LF, at most
///      MAX_TEXT_BYTES bytes. Every writer here emits only printable ASCII; the one input that is not a constant of
///      the renderer, an asset symbol, is checked by {putSymbol}. Line 1 "KEEL v1 <TAG>", line 2
///      "Chain <id> (<name>)", line 3 "App <EIP-55>", line 4 "Account <EIP-55>", then fields, then "Nonce <n>" and
///      "Valid until block <b>" (written by {finish}).
///      Memory: {empty} allocates one buffer of CAP + 32 bytes and every writer checks CAP before writing, so no
///      write leaves the allocation. A single write is at most 512 bytes (the longest is an amount with 255 decimals:
///      78 + 1 + 255 = 334 bytes), so "len + n > CAP" can only happen once the text is already longer than
///      MAX_TEXT_BYTES: the library reverts {TextTooLong} exactly when the finished text would exceed
///      MAX_TEXT_BYTES, which is what the JS mirror checks.
library ClearText {
    /// @dev Longest text (bytes) a signature may cover (KeelConstants.MAX_TEXT_BYTES).
    uint256 internal constant MAX_TEXT_BYTES = 1_024;
    /// @dev Scratch capacity of the buffer (MAX_TEXT_BYTES + the longest single write, rounded up).
    uint256 internal constant CAP = 1_536;
    /// @dev Longest asset symbol accepted.
    uint256 internal constant MAX_SYMBOL_BYTES = 32;

    /// @notice The rendered text would be longer than MAX_TEXT_BYTES.
    error TextTooLong();
    /// @notice An asset symbol is empty, longer than MAX_SYMBOL_BYTES, or contains a byte outside 0x21-0x7E.
    error BadSymbol();

    /// @notice A text under construction: `buf` has CAP + 32 bytes of memory, `len` bytes are written.
    struct Text {
        bytes buf;
        uint256 len;
    }

    // ------------------------------------------------------------------ framing

    /// @notice A new empty text (no header). Use {begin} for a signing text.
    /// @return t the empty text.
    function empty() internal pure returns (Text memory t) {
        t.buf = new bytes(CAP + 32);
    }

    /// @notice A new signing text with lines 1-4 written.
    /// @param tag the action tag (ASCII, from the renderer's constants).
    /// @param chainId 9800 or 31337; anything else reverts WrongChain.
    /// @param app the verifying contract.
    /// @param account the account the action is for.
    /// @return t the text.
    function begin(string memory tag, uint256 chainId, address app, address account) internal pure returns (Text memory t) {
        t = empty();
        putW(t, "KEEL v1 ", 8);
        put(t, bytes(tag));
        // "Chain <id> (<name>)" as one constant word per chain (the same bytes chainName composes)
        if (chainId == 9800) lineW(t, "Chain 9800 (QoreChain Diana)", 28);
        else if (chainId == 31337) lineW(t, "Chain 31337 (Local test chain)", 30);
        else revert WrongChain();
        lineW(t, "App ", 4);
        putAddr(t, app);
        lineW(t, "Account ", 8);
        putAddr(t, account);
    }

    /// @notice Write the last two lines ("Nonce <n>", "Valid until block <b>"), check the length and return the bytes.
    /// @param t the text.
    /// @param nonce the bitmap nonce.
    /// @param deadlineBlock the last block in which the signature is valid.
    /// @return out the finished text.
    function finish(Text memory t, uint256 nonce, uint64 deadlineBlock) internal pure returns (bytes memory out) {
        lineW(t, "Nonce ", 6);
        putUint(t, nonce);
        lineW(t, "Valid until block ", 18);
        putUint(t, deadlineBlock);
        return seal(t);
    }

    /// @notice Check the length and return the bytes written so far (no footer).
    /// @param t the text.
    /// @return out the bytes.
    function seal(Text memory t) internal pure returns (bytes memory out) {
        uint256 n = t.len;
        if (n > MAX_TEXT_BYTES) revert TextTooLong();
        out = t.buf;
        assembly ("memory-safe") {
            mstore(add(add(out, 32), n), 0) // clean the word after the end (inside the allocation)
            mstore(out, n)
        }
    }

    /// @notice Printed chain name: "QoreChain Diana" (9800) or "Local test chain" (31337, DECISIONS D6).
    /// @param chainId the chain id.
    /// @return name the name; reverts WrongChain for any other id.
    function chainName(uint256 chainId) internal pure returns (string memory name) {
        if (chainId == 9800) return "QoreChain Diana";
        if (chainId == 31337) return "Local test chain";
        revert WrongChain();
    }

    // ------------------------------------------------------------------ writers

    /// @notice Start a new line: write LF, then `label` (labels carry their own trailing space).
    /// @param t the text.
    /// @param label constant ASCII label.
    function line(Text memory t, bytes memory label) internal pure {
        _reserve(t, 1);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            mstore8(add(add(mload(t), 32), l), 10)
            mstore(add(t, 32), add(l, 1))
        }
        put(t, label);
    }

    /// @notice Append raw bytes. Callers pass only constant printable ASCII (symbols go through {putSymbol}).
    /// @param t the text.
    /// @param s the bytes.
    function put(Text memory t, bytes memory s) internal pure {
        uint256 n = s.length;
        _reserve(t, n);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let dst := add(add(mload(t), 32), l)
            let src := add(s, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 32) } { mstore(add(dst, i), mload(add(src, i))) }
            mstore(add(t, 32), add(l, n))
        }
    }

    /// @notice Append the first `n` bytes of a constant word (a label of at most 32 bytes; cheaper than {put}).
    /// @param t the text.
    /// @param w the label, left-aligned (a string literal converted to bytes32).
    /// @param n its length (1-32).
    function putW(Text memory t, bytes32 w, uint256 n) internal pure {
        _reserve(t, n);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            mstore(add(add(mload(t), 32), l), w)
            mstore(add(t, 32), add(l, n))
        }
    }

    /// @notice Start a new line with a constant label of at most 32 bytes: LF, then the first `n` bytes of `w`.
    /// @param t the text.
    /// @param w the label, left-aligned.
    /// @param n its length (1-32).
    function lineW(Text memory t, bytes32 w, uint256 n) internal pure {
        _reserve(t, n + 1);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 10)
            mstore(add(p, 1), w)
            mstore(add(t, 32), add(l, add(n, 1)))
        }
    }

    /// @notice Append an unsigned integer in decimal (no separators, no leading zeros, "0" for zero).
    /// @param t the text.
    /// @param v the value.
    function putUint(Text memory t, uint256 v) internal pure {
        uint256 d = _digits(v);
        _reserve(t, d);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(add(mload(t), 32), l), d)
            for {} 1 {} {
                p := sub(p, 1)
                mstore8(p, add(48, mod(v, 10)))
                v := div(v, 10)
                if iszero(v) { break }
            }
            mstore(add(t, 32), add(l, d))
        }
    }

    /// @notice Append an amount: integer part, ".", fraction with trailing zeros trimmed but at least two digits,
    ///         one space, the symbol. Every significant digit is printed; nothing is rounded.
    /// @param t the text.
    /// @param v amount in base units.
    /// @param decimals token decimals (0-255).
    /// @param symbol asset symbol (checked by {putSymbol}).
    function putAmount(Text memory t, uint256 v, uint8 decimals, string memory symbol) internal pure {
        uint256 dec = decimals;
        uint256 d = _digits(v);
        uint256 intLen = d > dec ? d - dec : 1;
        uint256 fLen = dec < 2 ? 2 : dec;
        _reserve(t, intLen + 1 + fLen);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let base := add(add(mload(t), 32), l)
            let fracStart := add(base, add(intLen, 1))
            // fraction digits, least significant first
            for { let q := add(fracStart, dec) } gt(q, fracStart) {} {
                q := sub(q, 1)
                mstore8(q, add(48, mod(v, 10)))
                v := div(v, 10)
            }
            // integer digits (at least one: "0" when v < 10**dec)
            let p := add(base, intLen)
            for {} 1 {} {
                p := sub(p, 1)
                mstore8(p, add(48, mod(v, 10)))
                v := div(v, 10)
                if iszero(v) { break }
            }
            mstore8(add(base, intLen), 46) // "."
            for { let k := dec } lt(k, 2) { k := add(k, 1) } { mstore8(add(fracStart, k), 48) }
            // trim trailing zeros, keep at least two fraction digits
            let f := fLen
            for {} gt(f, 2) {} {
                if iszero(eq(byte(0, mload(add(fracStart, sub(f, 1)))), 48)) { break }
                f := sub(f, 1)
            }
            mstore(add(t, 32), add(l, add(add(intLen, 1), f)))
        }
        putW(t, " ", 1);
        putSymbol(t, symbol);
    }

    /// @notice Append an asset symbol after checking it: 1-32 bytes, each in 0x21-0x7E (no space, no LF, no
    ///         non-ASCII), so a listed symbol can never forge a line or a field.
    /// @param t the text.
    /// @param symbol the symbol.
    function putSymbol(Text memory t, string memory symbol) internal pure {
        uint256 n = bytes(symbol).length;
        if (n == 0 || n > MAX_SYMBOL_BYTES) revert BadSymbol();
        bytes32 w;
        bool bad;
        assembly ("memory-safe") {
            w := mload(add(symbol, 32))
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                let c := byte(i, w)
                bad := or(bad, or(lt(c, 0x21), gt(c, 0x7e)))
            }
        }
        if (bad) revert BadSymbol();
        putW(t, w, n);
    }

    /// @notice Append an address as "0x" + 40 hex digits in EIP-55 mixed case.
    /// @param t the text.
    /// @param a the address.
    function putAddr(Text memory t, address a) internal pure {
        _reserve(t, 42);
        assembly ("memory-safe") {
            let fmp := mload(0x40)
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 48) // "0"
            mstore8(add(p, 1), 120) // "x"
            let o := add(p, 2)
            _hex(o, shl(96, a), 20)
            // EIP-55, after Solady LibString.toHexStringChecksummed (MIT): a letter (bit 0x40 set) whose nibble of
            // keccak256(lowercase hex) is >= 8 is upper-cased (bit 0x20 cleared). Scratch 0x00-0x45 holds one
            // marker byte (0x40) per character; the bytes written over 0x40-0x45 are the free memory pointer's
            // zero high bytes, and the pointer is restored anyway.
            let mask := shl(6, div(not(0), 255))
            let hashed := and(keccak256(o, 40), mul(34, mask))
            let m := shl(240, 136)
            for { let i := 0 } 1 {} {
                mstore(add(i, i), mul(m, byte(i, hashed)))
                i := add(i, 1)
                if eq(i, 20) { break }
            }
            mstore(o, xor(mload(o), shr(1, and(mload(0x00), and(mload(o), mask)))))
            let o2 := add(o, 0x20)
            mstore(o2, xor(mload(o2), shr(1, and(mload(0x20), and(mload(o2), mask)))))
            mstore(0x40, fmp)
            mstore(add(t, 32), add(l, 42))

            // lowercase hex of the first n bytes of the left-aligned word v, written at dst (2n characters)
            function _hex(dst, v, n) {
                mstore(0x0f, 0x30313233343536373839616263646566) // "0123456789abcdef" at 0x1f-0x2e
                for { let i := 0 } 1 {} {
                    let q := add(dst, add(i, i))
                    let b := byte(i, v)
                    mstore8(add(q, 1), mload(and(b, 15)))
                    mstore8(q, mload(shr(4, b)))
                    i := add(i, 1)
                    if eq(i, n) { break }
                }
            }
        }
    }

    /// @notice Append "none" for address(0), else the EIP-55 address.
    /// @param t the text.
    /// @param a the address.
    function putAddrOrNone(Text memory t, address a) internal pure {
        if (a == address(0)) putW(t, "none", 4);
        else putAddr(t, a);
    }

    /// @notice Append a 32-byte value as "0x" + 64 lowercase hex digits.
    /// @param t the text.
    /// @param v the value.
    function putHash(Text memory t, bytes32 v) internal pure {
        _reserve(t, 66);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 48)
            mstore8(add(p, 1), 120)
            let h := add(p, 2)
            mstore(0x0f, 0x30313233343536373839616263646566) // "0123456789abcdef" at 0x1f-0x2e (scratch)
            for { let i := 0 } 1 {} {
                let q := add(h, add(i, i))
                let b := byte(i, v)
                mstore8(add(q, 1), mload(and(b, 15)))
                mstore8(q, mload(shr(4, b)))
                i := add(i, 1)
                if eq(i, 32) { break }
            }
            mstore(add(t, 32), add(l, 66))
        }
    }

    /// @notice Append "none" for bytes32(0), else the hash.
    /// @param t the text.
    /// @param v the value.
    function putHashOrNone(Text memory t, bytes32 v) internal pure {
        if (v == bytes32(0)) putW(t, "none", 4);
        else putHash(t, v);
    }

    /// @notice Append "YES" or "NO".
    /// @param t the text.
    /// @param b the value.
    function putBool(Text memory t, bool b) internal pure {
        if (b) putW(t, "YES", 3);
        else putW(t, "NO", 2);
    }

    // ------------------------------------------------------------------ internals

    function _reserve(Text memory t, uint256 n) private pure {
        if (t.len + n > CAP) revert TextTooLong();
    }

    function _digits(uint256 v) private pure returns (uint256 d) {
        assembly ("memory-safe") {
            d := 1
            for {} gt(v, 9) {} {
                v := div(v, 10)
                d := add(d, 1)
            }
        }
    }
}
