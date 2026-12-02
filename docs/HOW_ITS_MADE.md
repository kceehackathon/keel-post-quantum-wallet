# How it's made

## The short version (for the "How it's made" field)

Keel starts from one assumption: the key a browser uses every day will leak, or a quantum computer will work it out from public information. So that key, an ordinary ECDSA wallet key, is given only small, capped powers inside a session. Anything that could empty the account needs a second key, ML-DSA-87, a post-quantum signature scheme, and that signature is checked on chain by QoreChain's `pqcVerify` precompile against the key registered with `pqcKeyStatus`.

The base layer came first: a fail-closed Solidity wrapper for the two precompiles (any odd answer reverts, nothing is read as "valid"), bitmap nonces, and a baseline experiment showing that a thief with a standard wallet key takes 6,000 of 6,000 from an ordinary vault and exchange. On top of it, Keel's contract renders the text that gets signed. The Approver, a separate screen that holds the ML-DSA key, fetches that text from the contract, re-renders the same call with its own encoder, and signs only if the two match byte for byte. The text and the signed bytes cannot differ, because the contract verifies the text it renders itself from the call's arguments.

Then we attacked our own rules with a reference model. It found holes the design had claimed were closed: a thief with both keys could take 19,159 instead of the claimed 1,110 by adding the victim's balance as liquidity at a pushed price, and the wallet key could take 5,559 a day under a price crash held over a day instead of 600. Rule changes brought those to at most 1,106.46 and 550.24. Savers had lost 5,853 against a stated maximum of 2,500; after the changes the worst case stays inside the stated figure.

A second, formal review (`docs/FORMAL_SAFETY.md`) then read every storage write for a path that lowers a victim's claim and found counterexamples. The ones fixed: a safe account that never agreed to receive could be named (C1), liquidator mode let a stolen wallet key spend the owner's balance on someone else's debt (C2), the tripwire and `sheetExit` could remove exits (C3), duplicate token symbols could make two signing texts read the same (C5), and the admin quorum and price brake were roles that could block a borrower's exit (C6, C10). The fix for the last group was deletion: no admin, constants only, and `KeelLedger.seal()` ends the deployer's power. The deployment `diana-m4` is that build.

Next came measurements on QoreChain's Diana testnet: logged out, the chain itself refuses every transaction; the wallet key alone cannot open a window or swap the registered key (22 attempts refused, nothing charged); a verified action costs 217.6k to 268.1k gas. Then the whole story ran in a real browser: a new user registered the ML-DSA key from the page, logged in with one approval, was refused a wallet-key withdrawal, approved it in the Approver, and a "Thief view" with only the wallet key took 0.00 of 450.00 once logged out.

QoreChain was awkward in specific ways, and the app is built around them: Cosmos-lane messages signed in the page with a hybrid signature, a 5,000,000-gas cap on gas estimates, a 10,000-block limit on log queries, and a billing floor of half the gas limit.

## The longer version

### The base layer

`contracts/base/QorePQC.sol` wraps the two precompiles: `pqcVerify` at `0x…0a01` and `pqcKeyStatus` at `0x…0a02`. It refuses to call the verifier with less than 260,000 gas left, requires exactly 32 bytes back, and requires the word to be 0 or 1. On mainnet the precompile addresses answer with success and empty data (`docs/BASE.md`), so anything that is not a clean answer reverts, and nothing is ever mapped from "unavailable" to "valid". Tests drive six failure modes through a stand-in precompile that answers true only for signatures verified off chain with real ML-DSA-87 (`accounts.failclosed_all_precompile_modes`). Reads of the real precompile were first made read-only (`docs/DIANA_PROBE.md`): a fresh hedged signature over a 187-byte message verifies, one flipped bit does not, and a never-registered address reports `registered=false`.

The baseline experiment (`test/experiments/baseline-drain.test.js`, `docs/EXPERIMENT_BASELINE.md`) is the "before": four attack paths on a standard token, ERC-4626 vault and constant-product exchange. Two transactions take everything.

### Contract-rendered signing text

A signature over a hash teaches the user nothing, so Keel signs plain ASCII text instead. `KeelAccounts.render(account, call)` builds it: a tag such as `KEEL v1 WITHDRAW`, chain id, the verifying contract, the account, every argument in readable form with full precision, a nonce and a deadline block, at most 1,024 bytes. When the contract verifies a strong-key call it computes `render(account, msg.data)` itself; the Approver asked the same function by `eth_call` before the user signed. The renderer ignores the signature bytes, so the text with and without the signature is identical. A second, independent encoder in TypeScript (`sdk/keel/render.js`) is the Approver's cross-check, and a parity test compares 100,000 random calls byte for byte (`render.parity_100k`, `render.ignores_sig_bytes (ADV)`, `render.tags_unique_per_function (ADV)`). Because the text always names the verifying contract and a tag unique to the function, a text signed for one function cannot verify in another.

