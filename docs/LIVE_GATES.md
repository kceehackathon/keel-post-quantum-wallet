# Live gates: measurements on QoreChain Diana (testnet)

Diana testnet only: Cosmos chain `qorechain-diana`, EVM chain 9800. All measurements were taken on 2026-11-28, Cosmos/EVM heights 10,923,370 to 10,924,660.
Labels: **MEASURED** means a transaction or query was run and the result is quoted. **NOT MEASURED** means it was not run. **INFERRED** means a conclusion drawn from measurements, with the reasoning given.

Each gate has one re-runnable script under `scripts/live/`. Raw results (every hash, code, message and window state) are appended to `scripts/live/results/<gate>.json`. Shared code: `scripts/live/lib/live.mjs` (accounts, REST/RPC with back-off, Cosmos signing via `scripts/lib/qore-cosmos.mjs`, and an LCD `MsgEthereumTx` wrapper that is byte-identical to the RPC's own wrapping of our deploy tx `42EF0B36…D559`) and `scripts/live/lib/compile.mjs`. That second file compiles `scripts/live/contracts/LiveGates.sol` with solc-js 0.8.28 and the Hardhat settings, outside `artifacts/`.

Accounts (testnet, throwaway; secrets only in git-ignored `.env.local` / `.env.live`):

| Name | EVM | qor1 | State |
|---|---|---|---|
| dev | 0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b | qor16cjld0dve8x85xu555s6wtayj8z6fdvmadjsj5 | registered (h 10,923,370). Window closed at the end (h 10,924,660) |
| victim | 0x0502Bff4ff4eBdC548A8De8FD17d794F5fd64108 | qor1q5ptla8lf67u2j9gm68azltefa0avsgg6axmgk | registered (h 10,923,818), never had a window |
| unreg | 0xfEf552DD14e8fCA9C4fc500D756afff2C2f1244D | qor1lm649hg5ar72n38u2qxh26hl7tp0zfzdrsnn0p | funded, never registered |

Contracts deployed for the gates (`scripts/live/deploy-live-contracts.mjs`, `results/deployments.json`). They are test-only and are not part of Keel:

| Contract | Address | Tx | Block | gasUsed | 20-byte 0x…0a01 / 0x…0a02 in runtime code |
|---|---|---|---|---|---|
| LiveCallee "B" | 0x0bbb90563e6ed66f1d21fac23979f451d7e074ed | 0x2bc4da5b…f5bb | 10,924,206 | 110,967 | no / no (no PQC use) |
| LiveCaller "A" | 0xf43e2998ffd0155ce7aacdd4dda350a185f5c9b4 | 0x2dcfd14f…6bd4 | 10,924,208 | 865,636 | **yes / yes** |
| LivePqcHarness | 0xccf90b301d57de1fdc9e6283ce50a83275cf19f7 | 0xad37692c…be9e | 10,924,212 | 772,266 | **yes / yes** |
| TestToken (U3) | 0x1B2D95655CD45671712377dC7EA601f4f6630146 | 0xec8497f5…62ce | 10,923,391 | 948,419 | n/a |

## Summary

| Gate | Result | Status |
|---|---|---|
| W1 fresh register as first tx | Commits: classical-only, with proof of possession (victim: gas 299,281, fee 0.058 QOR) | MEASURED |
| **W2 logged out, nothing moves** | Every EVM tx (transfer, call, create) is refused at admission over both routes (RPC and LCD). Every Cosmos `MsgSend` without the registered key is refused. Nothing is charged and the nonce does not move | **MEASURED: PASS** |
| **W3 wallet key cannot log in or swap the key** | 22 Cosmos attempts (window open, re-register v1/v2, rotate, migrate, 7702 consent), each classical-only and with wrong, foreign or attacker ML-DSA keys: all refused at CheckTx. A sponsored EIP-7702 delegation is refused too. Key and window unchanged, 0 charged | **MEASURED: PASS** |
| W4 scope of a targeted window | Scope applies to the **tx recipient only**. Through A: internal calls to B and the token, pqcKeyStatus, pqcVerify, internal CREATE and internal value transfer all work. Directly: B, the token, creation, a transfer to an unlisted EOA and the precompile are all refused. `max_value` is enforced to the uqor | MEASURED |
| W5 close takes effect immediately | The next block's tx is refused. A tx signed before the close is refused over both routes. A tx signed before the close with a later nonce **executes in the next window** | MEASURED (with caveat) |
| W6 error codes | `pqc` 20, 21, 26, 27, 234, 8 seen. 27 also covers "recipient not listed" and "value over". EVM JSON-RPC gives only -32000 plus text | MEASURED |
| W7 pqcVerify gas in a tx | gasUsed 217.6k–268.1k per verified action. Deterministic and hedged both verify. A tampered signature reverts. Billed = max(used, 50% × gasLimit) | MEASURED |
| W9 max_txs exhaustion and replace | Tx N+1 is refused (`pqc` 27). Opening a new window **replaces** the old one (counters reset, scope replaced) | MEASURED |
| W14 TSTORE/TLOAD in a tx | Works. The slot is clear at the start of the next tx | MEASURED |
| R2 pqcVerify by eth_call, 350–1,024 B | All valid signatures give 1. Tampered or wrong-message give 0. estimateGas 324,670–352,150 | MEASURED |
| R3, W8, W11, W12, W13, W15, W18 | Not run (out of scope, or they need parts not built yet) | NOT MEASURED |

Spend: the dev account went from 49,766,755 to 45,982,452 uqor (−3.784 QOR). Of that, 2.469 QOR is parked in the throwaway accounts (victim 1.869, unreg 0.600). Fees and window costs consumed about 1.32 QOR (MEASURED balances).

---

## W1: fresh account registers as its first tx (MEASURED)

`scripts/live/setup-accounts.mjs`. The victim account was funded by a hybrid `MsgSend` from dev (tx `69068D41…7873`, h 10,923,814, gas 201,171). It then registered with `MsgRegisterPQCKeyV2` as its first tx: classical-only, with proof of possession (tx `B0185FA8…A703`, h 10,923,818, gas 299,281/389,131, fee 58,370 uqor). The REST query afterwards shows `possession_proven: true`, `key_type: hybrid`.
Conclusion: the bootstrap registration works for any fresh account, the same as for the dev account (U1).

## W2: logged out means nothing moves (MEASURED: PASS)

`scripts/live/w2-loggedout-nothing-moves.mjs [--control]`, run twice (results/w2.json). Victim: registered key, no window. Every attempt was signed with the victim's **correct** classical key.

| Attempt | Route | Result |
|---|---|---|
| Plain transfer 0.01 QOR → dev | `eth_sendRawTransaction` | refused: -32000 `account qor1q5pt… has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed on the Cosmos lane with the account's post-quantum key` |
| same signed tx | LCD `MsgEthereumTx` | refused at CheckTx: `pqc` **26**, same text (tx `DD99529A…1110`, not included) |
| Contract call `TestToken.mint` | RPC / LCD | refused / `pqc` 26 (`DFFA5754…2141`) |
| Contract creation (LiveCallee) | RPC / LCD | refused / `pqc` 26 (`4BD9AE4F…C444`) |
| Cosmos `MsgSend` 0.01 QOR, classical-only | LCD | refused: `pqc` **20** `account … has a registered PQC key and must include the hybrid signature extension (hybrid mode: required)` (`026AD4FB…80F0`) |
| `MsgSend`, hybrid with a random ML-DSA key | LCD | refused: `pqc` **21** `PQC signature verification failed` (`0B3C8CAB…11EB`) |
| `MsgSend`, hybrid with the dev account's (registered, different) key | LCD | refused: `pqc` 21 (`FD519DA5…B05E`) |
| CONTROL `MsgSend` 1 uqor with the victim's own key | LCD | committed, h 10,923,955 (`02CEAD36…CBDB`), fee 36,545 uqor |

- Charged: across the refusals the victim's balance and EVM nonce did not change (run 1: 1,941,630 → 1,905,084 uqor, exactly the control's fee plus 1 uqor; nonce 1 → 2 from the control only). MEASURED.
- Unregistered control: an EVM transfer from `unreg` was refused with `account … has no usable registered post-quantum key; the EVM lane requires one, like every other lane`. A classical-only `MsgSend` from `unreg` was refused with `pqc` **8** `account has no PQC key and classical fallback is disabled` (`C1257408…4432`). MEASURED.
- Simulation does not predict admission: `/simulate` accepted the classical-only and wrong-key `MsgSend`s that CheckTx then refused (simulation skips signature checks). Do not use simulation as the check. MEASURED.

