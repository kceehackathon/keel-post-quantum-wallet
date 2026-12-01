# Base library

`contracts/base` is a tested base library from the early design: a fail-closed wrapper for the two PQC precompiles (`QorePQC`), a signed-message format (`PqMessage`), nonces (`PqNonces`), signed actions (`PqSignedActions`), spend limits (`SpendLimits`), a k-of-n quorum (`Quorum`, with `Tickets`) and a stall-resistant clock (`SealedClock`). Its off-chain side is in `sdk/` (`message.js`, `tickets.js`, `pq.js`, `mock.js`) and its tests are in `test/base/` and `test/sdk/`.

**What the deployed Keel app uses: only `QorePQC`.** The Keel contracts that touch a precompile import it (`KeelAccounts`, `KeelAccountsExt`, `KeelRender`, `KeelLens`, `lib/PQGate.sol`); no Keel contract imports any other base contract, and neither the app nor `sdk/keel` uses `sdk/tickets.js` or `sdk/message.js`. Keel has its own signing text (`KeelRender`), nonces (`KeelAccounts`) and limits (`KeelPolicy` with `lib/Buckets.sol`), and no quorum. The other base contracts are kept, with their tests, as the library they are; they are not deployed.

This file records how the base library was built: the measurements it relies on, the signed-message layout, what was found wrong or doubtful in the earlier prototype contracts while porting them, what changed, and the questions that were open at that point (section 7; the Keel design that came after is `docs/ARCHITECTURE.md`).

The prototype contracts are not part of this repository. References to them are written as `hardening/...` (the hardened sketch) and `bench/...` (the earlier benchmarks), with line numbers of the files as ported. Background measurements come from earlier research and probe notes that are also not in this repository ("the research notes", "the Diana probe notes"); the measurements this repository reproduces are in `docs/DIANA_PROBE.md`.

## 1. Measured facts the code relies on

| Fact | Source |
|------|--------|
| `pqcVerify(bytes pubkey, bytes signature, bytes message)` at `0x0000000000000000000000000000000000000a01` returns exactly 32 bytes, an ABI bool. Selector `0xf52bde0a`. | Diana probe notes, and `docs/DIANA_PROBE.md` (this repo) |
| `pqcKeyStatus(address)` at `0x...0a02` returns `(bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)`. Selector `0x850dfe51`. Unregistered: 160 bytes. Registered ML-DSA-87: 2,752 bytes, algorithmId 1. | Diana probe notes |
| On mainnet (9801) both addresses answer with success and EMPTY return data. | Diana probe notes |
| Each precompile answers the other's selector with zero words (32 bytes at `0xa01`, 160 bytes at `0xa02`); unknown selectors revert. | Diana probe notes |
| Pure ML-DSA-87 with empty context verifies; context and pre-hash variants do not. Hedged signatures verify, so signatures are not unique. | Diana probe notes; `docs/DIANA_PROBE.md` confirms a hedged signature over the 187-byte message below verifies through `eth_call` |
| Upper bound on the precompile's execution gas about 175,254 (derived from the calldata floor, not isolated). | Diana probe notes |

Not measured: behaviour inside a real transaction (billed gas, any admission rule on hedged signatures), the true precompile gas, and the stale-timestamp behaviour assumed by `SealedClock`.

## 2. Contracts

All are Solidity 0.8.28, custom errors only, NatSpec on every external function.

### `QorePQC` (library)

Purpose: the only code that calls the precompiles. Fail-closed.

Interface (internal):
- `verify(bytes calldata pk, bytes calldata sig, bytes memory m) returns (bool)`
- `verifyMemory(bytes memory pk, bytes memory sig, bytes memory m) returns (bool)`
- `requireValid(pk, sig, m)` reverts `InvalidSignature` on false
- `registeredKey(address) returns (bytes pk)`: requires call success, at least 160 bytes, `registered`, `algorithmId == 1`, `possessionProven`, key length 2,592; else `PrecompileUnavailable` or `NoPqKey`

