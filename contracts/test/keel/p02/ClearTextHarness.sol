// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ClearText} from "../../../app/lib/ClearText.sol";

/// @title ClearTextHarness
/// @notice TEST ONLY. Exposes the ClearText primitives one by one and as a generic field composer, in batches, for
///         the JS parity test (cleartext.parity_10000_random).
contract ClearTextHarness {
    using ClearText for ClearText.Text;

    /// @notice Field kinds of {compose}: the label is written with ClearText.line, then the value.
    uint8 internal constant K_LINE = 0; // label only
    uint8 internal constant K_AMOUNT = 1; // v, dec, sym
    uint8 internal constant K_ADDR = 2; // address(uint160(v))
    uint8 internal constant K_ADDR_OR_NONE = 3;
    uint8 internal constant K_HASH = 4; // bytes32(v)
    uint8 internal constant K_HASH_OR_NONE = 5;
    uint8 internal constant K_UINT = 6;
    uint8 internal constant K_BOOL = 7; // v != 0

    /// @notice One field line.
    struct Field {
        uint8 kind;
        string label;
        uint256 v;
        uint8 dec;
        string sym;
    }

    /// @notice A full signing text.
    struct Spec {
        string tag;
        uint256 chainId;
        address app;
        address account;
        Field[] fields;
        uint256 nonce;
        uint64 deadline;
    }

    /// @custom:authority ANY (test)
    function amount(uint256 v, uint8 dec, string calldata sym) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.empty();
        t.putAmount(v, dec, sym);
        return t.seal();
    }

    /// @custom:authority ANY (test)
    function addr(address a) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.empty();
        t.putAddr(a);
        return t.seal();
    }

    /// @custom:authority ANY (test)
    function hash(bytes32 h) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.empty();
        t.putHash(h);
        return t.seal();
    }

    /// @custom:authority ANY (test)
    function uintStr(uint256 v) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.empty();
        t.putUint(v);
        return t.seal();
    }

    /// @custom:authority ANY (test)
    function yesNo(bool b) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.empty();
        t.putBool(b);
        return t.seal();
    }

    /// @custom:authority ANY (test)
    function chainName(uint256 id) external pure returns (string memory) {
        return ClearText.chainName(id);
    }

    /// @notice Build a full signing text from a spec.
    /// @custom:authority ANY (test)
    function compose(Spec calldata s) public pure returns (bytes memory) {
        ClearText.Text memory t = ClearText.begin(s.tag, s.chainId, s.app, s.account);
        for (uint256 i; i < s.fields.length; ++i) {
            Field calldata f = s.fields[i];
            t.line(bytes(f.label));
            uint8 k = f.kind;
            if (k == K_AMOUNT) t.putAmount(f.v, f.dec, f.sym);
            else if (k == K_ADDR) t.putAddr(address(uint160(f.v)));
            else if (k == K_ADDR_OR_NONE) t.putAddrOrNone(address(uint160(f.v)));
            else if (k == K_HASH) t.putHash(bytes32(f.v));
            else if (k == K_HASH_OR_NONE) t.putHashOrNone(bytes32(f.v));
            else if (k == K_UINT) t.putUint(f.v);
            else if (k == K_BOOL) t.putBool(f.v != 0);
        }
        return t.finish(s.nonce, s.deadline);
    }

    /// @notice Batch of amounts; ok[i] = false where the call reverted.
    /// @custom:authority ANY (test)
    function amounts(uint256[] calldata v, uint8[] calldata dec, string[] calldata sym) external view returns (bool[] memory ok, bytes[] memory out) {
        ok = new bool[](v.length);
        out = new bytes[](v.length);
        for (uint256 i; i < v.length; ++i) {
            try this.amount(v[i], dec[i], sym[i]) returns (bytes memory r) {
                (ok[i], out[i]) = (true, r);
            } catch {}
        }
    }

    /// @notice Batch of addresses, hashes, uints and bools.
    /// @custom:authority ANY (test)
    function scalars(address[] calldata a, bytes32[] calldata h, uint256[] calldata u) external pure returns (bytes[] memory ra, bytes[] memory rh, bytes[] memory ru) {
        ra = new bytes[](a.length);
        rh = new bytes[](h.length);
        ru = new bytes[](u.length);
        for (uint256 i; i < a.length; ++i) ra[i] = addr(a[i]);
        for (uint256 i; i < h.length; ++i) rh[i] = hash(h[i]);
        for (uint256 i; i < u.length; ++i) ru[i] = uintStr(u[i]);
    }

    /// @notice Batch of full texts; ok[i] = false where the call reverted.
    /// @custom:authority ANY (test)
    function composeMany(Spec[] calldata s) external view returns (bool[] memory ok, bytes[] memory out) {
        ok = new bool[](s.length);
        out = new bytes[](s.length);
        for (uint256 i; i < s.length; ++i) {
            try this.compose(s[i]) returns (bytes memory r) {
                (ok[i], out[i]) = (true, r);
            } catch {}
        }
    }
}