Conclusion: with only the ECDSA key and no window, no EVM transfer, call or creation gets in by either route, and no Cosmos send gets in. Nothing is charged.

## W3: the wallet key alone cannot log in or swap the strong key (MEASURED: PASS)

`scripts/live/w3-wallet-key-cannot-login-or-swap-key.mjs` (results/w3.json). The attacker holds the victim's classical key, a fresh ML-DSA key of its own ("attacker key"), and can also produce signatures with the dev account's registered ML-DSA key. Messages are from the chain's PQC module (from `@qorechain/sdk` 0.14.0: RegisterPQCKey, RegisterPQCKeyV2, MigratePQCKey, RotatePQCKey, RegisterKEMKey, RemoveKEMKey, OpenEVMWindow, CloseEVMWindow, AuthorizeEVMDelegation, ClearEVMDelegation, plus governance-only Deprecate/DisableAlgorithm).

| Message | classical-only | hybrid, random key | hybrid, dev's registered key | hybrid, attacker's new key |
|---|---|---|---|---|
| MsgOpenEVMWindow (unscoped) | 20 | 21 | 21 | — |
| MsgOpenEVMWindow (scoped) | 20 | — | — | — |
| MsgRegisterPQCKeyV2 (attacker key + valid PoP) | **234** | 21 | 21 | 21 |
| MsgRegisterPQCKey v1 (attacker key) | 234 | — | — | 21 |
| MsgRotatePQCKey old = registered key (forged old sig) | 20 | 21 | 21 | 21 |
| MsgRotatePQCKey old = attacker-held key, both sigs valid | 20 | 21 (old key) | — | — |
| MsgMigratePQCKey alg 1 / alg 3 | 234 / 234 | 21 / 21 | — | — |
| MsgAuthorizeEVMDelegation (7702 consent) | 20 | 21 | — | — |