Rules in `verify`: key length 2,592 and signature length 4,627 (`BadLength`); `gasleft() >= 260,000` (`LowGas`); `staticcall` must succeed and return exactly 32 bytes (`PrecompileUnavailable`, which is what mainnet's empty success produces); the word must be 0 or 1 (other values `PrecompileUnavailable`); true only for 1. No try/catch. Address constants and the two selectors are compile-time constants (selectors computed with `keccak256` of the signature string; a test pins them to `0xf52bde0a` and `0x850dfe51`).

Errors: `PrecompileUnavailable`, `BadLength`, `LowGas`, `InvalidSignature`, `NoPqKey`. Storage: none.

### `PqMessage` (library)

The signed-message encoding, section 3. `encode(...)` (current chain) and `encodeWithChain(chainId, ...)` (pure).

### `PqNonces` (abstract)

Per-account bitmap nonces. Storage: `mapping(address account => mapping(uint256 word => uint256 bits))`. External: `nonceUsed(account, nonce)`, `nonceWord(account, word)`. Internal `_useNonce` reverts `NonceUsed`. Any unused nonce can be used in any order; cancelling a signed action means signing a harmless action with the same nonce and landing it first. Consumption is undone by any later revert in the same transaction.

### `PqSignedActions` (abstract, is `PqNonces`)

Authenticates one action for one account. Internal `_verifyAction(account, actionType, payloadHash, nonce, deadlineBlock, pk, sig)`: checks `block.number <= deadlineBlock` (`Expired`), consumes the nonce, requires `keccak256(pk) == _pkHashOf(account)` and a non-zero hash (`BadKey`), builds the message with `address(this)` as verifying contract, verifies (`BadSignature` on false). `_verifyActionRegistered(account, ..., sig)` takes the key from `pqcKeyStatus` instead. The inheriting contract defines `_pkHashOf` and what an authorised action does. Storage: the nonce bitmap only.

### `SpendLimits` (library)

Fixed-window cap, ported from the prototype account's `_spend`. Structs `Cap{uint128 perPeriod, uint32 periodSec}` and `Spent{uint64 period, uint192 amount}`. `spend(cap, spentSlot, amount)` reverts `NoCap` (periodSec 0) or `CapExceeded`; `remaining(cap, spentSlot)`. The caller owns the storage and decides who may change a cap.

### `Quorum`

k-of-n approvals (n at most 32), each approval an ML-DSA-87 signature over content plus the member's hash ticket for that proposal index. State: `members[]` (`pkHash`, `ticketRoot`, `treeId`), immutable `k`, `propCount`, `props[id]` (`contentHash`, `eta`, `approvals` bitmap, `cancels` bitmap, `state` 1 pending / 2 executed / 3 cancelled, `postponed`), a reentrancy flag. `DELAY` is 24 hours.

External functions: `propose(content, m, pk, sig)`, `approve(ApprovalIn)`, `cancel(p, m, pk, sig)`, `execute(p, content)`, `memberCount()`, `receive()`, plus public getters. One cancel postpones the proposal once by a full delay; `n - k + 1` distinct cancels kill it. `execute` is callable by anyone, needs `k` approval bits, the delay and an exact content match, sets state before calling out, and refuses any call targeting the quorum itself.

### `Tickets` (library)

`rootOf(treeId, i, x, path)`: Merkle root implied by ticket `x` at index `i`. Leaf `keccak("QDAY/TKT/v1" | chainid | treeId | u64 i | x)`, node `keccak("QDAY/TKN/v1" | chainid | treeId | u8 level | u64 idx | left | right)`. Path is `h * 32` bytes, at most 32 levels (`BadPathLength`). Mirrored by `sdk/tickets.js`.

### `SealedClock` (abstract)

`sealedTime(b)` is the timestamp of the first touch of the contract in a block after `b`; `tick()` is a permissionless touch. Storage: last touched block and `_sealOf[block]`. Included because the prototype's reasoning (stale BFT time after a stall) applies to any deadline measured with `block.timestamp`; nothing in the base uses it yet.

### Test-only (`contracts/test`)

`MockPqcPrecompile`, `PqcHarness`, `PqAuthHarness` (has an open `bind`), `SpendLimitsHarness`, `SealedClockHarness`, `TicketsHarness`. Not for deployment.

## 3. Signed-message format, exactly as implemented

`PqMessage.encode` returns `abi.encodePacked(tag, chainId, verifyingContract, account, actionType, payloadHash, nonce, deadlineBlock)`, 187 bytes, every field fixed width:

| Offset | Size | Field | Type |
|-------:|-----:|-------|------|
| 0 | 11 | domain tag, ASCII `QDAY/MSG/v1` | bytes11 |
| 11 | 32 | chain id | uint256, big endian |
| 43 | 20 | verifying contract (the contract checking the signature) | address |
| 63 | 20 | account (the user the action is for) | address |
| 83 | 32 | action type (application-defined; convention: `keccak256("NAME")`) | bytes32 |
| 115 | 32 | payload hash (hash of the action's arguments; the application defines the preimage) | bytes32 |
| 147 | 32 | nonce | uint256, big endian |
| 179 | 8 | deadline block: valid while `block.number <= deadlineBlock` | uint64, big endian |

The signature is pure ML-DSA-87, empty context, over exactly these bytes. The contract builds the message itself; nothing signed is taken from calldata. `sdk/message.js` `encodeMessage` produces the same bytes; `test/sdk/message.test.js` compares them with the Solidity output for four edge cases plus the on-chain `address(this)` / `block.chainid` path.

The quorum keeps the prototype's separate formats (`abi.encodePacked`): `"QDAY/QPROP/v1" | chainid | quorum | u64 p | contentHash` (propose), `"QDAY/QAPP/v1" | ...` (approve), `"QDAY/QCAN/v1" | ...` (cancel). The ticket for approving proposal `p` is leaf `2p`.

## 4. The precompile stand-in

`contracts/test/MockPqcPrecompile.sol` is installed at `0x...0a01` and `0x...0a02` with `hardhat_setCode` (`sdk/mock.js` `installMocks`).

- `pqcVerify` returns true only if `keccak256(abi.encode(pubkey, signature, message))` was registered with `allowTriple`. `sdk/mock.js` `registerVerified` registers a triple only after `@noble/post-quantum` verified it off chain, and throws otherwise. Every other triple returns false. There is no accept-anything path. The contract cannot verify the lattice mathematics itself; it relies on the off-chain verifier for the exact triple.
- `pqcKeyStatus` answers from a registry filled by `registerKey` (algorithm id and possession flag settable).
- Failure modes via `setMode`: `Empty` (success, zero bytes: mainnet), `ZeroWord`, `Revert`, and three malformed answers `NonBoolWord` (the word 2), `Short31`, `Long64`. They apply to both selectors.
- Cross-selector answers and unknown-selector reverts follow the Diana measurements.
- Mutation check made while building: replacing the triple lookup with `return true` makes 17 of the 93 base and SDK tests fail.
- Gas: the mock does not charge the precompile's own cost, so local gas excludes it.

Prototype stand-ins that were weaker, and are replaced:
- `hardening/contracts/mocks/Mocks.sol:8-25` (`MockPqc`): returns true unless the first signature byte is `0xff`. It verifies nothing; accept-all for practical purposes. `hardening/test/hardening.test.js:22-24` (`mlSign`) re-signs in a loop until the first byte is not `0xff` to satisfy it.
- `bench/contracts/mocks/MockPqc.sol:24`: same rule, reading the byte at the fixed calldata offset `0xac4` (valid only for the exact key and signature lengths). Lines 17 and 25-27: an optional pin of the whole calldata hash, which checks calldata equality but no cryptography. Used from `bench/test/bornpq.test.js:84` and `bench/test/canary.test.js:58`.
- The fail-closed behaviours of `bench/contracts/mocks/MockPqc.sol` (`EmptyPqc`, `ReturnTail`) were sound and are folded into the failure modes above.

## 5. Defects, inconsistencies and doubts found in the prototypes

Nothing here changes the behaviour of what was ported unless listed in section 6.

### Defects (behaviour that is wrong or unsafe)

1. `hardening/contracts/Quorum.sol:37-38`: the constructor does not reject duplicate or zero `pkHash`. One ML-DSA key listed twice fills two seats (each seat still needs its own ticket tree, which the same person can hold), so a "2-of-3" can be satisfied by one signing key. Fixed (section 6).
2. `hardening/contracts/Quorum.sol:50-56` with `Quorum.sol:77` (ticket leaf `2 * p`): any member can call `propose` without limit and without a ticket, and each proposal consumes ticket index `2p` of every member's tree. With the tree height 10 used in the tests there are 512 even indices, so a single rogue member can exhaust all members' approval tickets by spam. Not fixed (needs a product decision, open question 6).
3. `hardening/contracts/mocks/Mocks.sol:8-25` and `bench/contracts/mocks/MockPqc.sol:24`: verify-nothing precompile mocks (section 4). Replaced.
4. `hardening/package.json`: lists no dependencies ("copied from `../bench/node_modules`"); the project cannot be rebuilt from the file. Replaced by a pinned `package.json` and lockfile here.
5. `hardening/contracts/lib/Tickets.sol:11`, `hardening/contracts/Quorum.sol:37`, `hardening/contracts/QdayAccount.sol:281` (`QdayFactory.deploy`): revert strings, against the custom-errors rule. Fixed in the ported files.

### Inconsistencies (code and specification disagree, or two pieces disagree)

6. The specification (the research notes, A.2) lists `cancel` by an ML-DSA signature (`QDAY/ACANCEL/v1`), admin op kinds 5 and 6, `replaceF2`, `freeze()`, `exclusiveUntilBlock`, and a chain-9800 pin for DUAL mode at the factory. `hardening/contracts/QdayAccount.sol` implements none of them (`proposeAdmin`/`confirmAdmin`/`cancelAdminWithTicket` and op kinds 1-4 only; `QdayFactory.deploy` at `QdayAccount.sol:277-285` checks no mode). Not ported (the account was not ported).
7. Two message families: the account signs `"QDAY/ACT/v1" | chainid | account | actionHash` (`QdayAccount.sol:143`), where `actionHash` (`:127-130`) repeats the tag, chain id and account inside; the quorum signs three other tags; admin signs `"QDAY/ADMIN/v1"` (`:219`). `PqMessage` is a single format for the base; the quorum was left as is (section 6).
8. The research notes (A.4) say each member's ticket tree is registered after deployment through an ML-DSA-signed registration and labelled with the quorum address; `Quorum.sol:34-39` takes `ticketRoot` and `treeId` in the constructor, so the quorum address cannot be part of the tree label.
9. Durations use `block.timestamp` in `Quorum.sol:54,88,95` and `QdayAccount.sol:135,183,201,220,228` although `SealedClock` exists precisely because block timestamps can be stale after a stall (note N1). Neither contract uses `SealedClock`; only `HardenedBoard` does.
10. `QdayAccount.sol:105` hard-codes the `Reentrant()` selector `0xed3ba6a6` as a literal. It is correct (checked with ethers), but nothing ties it to the declared error.
11. `QorePQC2.verify` (`hardening/contracts/lib/QorePQC2.sol:17-26`) has only a calldata variant and no `keyOf`; `bench/contracts/lib/QorePQC.sol:35-40` has `keyOf` but no gas floor. The ported library has both.

### Doubts (not shown wrong, worth a decision or a measurement)

12. `QorePQC2.sol:11` `MIN_GAS = 260_000` rests on an upper bound (175,254) derived from the calldata floor, not on a measured precompile cost. The `gasleft()` check also runs before the 7.6 KB `abi.encodeWithSelector`, so what actually reaches the precompile is lower by the encoding cost (the margin is about 80k, so probably fine). Not measured in a transaction.
13. `QdayAccount.sol:183` and `SpendLimits`: fixed windows (`block.timestamp / periodSec`) allow up to twice `perPeriod` across a window boundary.
14. `QdayAccount.sol:164-166`: an ERC-20 `approve` is counted as spend at the approved amount, so two approvals of 500 count as 1,000 although the allowance is not additive. Conservative, but it makes a cap of N unable to re-approve N twice in a window.
15. `QdayAccount.sol:207,209`: `sweep` ignores the result of the token `transfer` and of the native transfer to the vault (by design: a bad token must not block the sweep). A vault that rejects native value leaves the native balance in place with no event.
16. `Quorum.sol:80-89` (`cancel`, eta reset at line 88): a postponement resets `eta` to `now + DELAY` even if `eta` had already passed; it can only extend, never shorten. Approvals are not cleared by a cancel. A member who approved can also cancel.
17. `Quorum.sol:98` (`execute`): content that cannot be ABI-decoded as `QCall[]` can be proposed and approved but never executes. Harmless to funds, but a wasted proposal index (see defect 2).
18. `Tickets.rootOf` accepts any path height from 0 to 32 levels; the tree height is not fixed by the quorum. Domain tags for leaves and nodes differ, so a short path cannot present an inner node as a leaf, but the verifier does not check the height it expects.
19. `QorePQC.registeredKey` reads `pqcKeyStatus`; the registered key is also the key of the EVM account's classical key. Whether an account may sign ML-DSA actions for itself with its registered key, or must bind a separate key by hash, is a product question (open question 2).
20. The reentrancy comment in `QdayAccount.sol:102` says TSTORE/TLOAD were "measured available on Diana by eth_call". Not re-measured here; the ported base does not use transient storage.

## 6. Changes made while porting

| Change | Why |
|--------|-----|
| Merged `QorePQC` (bench) and `QorePQC2` (hardening) into one `QorePQC`: `verify` (calldata), `verifyMemory`, `requireValid`, `registeredKey`, gas floor, constants for both precompile addresses and both selectors | Defect 11; the product needs a key-status helper and memory variants because it will keep keys in storage |
| Selector literals replaced by `bytes4(keccak256("..."))` constants; a test pins them to `0xf52bde0a` and `0x850dfe51` | A literal cannot drift silently |
| The `0xa02` address is written in lowercase | The compiler rejects the mixed-case form `0x...0A02` used in the research notes as an invalid address checksum |
| `PqMessage`: one signed-message format (tag, chain id, verifying contract, account, action type, payload hash, nonce, deadline) | Inconsistency 7. The prototype's account hashed these inside `actionHash`; a flat fixed-width layout is easier to reproduce off chain and to display for signing |
| `PqNonces` from the prototype's `nonceBits` bitmap (`QdayAccount.sol:76,137-141`), keyed by account address instead of one contract per account | The product keeps balances in an internal ledger, not per-user contracts |
| `PqSignedActions`: the prototype's check order (`QdayAccount.sol:134-143`) extracted without the call execution, caps, allowlist, 1271 and submitter logic | Those are product policy; submitter binding was dropped from the message (open question 4) |
| `SpendLimits`: `_spend` (`QdayAccount.sol:179-188`) as a library over caller-owned storage; added `remaining` | Reusable limits logic; same arithmetic |
| `Quorum`: custom errors in place of `require(..., "k")`; constructor rejects zero and duplicate key hashes, and uses `TooManyMembers` / `InvalidThreshold`; NatSpec; `memberCount()` added | Defects 1 and 5 |
| `Tickets`: `require(..., "path")` replaced by `BadPathLength` | Defect 5 |
| `SealedClock`: NatSpec on `tick()` and `sealedTime()`; unchanged logic | Documentation rule |
| Test stand-in replaced by `MockPqcPrecompile` (section 4) | Defect 3 |
| Pinned dependency versions, lockfile, Hardhat config taken from the prototypes (solc-js 0.8.28 from `node_modules`, cancun, optimizer 200) | Defect 4 |

Behaviour kept as in the prototype: verifier rules and error mapping; `v > 1` is `PrecompileUnavailable`; nonce bit layout; check order; `_spend` arithmetic; quorum timing (24 h delay, single postponement, `n - k + 1` kill threshold), message tags, ticket index `2p`; `Tickets` and `SealedClock` logic.

Not ported: `QdayAccount` / `QdayFactory` (per-user account contracts with admin delay, sweep, ERC-1271 approvals; its reusable parts are in `PqNonces`, `PqSignedActions` and `SpendLimits`), `HardenedBoard`, `CtsLib2` and `Envelope` (time-slotted hash signatures and sealed data envelopes; not needed by the base as scoped), the `bench` accounts (`TesseraAccount`, `QuireAccount`, `WotsC`, `LatticeCanary`), and the gas harnesses. They are not part of this repository.

## 7. Open questions at the time of porting

1. Deadline unit. The prototype account uses a block number (`deadlineBlock`); the quorum delays and caps use seconds. `PqMessage` uses a block number because block time can be stale after a stall. A wallet UI may prefer seconds. Which one?
2. Key binding. Should a user's ML-DSA key be (a) the key registered with the chain for their address (`registeredKey`; the user must have registered and proven possession), (b) a key hash the app stores per user (`PqSignedActions._verifyAction`), or both? Who may change the binding, and after what delay?
3. Who submits. Anyone may submit a signed action in the base (the signature authorises). The prototype account also supported a `submitter` field with exclusivity; it was dropped from the message. Is front-running of a signed action by another submitter a concern for the product (the relayer's gas is billed at least 50% of the gas limit on QoreChain, per the notes)?
4. Action types. What is the closed list (withdraw, send, borrow, limit change, key change)? Which of them need ML-DSA, and which stay with the ordinary key under limits? The base only authenticates; limits (`SpendLimits`) are not wired to anything.
5. Limits shape. Fixed windows allow twice the cap across a boundary (doubt 13). Is a rolling window or a per-action cap needed? Who may raise a cap, and does raising need a delay?
6. Quorum ticket index exhaustion (defect 2): cap proposals, require a ticket to propose, or use a different tree for proposals?
7. Quorum membership changes and the emergency path described in the notes (14-day F2-only path) are not implemented. Needed for the product, or only for a treasury?
8. Recovery role and sweep: the prototype's F2 hash-family recovery (sweep to a fixed vault, 72 h freeze) was not ported. Does the product need a recovery role, and what is it allowed to do?
9. Mode on other chains: on mainnet the precompile is inactive, and the wrapper makes every PQ action revert. Should the app refuse to deploy off chain 9800, or ship a withdraw-only fallback?
10. Nonce cancellation: the base cancels by signing a no-op with the same nonce. Does the product want an explicit "invalidate nonce" action?
11. `SealedClock` is ported but unused. Do any product deadlines (auction closes, liquidation windows) need it?
12. Transaction-level behaviour of hedged signatures and the real gas cost of `pqcVerify` inside a transaction are unmeasured (notes D2). The SDK signs hedged by default and offers `deterministic: true`; which should the app use until measured?