### The reference model and the holes it found

`model/` is an integer model that mirrors the contracts' formulas. We pointed worst-case searches at the published bounds, with a price manipulator trading through Keel with many accounts. Two before-and-after pairs, from `docs/MODEL_FINDINGS.md`:

| Hole | Before (original rules) | After (rule change) |
|---|---|---|
| Both keys: the strong key adds the victim's balance as liquidity at a pushed price; the loss was counted nowhere | 19,159 in the first 24 hours (27,298 with the push already held over a day) | at most 1,106.46 (1,600 with a push held over a day). Fix: strong-key adds and swaps now charge their loss against the listing floor and peak to the same 1,000-a-day allowance as sends |
| Wallet key under a price crash held over a day: sends and sells counted at the crashed price | 5,559 a day (a x0.1 crash) | 550.24 a day (at most 600). Fix: non-fUSD value leaving is counted at the highest recent price (the peak since listing) |
| Wallet key borrows 250, then a crash liquidates the victim | 3,931 | 0. Fix: the wallet key cannot borrow or change collateral |
| Savers' loss after an attacker deepens a pool, borrows, drains and crashes it | 5,853 lost against a stated maximum of 2,500 | within the stated figure (1,955 against 2,500 at one day of deepening). Fix: ceilings use a 7-day minimum and grow at most 25% a week |
| Pump-and-borrow | bad debt 4,849 | 0 in all 42 cases |

The old-rule tests stay in the repository as evidence of each hole (`test/model/thief.adv.test.js`, `test/model/credit.adv.test.js`); the new-rule tests are `model.fixed.*`. The same attacks were then rebuilt against the real contracts on a local chain with a manipulating whale: `accounts.thief_m2_wallet_key_31d_*` and `accounts.thief_m2_both_keys_first_24h_*`. One bound did not survive: with a manipulation already held over a day, both keys can take 1,600, not 1,110. We kept that number and published it. The borrower's loss in a held crash is inherent to the design, so it is published as a table (`docs/ECONOMICS.md`).

### Measuring Diana

Ten checks were measured on the real chain on 2026-11-28 (W1 to W7, W9, W14 and R2 in `docs/LIVE_GATES.md`, one script each under `scripts/live/`). The main ones:

- **W2.** Logged out, every EVM transaction (transfer, call, create) is refused at admission by both routes, nothing is charged, and the nonce does not move.
- **W3.** The wallet key alone cannot open a window, re-register, rotate or migrate the key, or consent to a 7702 delegation: 22 attempts, all refused, 0 charged.
- **W4.** A window's scope applies to the transaction recipient only. Internal calls, both precompiles and internal contract creation work, so the window lists only Keel's entry contracts, and a listed entry point must never offer an arbitrary call.
- **W5.** Closing a window takes effect at the next block, but a transaction signed earlier with a later nonce ran after the next opening. The contract's own session check is what binds.
- **W7.** A pqcVerify-checked action costs 217.6k to 268.1k gas; the verify step itself 96k to 111k.
- **W9.** Opening a window replaces the current one.
- **W14.** Transient storage works in transactions and is cleared between them.

The first deployments ran on 2026-11-28 and 2026-11-29 (`diana-m1`, `diana-m1b`, kept as history), with 26 read-back checks on the second; `diana-m1` also ran a smoke test whose refusals are recorded on chain. The current deployment is `diana-m4` (2026-11-30): the full system (accounts, pools, credit), sealed with `KeelLedger.seal()` (`docs/LIVE_DEPLOYMENT.md`).

### The real-browser run

`apps/web/scripts/diana-walkthrough.mjs` drives the built app in a headless Edge against Diana (`docs/LIVE_APP_RUN.md`). The figures after this sentence are from the first run (`diana-m1b`); the current run on `diana-m4` (2026-12-01; 30 steps, with swap, liquidity, the borrow-limit screen, freeze and unfreeze) took 597.8 seconds of machine time. A new user got from an empty browser to a credited, logged-in balance in 66 seconds of machine time; the whole story, with a second user claiming a pay link, took 182.8 seconds, and the same story on two origins 142.3. The run is also where real-chain bugs surfaced, each now with a regression test: the app read every event from the deployment block, which the RPC refuses past 10,000 blocks; Approver-signed calls with the gas limit set to the estimate used 97% to 100% of it; a dropped connection ended the safe-account screen for good; a reloaded deep link was bounced to onboarding.

