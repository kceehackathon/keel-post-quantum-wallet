// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IKeelRender
/// @notice Stateless renderer of the ClearText every strong-key and guardian signature covers (ARCHITECTURE
///         section 7). One function produces both the bytes the contracts verify and the text the Approver shows,
///         so the two cannot diverge. Reads only immutables (chain id, KeelLedger address) and KeelLedger's
///         append-only asset registry (token, symbol, decimals per AssetId, never changed once listed), so the text
///         for given calldata is the same in every block.
/// @dev Grammar (frozen; ARCHITECTURE 7.3): ASCII 0x20-0x7E, lines separated by LF (0x0A), no trailing LF,
///      at most 1,024 bytes. Line 1 "KEEL v1 <TAG>", line 2 "Chain <id> (<name>)", line 3 "App <EIP-55>",
///      line 4 "Account <EIP-55>", then the action's fixed fields, then "Nonce <n>" and "Valid until block <b>".
///      The PQAuth.sig bytes inside `call` are never read. Unknown selectors revert.
interface IKeelRender {
    /// @notice Render the text for `call` (full calldata of a signed function of `app`).
    /// @custom:authority ANY (view, pure function of the arguments and immutables)
    /// @param app the verifying contract (KeelAccounts or Guardians); printed on the App line.
    /// @param account the account the action is for; printed on the Account line.
    /// @param call full calldata (selector + ABI arguments) of the call that will carry the signature.
    /// @return text the ClearText bytes.
    function render(address app, address account, bytes calldata call) external view returns (bytes memory text);

    /// @notice Render the NEW KEY POSSESSION text that a new chain key signs during adoption (row 27).
    /// @custom:authority ANY (view)
    /// @param app KeelAccounts.
    /// @param account the account.
    /// @param oldKeyHash keccak256 of the pinned key.
    /// @param newKeyHash keccak256 of the new chain key.
    /// @param nonce the nonce of the adoption.
    /// @param deadlineBlock the deadline of the adoption.
    /// @return text the ClearText bytes.
    function renderNewKey(address app, address account, bytes32 oldKeyHash, bytes32 newKeyHash, uint256 nonce, uint64 deadlineBlock)
        external
        view
        returns (bytes memory text);

    /// @notice Symbol and decimals used for an asset id (as printed).
    /// @custom:authority ANY (view)
    /// @param asset asset id as uint8.
    /// @return symbol e.g. "fUSD".
    /// @return decimals token decimals.
    /// @return token token address.
    function assetInfo(uint8 asset) external view returns (string memory symbol, uint8 decimals, address token);
}