All are `pqc` codespace, refused at CheckTx (broadcast), never included, 0 uqor charged. Messages: 20 = `must include the hybrid signature extension`; 21 = `hybrid PQC signature verification failed`; 234 = `account … has a registered PQC key; register and migrate need its hybrid signature`. Example hashes (not included in blocks): `D34EF20F…11F2` (window, classical), `D72B2CC2…729A` (window, dev's key), `05C21BD0…CA27` (re-register), `9DB15A45…6203` (re-register, attacker key), `C3A52586…67A7` (rotate). After every attempt the victim's registered key was byte-identical and there was no window. MEASURED.

Second layer (MEASURED via simulation, which runs the message handlers): rotate fails with `old key signature verification failed: dual signature verification failed` or `old public key does not match registered key`. Re-register fails with `PQC account already registered`. Migrate fails with `no active migration for algorithm dilithium5`. Window and 7702 consent fail with `did not sign this transaction with its post-quantum key`.

Sponsored EIP-7702: dev (live window) sent a type-4 tx carrying an authorization signed by the victim's classical key (delegate = TestToken). It was refused at the RPC: `account qor1q5pt… has not consented to delegating its code to 0x1B2D…; send MsgAuthorizeEVMDelegation, signed with its post-quantum key, first`. The victim's code stayed `0x`. MEASURED.

Conclusion: the classical key cannot open a window, register, rotate or migrate a key, or consent to a 7702 delegation. A valid signature by another registered account's ML-DSA key is rejected like a random one.

## W4: scope of a window with `allowed_targets = [A]` (MEASURED)

`scripts/live/w4-scoped-window-internal-calls.mjs` (results/w4.json). Window opened at h 10,924,397: 900 blocks, 25 txs, `max_value` 3,000,000 uqor, targets `[0xf43e…c9b4]` (A).

| # | Tx | Result | gasUsed | Tx / block |
|---|---|---|---|---|
| 1 | to A → `exec(B, ping())` (internal CALL to an unlisted contract) | admitted, status 1, B.pings 0 → 1 | 74,582 | 0xcf41dd39…691d / 10,924,400 |
| 2 | to A → `exec(TOKEN, mint(A,1))` | admitted, status 1 | 80,264 | 0xc2767847…a2d5 / 10,924,404 |
| 3 | to A → `keyStatus` (STATICCALL 0x…0a02) | admitted, status 1 | 36,280 | 0x6bdf1602…2622 / 10,924,408 |
| 4 | to A → `verify` (STATICCALL 0x…0a01, key in calldata, 400 B) | admitted, status 1 | 247,357 | 0xae99181d…374c / 10,924,411 |
| 5 | to A → `verifyByRef` (0x…0a02 then 0x…0a01) | admitted, status 1 | 220,381 | 0x9dd04ac0…6c9c / 10,924,415 |
| 6 | to A → `deployChild` (internal CREATE) | admitted, status 1 | 112,920 | 0x28873069…a817 / 10,924,418 |
| 7 | to A, value 0.1 QOR → `exec(unlisted EOA, "", 0.1 QOR)` | admitted, status 1, EOA +0.1 QOR | 39,459 | 0x287d4af1…e2d2 / 10,924,421 |
| 8 | direct to B | refused: `the window does not list 0x0Bbb… as an allowed recipient` | — | — |
| 9 | direct to TOKEN | refused: same, for 0x1B2D… | — | — |
| 10 | contract creation | refused: `the window admits listed recipients only, not contract creation` (confirms U4) | — | — |
| 11 | native transfer to an unlisted EOA | refused: does not list 0xfEf5… | — | — |
| 12 | direct to the 0x…0a01 precompile | refused: does not list 0x…0a01 | — | — |
| 13 | to A, value 1,339,189 uqor (half the remaining) | admitted | 21,055 | 0x79fb9928…cf9a / 10,924,442 |
| 14 | to A, value = remaining + 1 uqor | refused: `(remaining: 853 blocks, 17 transactions, 1334314 uqor; this transaction needs 1339190 uqor)` | — | — |
| 15 | to A, value = remaining − gasLimit × maxFee − 1 uqor | admitted; window value left: **1 uqor** | 21,055 | 0x2be31933…3758 / 10,924,449 |

- The RPC text of every refusal ends in `EVM authorisation window exhausted`. Over the LCD the code is `pqc` **27** (measured for a non-listed recipient in W9). Refusals consumed no window txs and no value (the counters only moved on admitted txs). MEASURED.
- Window value consumed per tx = value + gasLimit × maxFeePerGas, rounded up to the uqor. For example, #1 consumed 15,563 uqor at a 162.5 gwei max fee, while the fee actually paid was at 112.5 gwei. MEASURED.

Conclusion: a window listing only Keel's entry contract (KeelAccounts) is enough. Internal calls to other Keel contracts and tokens, and to both PQC precompiles, are not checked. The window gates only what the EOA sends directly. Corollary (INFERRED): a listed contract that offers an arbitrary call (as A does) makes the scope meaningless, so a listed Keel entry point must never expose one.

## W5: closing takes effect immediately (MEASURED, with a caveat)

`scripts/live/w5-close-stops-next-tx.mjs` (results/w5.json). The window was opened at h 10,924,480 and a baseline tx was admitted (`0x590d37c3…bb10`, block 10,924,482). With the nonce at 38, H1 (nonce 39) and H2 (nonce 40) were signed and **held**. The close tx was `41C9B274…9E5E`, committed at h 10,924,485.

| Step | Result |
|---|---|
| Window query after the close | `found: false` |
| Fresh tx, signed now, at EVM height 10,924,486 (next block) | refused: `no open EVM authorisation window` |
| H1 (signed while logged in) via `eth_sendRawTransaction` | refused, same text |
| H1 via the LCD `MsgEthereumTx` | refused: `pqc` 26 (`7D154193…FEC3`) |
| Nonce after the refusals | 39 (unchanged) |
| Re-open a window (`CF73B3E2…449A`, h 10,924,495) | nonce → 40, so H1 is now dead: `nonce too low: next nonce 40, tx nonce 39` |
| **H2 (signed in the earlier session) submitted after re-open** | **admitted, status 1**, block 10,924,497 (`0x5aedf753…8528`) |

Conclusion: logging out stops everything from the next block, whoever submits and by whichever route. Caveat: a signed tx is not bound to the window it was signed in. One signed earlier whose nonce lines up executes in the next window. It gives a thief with the key nothing new (they can sign anything). But a tx the user was tricked into signing while logged out will run when they next log in, if its nonce still matches. Keel's contract-level session check (A3.4) still applies when it executes. Not measured: a tx already in the mempool when the close lands in the same block.

## W6: error codes (MEASURED)

| Code (`pqc` codespace) | Text | Seen in |
|---|---|---|
| 8 | `account has no PQC key and classical fallback is disabled` | Cosmos tx from an unregistered account |
| 20 | `has a registered PQC key and must include the hybrid signature extension` | any classical-only Cosmos tx from a registered account |
| 21 | `hybrid PQC signature verification failed` | hybrid tx signed with anything but the registered key |
| 26 | `has no open EVM authorisation window` (the RPC uses the same path, with the text `has no usable registered post-quantum key`, for unregistered accounts) | EVM tx with no window |
| 27 | `EVM authorisation window exhausted`, with the specific reason in front: `remaining: … 0 transactions`, `does not list 0x… as an allowed recipient`, `admits listed recipients only, not contract creation`, `this transaction needs N uqor` | max_txs used up, recipient not listed, creation in a scoped window, value over |
| 234 | `register and migrate need its hybrid signature` | re-register or migrate from a keyed account |
| (RPC) | `no post-quantum consent for this EIP-7702 delegation` | type-4 tx without consent (LCD code not measured) |

- EVM JSON-RPC returns `code -32000` plus the text only, with no codespace. The SDK classifier would call every 27 "exhausted", including scope and value refusals, so a UI must read the text. Code 28 ("invalid") was not seen.
- Conclusion: the gate expected 26 and 27; both appear. Note that 27 is overloaded.

## W7: real cost of a pqcVerify-checked action inside a tx (MEASURED)

`scripts/live/w7-pqcverify-gas-in-tx.mjs [--open] [--tight]` (results/w7.json). LivePqcHarness uses `contracts/base/QorePQC.sol`. Signatures are by the dev account's registered key. Messages are ASCII of exactly 400 and 1,000 bytes. "inner" is the gas the contract measured around the verify step itself (ABI encoding, STATICCALL, decode; by reference, also the key read). Effective gas price 112.5 gwei. The window was opened at h 10,924,243 (30 txs, 10 QOR).

Run 1, gasLimit = estimate × 1.15 + 10k (the SDK rule):

| msg | sig | key | calldata B | estimateGas | gasLimit | **gasUsed** | inner | tx (block) |
|---|---|---|---|---|---|---|---|---|
| 400 | det | calldata | 7,844 | 407,083 | 478,145 | 286,930 ¹ | 96,265 | 0xb1c8aae9…5861 (10,924,247) |
| 400 | det | by ref | 5,220 | 374,666 | 440,865 | 220,432 ² | 105,554 | 0x08da1c32…6804 (10,924,251) |
| 400 | hedged | calldata | 7,844 | 407,191 | 478,269 | 250,038 | 96,265 | 0x195d9217…809a (10,924,253) |
| 400 | hedged | by ref | 5,220 | 374,486 | 440,658 | 220,329 ² | 105,554 | 0x0d3630fa…f358 (10,924,257) |
| 1000 | det | calldata | 8,452 | 416,829 | 489,353 | 267,760 | 101,648 | 0x3ad82e5d…431b (10,924,262) |
| 1000 | det | by ref | 5,828 | 384,459 | 452,127 | 232,910 | 111,007 | 0x8b529641…1208 (10,924,264) |
| 1000 | hedged | calldata | 8,452 | 417,237 | 489,822 | 265,368 | 101,648 | 0x68e98fa4…3cd9 (10,924,266) |
| 1000 | hedged | by ref | 5,828 | 384,687 | 452,390 | 233,138 | 111,007 | 0x3dcdc599…c434 (10,924,269) |

¹ The first tx to the harness, which pays two zero→non-zero SSTOREs (about +34k). ² Exactly ⌊gasLimit / 2⌋: the billing floor.

Run 2 (`--tight`), gasLimit = estimateGas exactly, hedged:

| msg | key | gasLimit | **gasUsed** | tx (block) |
|---|---|---|---|---|
| 400 | calldata | 407,095 | 252,742 | 0xa3f75dab…c87d (10,924,367) |
| 400 | by ref | 374,450 | **217,594** | 0xc89cdde2…9771 (10,924,370) |
| 1000 | calldata | 417,129 | 268,060 | 0x13310962…fa0e (10,924,373) |
| 1000 | by ref | 384,747 | 233,198 | 0x4e434dd1…94cd (10,924,376) |

Tampered signature (1 bit flipped, 1,000 B, gasLimit 500,000): calldata → status 0, gasUsed 255,575 (`0xe0629196…93f1`, block 10,924,272; eth_call reverts `0x8baa579f` = `QorePQC.InvalidSignature()`). By ref → status 0, gasUsed **250,000** = 50% of the limit (`0x6c78cb8a…cd88`, block 10,924,274; reverts `0x5cd5d233` = `BadSignature()`). A failed check costs about 0.028 QOR.

Findings:
- A real verified action costs **217.6k–268.1k gas** (by reference 217.6k–233.2k; key in calldata 250k–268k). That is inside the A10 estimate of 215k–326k. The verify step itself (inner) is 96k–111k, well under the 175,254 bound A10 assumed. MEASURED.
- Deterministic and hedged signatures both verify inside txs, at the same cost (inner gas identical). MEASURED.
- **Billing floor**: Diana bills max(gasUsed, ⌊gasLimit/2⌋). Measured three times: 220,432 = ⌊440,865/2⌋, 220,329 = ⌊440,658/2⌋, 250,000 = 500,000/2.
- **eth_estimateGas is about 1.6× the real use** for these calls (374k–417k against 218k–268k). Most likely the cause is QorePQC's `MIN_GAS = 260,000` pre-check, which forces the limit up (INFERRED). With the SDK's ×1.15 rule, by-reference actions are billed at the 50% floor rather than at their real use. Setting gasLimit = estimate (already 260k of headroom) bills the real use.
- **The EIP-7623 calldata floor is not active**: the 7,844-byte calldata tx would floor near 21,000 + 10 × (4 × non-zero + zero bytes) ≈ 330k, but used 252,742. MEASURED (gasUsed below the floor).
- Precompile references: the on-chain runtime code of LiveCaller and LivePqcHarness, which keep the addresses in `immutable`s as `IPQCRefs` prescribes, contains both full 20-byte addresses. The base `PqcHarness` and `PqAuthHarness` artifacts (library constants only) contain only `PUSH2 0x0a01/0x0a02`, never the 20-byte form. MEASURED (eth_getCode / artifact bytes). Whether the organiser's checker then shows "Verified": NOT MEASURED (W15/U7).

Conclusion: a pqcVerify-checked action costs 218k–268k gas, about 0.025–0.03 QOR at Diana prices. Set gasLimit to the estimate, not estimate × 1.15, or the 50% floor bills you for gas you did not use.

## W9: max_txs exhaustion and replacing a live window (MEASURED)

`scripts/live/w9-maxtxs-exhaustion-and-replace.mjs` (results/w9.json).

| Step | Result |
|---|---|
| Open X: unscoped, max_txs 2 (h 10,924,510) | live, remaining 2 |
| tx1, tx2 | admitted (`0x685c6b30…0472` block 10,924,513; `0x4f8b64d9…24d0` block 10,924,516). Window now `live: false`, `remaining_txs: 0`, 293 blocks still to expiry |
| tx3 | RPC refused: `(remaining: 293 blocks, 0 transactions, 993174 uqor; this transaction needs 3413 uqor): EVM authorisation window exhausted`. LCD: `pqc` **27** (`37EE969E…7DB4`) |
| Open Y while X is exhausted (h 10,924,523), max_txs 3 | new window: opened 10,924,523, used 0, remaining 3. One tx admitted (`0x9cf2f764…986d`) |
| Open Z while Y is live with 2 txs left (h 10,924,533), max_txs 2, targets [A] | Z **replaced** Y: max_txs 2, used 0, targets [A]. A self-transfer (allowed under Y) was refused: `does not list 0xd625… as an allowed recipient`, LCD `pqc` 27 (`035AF832…41B0`). A tx to A was admitted (`0x1bd71984…2fd5`) |
| Close (h 10,924,545) | `found: false` |

Conclusion: tx N+1 is refused with code 27. A new window always replaces the current one, with fresh counters and scope; it never adds to it. Narrowing the scope therefore takes effect at once.

## W14: TSTORE/TLOAD inside real txs (MEASURED)

In `w7-pqcverify-gas-in-tx.mjs`. Each event below reads (value at start of tx, value read back through an external self-call, value after clearing):
- `tstoreRoundTrip(42)`: event (0, 42, 0), status 1, gas 49,212 (`0xa1ac7995…4f2d`, block 10,924,276)
- `tstoreLeave(77)`: (0, 77, 77), which leaves the slot set at the end of the tx (`0x63e07d4e…99b3`, block 10,924,279)
- the next tx, `tstoreRoundTrip(43)`: start value **0** (`0x18462278…8dfb`, block 10,924,282)

Conclusion: transient storage works inside txs, is visible across internal calls, and is cleared between txs. The ledger's transient flag is safe to use.

## R2: pqcVerify by eth_call over 350–1,024-byte ASCII (MEASURED, read-only)

`scripts/live/r2-pqcverify-cleartext-350-1024.mjs` (results/r2.json), block 10,924,142, direct `eth_call` to 0x…0a01.

| msg bytes | sig | calldata B | valid | tampered sig | wrong message | estimateGas |
|---|---|---|---|---|---|---|
| 350 | det / hedged | 7,780 | 1 / 1 | 0 / 0 | 0 / 0 | 324,670 / 324,790 |
| 512 | det / hedged | 7,940 | 1 / 1 | 0 / 0 | 0 / 0 | 331,190 / 331,310 |
| 700 | det / hedged | 8,132 | 1 / 1 | 0 / 0 | 0 / 0 | 338,780 / 339,080 |
| 1,024 | det / hedged | 8,452 | 1 / 1 | 0 / 0 | 0 / 0 | 352,150 / 351,820 |

Conclusion: ClearText-sized messages up to 1,024 bytes verify, and a bad signature or message returns a clean 0. The real ClearText renderer output was not used, only same-shape ASCII (`scripts/live/lib/messages.mjs`).

## Not measured

- **W8** browser co-sign of the window, **W11** box transfer/convertcoin, **W12** KEM register/seal/open, **W13** faucet amounts, **W15** project page "Verified", **W18** keeper scoped window, **R3** fest token metadata: they need parts not built yet, or were out of scope for this run.
- Classical-only Cosmos messages other than MsgSend and the PQC module messages (authz `MsgExec`, feegrant, staking, IBC transfer). INFERRED refused: code 20 comes from the ante handler ("has a registered PQC key and must include the hybrid signature extension") before any message is routed, and it fired for every message type we tried.
- Standard precompiles (staking, bank, distribution) called through a window.
- A tx already in the mempool when the close lands in the same block.
- The registration race: before a fresh account's registration lands, whoever holds its classical key can register their own ML-DSA key (registration is the one classical-only tx, W1). Not exercised as a race. Keel's onboarding must make registration the account's first tx.
