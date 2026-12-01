# sdk

Off-chain JavaScript for Keel. CommonJS, Node 24.

## `sdk/keel/`: the Keel library

What the web app, the Approver, the deploy and keeper scripts and the Keel tests use: ML-DSA-87 keys, the signing-text encoder (byte-identical to `KeelRender`), the Approver core and protocol, the session providers for QoreChain's EVM authorisation window, the client, and the ABIs exported from the contracts (`sdk/keel/abi/`). The web app bundles it through `apps/web/vendor/keel-sdk`. Module list: [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) section 2.3 (some modules listed there were planned and not built).

## `sdk/*.js`: base helpers

- `pq.js`: `keygen(seed?)`, `sign(message, secretKey, {deterministic})`, `verify(signature, message, publicKey)`; ML-DSA-87 via `@noble/post-quantum`. Pure ML-DSA, empty context (the form `pqcVerify` accepts). Default signing is hedged; `deterministic: true` is reproducible. Signatures are not unique. Used by the Keel tests and deploy scripts.
- `mock.js`: installs `contracts/test/MockPqcPrecompile.sol` at the precompile addresses; `registerVerified` (verifies off chain with noble, then registers the triple); `registerKey`; `setMode` (Normal, Empty, ZeroWord, Revert). The local contract tests use it.
- `bytes.js`: `hex`, `unhex`, `cat`, `be`, `utf8`.
- `message.js`: `encodeMessage(fields)` is the exact 187-byte message built by `contracts/base/PqMessage.sol`; `actionType(name)` is keccak256 of an ASCII name.
- `tickets.js`: `TicketTree`, the off-chain side of `contracts/base/Tickets.sol` (used by `Quorum`).

`message.js` and `tickets.js` belong to the base library from the early design (see [docs/BASE.md](../docs/BASE.md)): the deployed Keel contracts and the app do not use them. `message.js` is still used by `scripts/probe-diana.mjs`, which produced [docs/DIANA_PROBE.md](../docs/DIANA_PROBE.md).

Unit tests: `test/sdk/` (base helpers) and `test/app/sdk/` (the Keel library). Run with `npm test`.
