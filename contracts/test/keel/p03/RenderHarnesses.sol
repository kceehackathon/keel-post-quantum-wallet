// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {KeelRender} from "../../../app/KeelRender.sol";
import {IKeelRender} from "../../../app/interfaces/IKeelRender.sol";
import {IKeelLedger} from "../../../app/interfaces/IKeelLedger.sol";
import {AssetId, DestType, PQAuth} from "../../../app/interfaces/KeelTypes.sol";
import {PQGate, PQCRefs} from "../../../app/lib/PQGate.sol";

/// @title KeelRenderChainHarness
/// @notice TEST ONLY. KeelRender with a chosen deployment chain id (to render Diana texts on the local chain, and
///         to show any other id is refused).
contract KeelRenderChainHarness is KeelRender {
    // the base constructor reads _chainId() before this constructor's body runs, so the id is stored while the
    // base constructor's arguments are evaluated
    uint256 private _ctorId;

    constructor(IKeelLedger ledger_, uint256 id) KeelRender(_setId(ledger_, id)) {}

    function _setId(IKeelLedger l, uint256 id) private returns (IKeelLedger) {
        _ctorId = id;
        return l;
    }

    function _chainId() internal view override returns (uint256) {
        return _ctorId;
    }
}

/// @title RenderBatch
/// @notice TEST ONLY. Many renders in one eth_call (parity test), and gas of one render.
contract RenderBatch {
    /// @custom:authority ANY (test)
    function renderMany(IKeelRender r, address[] calldata apps, address[] calldata accounts, bytes[] calldata calls)
        external
        view
        returns (bool[] memory ok, bytes[] memory out)
    {
        ok = new bool[](calls.length);
        out = new bytes[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            try r.render(apps[i], accounts[i], calls[i]) returns (bytes memory t) {
                (ok[i], out[i]) = (true, t);
            } catch {}
        }
    }

    /// @custom:authority ANY (test)
    function renderGas(IKeelRender r, address app, address account, bytes calldata call) external view returns (uint256 used, bytes memory text) {
        uint256 g = gasleft();
        text = r.render(app, account, call);
        used = g - gasleft();
    }
}

/// @title MiniAccountsHarness
/// @notice TEST ONLY. The verifying pattern KeelAccounts will use, reduced to the strong-key check: a function with
///         the exact IKeelAccounts.send signature renders render(address(this), msg.sender, msg.data) and verifies the
///         signature over those bytes with PQGate against the pinned key. Shows that the text the Approver obtains
///         by eth_call (via {render}) is the text that is verified, and measures render + verify gas.
contract MiniAccountsHarness is PQCRefs {
    IKeelRender public immutable RENDER;
    mapping(address => bytes32) public pinned;

    /// @notice Emitted after a verified send (no value moves in this harness).
    event Verified(address indexed account, uint256 renderGas, uint256 verifyGas, bytes32 textHash);

    constructor(IKeelRender r) {
        RENDER = r;
    }

    /// @notice Pin a key hash (unrestricted: test only).
    /// @custom:authority ANY (test)
    function pin(address account, bytes32 h) external {
        pinned[account] = h;
    }

    /// @notice IKeelAccounts.render equivalent.
    /// @custom:authority ANY (view)
    function render(address account, bytes calldata call) external view returns (bytes memory) {
        return RENDER.render(address(this), account, call);
    }

    /// @notice Same signature as IKeelAccounts.send; EQ strong-key check only.
    /// @custom:authority EQ (test)
    function send(address, AssetId, uint256, DestType, bytes32, PQAuth calldata a) external returns (uint256) {
        uint256 g0 = gasleft();
        bytes memory text = RENDER.render(address(this), msg.sender, msg.data);
        uint256 g1 = gasleft();
        PQGate.verifyAccount(msg.sender, pinned[msg.sender], text, a.sig);
        uint256 g2 = gasleft();
        emit Verified(msg.sender, g0 - g1, g1 - g2, keccak256(text));
        return 0;
    }
}