### What was hard on QoreChain

This is where the chain's real behaviour shaped the code.

1. **Hybrid-signed Cosmos messages from inside a page.** Registering the key (`MsgRegisterPQCKeyV2`, classical-only with a proof of possession) and opening or closing a window (`MsgOpenEVMWindow`, `MsgCloseEVMWindow`) are Cosmos-lane transactions. A window needs a hybrid signature: sign bytes `"qorechain-pqc-hybrid-v2" || length-prefixed chain id, body and auth info`, the ML-DSA-87 signature carried in the transaction body's extension field 1023, and the ECDSA key then signing over the body that includes it. QoreX refuses these message types from a dApp and MetaMask cannot sign them (`docs/DEPLOY_RUNBOOK.md` section 3), so the page builds and signs them itself with a browser-safe encoder, checked byte for byte against the official `@qorechain/sdk` 0.14.0 (`session.inpage_encoder_equals_official_sdk (D73)`). The chain's REST endpoint sends no CORS headers, so the page reaches it through a same-origin `/lcd` rewrite. Opening a window advances the account's nonce, because the Cosmos sequence is the EVM nonce; the client rereads it after every window transaction (`session.nonce_reread_after_window_tx (ADV: the nonce trap)`).
2. **A 5,000,000-gas cap on `eth_call` and `eth_estimateGas`.** `KeelAccounts` needs 5,255,159 gas to create. The public endpoint cannot estimate it, so the deploy script sends that one transaction with an explicit 7,000,000 limit, which costs nothing extra because of the billing floor. The same cap would make any user action above 5M unestimable; the largest measured action estimates at 480,978.
3. **A 10,000-block limit on `eth_getLogs`.** About four hours of Diana blocks. The app's activity lists would have failed four hours after any deployment. The SDK now reads in spans of 9,000 blocks and remembers what it has read (`unit.logs_span_at_most_10000_blocks`, `unit.logs_failed_span_is_not_skipped`).
4. **The billing floor.** Diana bills the larger of gas used and half the gas limit, so a limit far above the need is paid for, and a refused transaction costs half its limit (two refusals with limit 120,000 each billed 60,000). `eth_estimateGas` was about 1.6 times the real use for the first test contract, so the first rule was "limit equals estimate". On real Keel calls that left no headroom (97% to 100% used), so Approver-signed calls now use the estimate times 1.10 and everyday calls times 1.15 (`client.gas_policy_per_call (strong = estimate x 1.10, everyday = estimate x 1.15, overridable)`). No measured call fell under the floor.
5. **A window gates only the transaction's recipient, and charges its maximum fee.** The window's value cap counts gas limit times the maximum fee, not the fee paid, so the design's "200 transactions, 5 QOR" was impossible; the default is 120 transactions and 12 QOR. A window with targets refuses contract creation, so deployment runs in an unscoped window first.
6. **State overrides empty the precompiles.** Any `eth_call` with a state override makes `0x…0a01` answer with nothing, so the deployment dry run checks the known-answer vector without overrides, and nothing in the app uses one.
7. **Simulation does not predict admission.** It accepts transactions the chain then refuses (it skips signature checks), and the refusal code 27 covers four different reasons. The page reads the text of the error.
8. **The precompile address must be in the bytecode in full.** Solidity's short form (`PUSH2 0x0a01`) may not match the organisers' check (other teams' contracts that use it show "Declared", not "Verified": `docs/DEPLOY_RUNBOOK.md` section 5), so every contract that calls a precompile holds both full 20-byte addresses in `immutable` values (`contracts/app/interfaces/IPQCRefs.sol`). Whether the check then shows "Verified" was not measured.

### What is not done

Borrowing, repaying, interest and liquidation are deployed in `diana-m4` but were not exercised on the chain (a raise of the borrow limit waits 48 hours; only the request and its cancellation ran). Guardians and key adoption are not built (README status table). After our own formal review (`docs/FORMAL_SAFETY.md`) we deleted the admin quorum, the price brake, the tripwire and liquidator mode, so nothing can pause the system or change a parameter, and a wrong parameter cannot be corrected either. The bounds for borrowing come from a model and local tests.
