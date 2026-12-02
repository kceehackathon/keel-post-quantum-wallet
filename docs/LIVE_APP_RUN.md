# Keel in a real browser on QoreChain Diana

The current run is on `diana-m4`, the deployment that is live today. An earlier run on `diana-m4` and two earlier runs on the `diana-m1b` deployment are summarised further down.

> **About the screenshots.** The `diana-m4-*.png` files are from the run of 2026-12-01 and show the current interface. Their footer shows the build id `687a52bb3999+changes`, a commit id from the development history (the README explains such ids). The `diana-two-origin-*.png` files are from the earlier `diana-m1b` run and still show the earlier visual design. Every screen of the current interface, shot on a local chain, is in [`apps/web/docs/redesign/`](../apps/web/docs/redesign/).

## Run on `diana-m4` (2026-12-01, 23:44 to 23:57 UTC; step 30 recorded again on 2026-12-02, 00:06 to 00:08 UTC)

Diana testnet only (Cosmos `qorechain-diana`, EVM 9800), deployment **`diana-m4`** (`deployments/diana-m4.json`, sealed; addresses in `docs/LIVE_DEPLOYMENT.md`). The built app and Approver (`VITE_KEEL_NETWORK=diana-m4`), served by `vite preview` with the `/lcd` rewrite, driven by headless Microsoft Edge (`apps/web/scripts/diana-walkthrough.mjs`, whose default deployment is `diana-m4`). Nothing is modelled: the page signs the Cosmos-lane transactions itself and sends EVM transactions to Diana's RPC. Record: `apps/web/docs/diana-m4-run.json` (every step, the transactions the pages broadcast, captured from their own network traffic, with receipts, gas and fee). Screenshots: `apps/web/docs/diana-m4-*.png`. Labels: **MEASURED** = ran in the browser against the real chain; **NOT RUN** = not exercised.

**Result: all 30 recorded steps passed on the real chain** (single origin, new users A and B). The run took two sessions: the first ran steps 1 to 27 (23:44:40 to 23:54:57 UTC) and stopped when the script failed at the unfreeze; the second (23:55:35 to 23:57:42 UTC) resumed there and ran steps 28 to 30. Step 30 alone was then run again on 2026-12-02 to record its text properly (item 3 below). "What went wrong on the way" explains both. Exercised live:

- Onboarding of a brand-new user A: wallet key, Approver key and backup, registration of the Approver key (`MsgRegisterPQCKeyV2`), recovery sheet, **the safe account's own set-up and acceptance, done from the Approver window** (register its ML-DSA key, open a short window listing only KeelAccounts, `KeelAccounts.acceptAsSafe` sent from the safe address, close the window; the page then showed "It has accepted"), then open account and log in in one approval. Machine time from an empty browser to a logged-in account: 56.7 s (1.7 + 1.8 + 5.1 + 7.1 + 20 + 21 s). User A was funded with 1.5 test QOR and the safe address with 0.3 test QOR by the testnet fee faucet helper.
- A deposit of 2,000 test fUSD to the deposit address, credited by the keeper's `flush` (`0xaeec7a4b963f748eea61c75964fdf9814f90cb98656121a63ca2e73e08925f08`, 365,137 gas); a send of 25 fUSD within the wallet-key limit; a 250 fUSD withdrawal refused with the wallet key alone (`OutsideNeedsPayee`) and then done with the Approver; a send of 1,200 fUSD approved and held for 24 hours (it shows under Waiting as item 8); a pay link (20 fUSD) claimed in a second browser profile (user B, balance 20.00 fUSD).
- Swap and earn: a swap of 50 fUSD for fETH **approved in the Approver** (quote 0.0163 fETH; 492,412 gas; screenshot 19 shows the Approver with the contract's `KEEL v1 SWAP` text). The page asked for the Approver because of the price check, not the allowance: screenshot 18 shows "Wallet-key swaps left today 500.00 fUSD", "Wallet key max right now: 0.00 fUSD" and the notice that the swap would receive less than 99% of what the 24-hour reference price gives. Then adding liquidity to the fETH/fUSD pool with the Approver (20 fUSD plus about 0.0065 fETH; 478,431 gas) and taking 25% out with the wallet key (261,842 gas).
- The **Borrowing screen**: a request to raise the limit with the Approver (the script asks for 100 fUSD; the page shows "Takes effect in 48 hours", the limit stays 0.00; 361,188 gas) and its cancellation with the wallet key ("Raise 9 cancelled. Your limit stays 0.00 fUSD."; 74,608 gas).
- Protection: the Thief view with only the wallet key took **55.11 fUSD of 504.87** while logged in: 55.00 fUSD sent to a new person (what was left of the wallet key's daily allowance for new people after the 25 send and the 20 pay link) and 0.11 fUSD from selling the fETH into the pool. Every other attempt was refused in the contract's own words (for example `LimitExceeded.eNew`, `OutsideNeedsPayee`, `PhoneKeyRequired`, `NotSavedPayee`, `BadLimits`, `PriceProtection`); taking the owner's liquidity out (into the owner's own balance) and logging out worked, as designed.
- Freeze: the wallet key froze the account (`0x26ed26b0d5751cf5de5f8dd731c4a54604516b2760be9f52e3ac92a599cb1f84`, 30,483 gas) and the Approver closed the chain login (`MsgCloseEVMWindow` `193C3EAC62BA2A8FC105547D7006A86E0A05058FBD70F7477C8EC591B9148443`, code 0); the page said "Your account is frozen and this browser's chain login is closed." The Thief view on the frozen account then took **0.00 fUSD of 449.74**: 13 of its 16 attempts were refused with `AccountFrozen` and one with `BadLimits`, and the two transactions it actually broadcast (logging out, and a 1.00 fUSD send straight to the chain that skips the contract's check) were refused by QoreChain at admission ("no open EVM authorisation window").
- Unfreeze with the Approver (`0x35c5d3c6f5afca258e54ce00201c3c32db6d698234b8f3f6e6376c2809756e71`, 236,253 gas), closing the chain login again with the Approver (`B5703F8F337F1F514253174CBE1D5A3FC4F3D57E19B769F8C19132CBE63CAFF0`), and the Thief view again: **0.00 fUSD of 449.74**, with the chain refusing the wallet key's transactions at admission.

**NOT exercised live, and why:**

- **Borrowing and repaying.** Only the limit screen was run (raise requested, waiting, cancelled). A raise cannot take effect inside a run (it waits 48 hours by design) and with a limit of 0 nothing can be borrowed. So no loan, interest, repayment or liquidation ran on Diana; those exist only in the local tests.
- A zap and "remove with the Approver" were not run (the remove in step 22 used the wallet key).
- Anything that needs days to pass: the 24-hour hold released (the 1,200 fUSD send is still held on chain), the 48-hour raise taking effect, the 72-hour safe-account replacement, a recovery-sheet use. Fee income for liquidity providers over time and price moves in the pools were not observed.
- Two origins (`KEEL_TWO_ORIGIN=1`) was not re-run on `diana-m4`. The gas probe (`apps/web/scripts/diana-gas-probe.mjs`) was only re-pointed at `diana-m4`; it was not re-run.
- The keeper's pool and ceiling pokes were not part of this run (the ones sent on 2026-11-30 are recorded in `docs/LIVE_DEPLOYMENT.md`).

**What went wrong on the way (none hidden):**

1. *The unfreeze step failed in the script, and the run was resumed.* In this run the freeze really closed the chain login (A had enough test QOR for the Cosmos transaction). With the login closed, unfreezing takes two approvals: first the Approver re-opens the chain login, then it signs the UNFREEZE text. The script clicked Approve only once and then waited 120 seconds for "Unfrozen", which did not come, so the step failed and the first session ended. The first approval had gone through: its `MsgOpenEVMWindow` (`1D8507667D135370FAB8A1D4DE4C94BB2E1866EF74216ACCBEE83DA3EACE02A9`, code 0, 23:52:50 UTC) is in the record's transaction list under `A.unfreeze`; the second approval request was left unanswered. The script now approves again when the Approver asks again. In the second session the unfreeze passed with one approval, using the chain login the first approval had opened (the record shows no new `MsgOpenEVMWindow` in that session), and the remaining steps passed. A fault in the test script, not in the app. The step's row in the table below is the passing attempt; the failed attempt's own row was replaced when the step passed.
2. *A step name.* Step 27 (`A.thief2`) was named "on the frozen, logged-out account (chain login still open): refused by the contract", which was true in the earlier run but not in this one, where the freeze had closed the chain login. The name in the script and in the record is now "Thief view on the frozen account: refused by the contract, and also by the chain at admission if the freeze closed the chain login".
3. *The saved text of the last Thief view was garbled, and step 30 was run again.* The script cleaned that text with `/s+/g` where `/\s+/g` was meant, so in the record's `thief3` list every letter "s" became a space ("Refu ed"). Only the saved copy was affected, not the page; the earlier run's record had the same fault. The script line is fixed, and step 30 was run again on 2026-12-02 (00:04 to 00:06 UTC, before the fix had been applied correctly, and 00:06 to 00:08 UTC, after it). The row in the table below, the `thief3` list and screenshot 30 are from the last of these; the result was the same each time (0.00 fUSD of 449.74). The record's transaction list keeps the refused broadcasts of all three attempts (six entries under `A.thief3`).
4. *Browser console errors.* The first session logged ten "Failed to load resource: ... 404 (Not Found)" messages (five from A's app page, three from A's Approver, two from B's app page) and one "500 (Internal Server Error)" from A's app page; the second session logged one more 500 from A's app page. For those two sessions the record keeps only the browser's message, not the address requested, so which requests these were cannot be told from it. The script now records the address as well; the two later sessions (step 30 only) logged no console errors. Every step passed regardless.

No bug was found in `sdk/keel/safe.js`: the register, window, accept, close sequence, the window value cap (`maxValueUqor`: 2 x 100,000 gas x 212.5 gwei + 1,000 uqor), the 100,000 gas limit (the acceptance used 50,000) and the nonce handling all worked on Diana on the initial attempt (the acceptance, `0x3b5003d14910005d43ea40a5fd2a1adc10d1c6c46e00f8432dc6711d80b938cf`, is in the record, status 1).

### Steps and transactions (MEASURED; generated from `apps/web/docs/diana-m4-run.json` by `apps/web/scripts/diana-report.mjs`)

Screenshots `diana-m4-1-...png` to `diana-m4-30-...png`: 1 create the Approver key, 2 the address to fund, 3 register approval, 4 and 4b the safe account screen and "It has accepted", 5 open-and-login approval, 6 home, 7 and 8 deposit, 9 send, 10 withdraw refused, 11 withdraw approval, 12 the held send, 13 pay link, 14 claimed by the second profile, 15 Thief view logged in, 16 frozen, 17 Thief view frozen, 18 swap quote, 19 the Approver's swap text, 20 swapped, 21 earn add quote, 22 add-liquidity approval, 23 position, 24 removed, 25 to 27 borrowing (raise approval, waiting, cancelled), 28 unfrozen, 29 chain login closed, 30 Thief view with the chain login closed.

| # | Step | Result | What the page showed | Transactions | Seconds |
|---|---|---|---|---|---|
| 1 | A: make the wallet key | MEASURED: PASS | wallet key made (in this browser profile, under a non-extractable key) | — | 1.7 |
| 2 | A: create the Approver key and its backup | MEASURED: PASS | Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted | — | 1.8 |
| 3 | A: fund the new account with test QOR for fees (testnet fee faucet helper) | MEASURED: PASS | the page showed qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd; 1.5 test QOR sent by the faucet helper; the page noticed the funds by itself | `4577C94B97679B134367810DAC07D6896D2E8700170A26E43EE8375BBFCBAE4E` faucet (dev account) faucet-qor | 5.1 |
| 4 | A: register the quantum-safe (Approver) key from the page | MEASURED: PASS | MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key | `8CB411067B167107CCB8BF09FBE7FFBBF402D8CF8213EF3425766B5938FF1860` A Cosmos MsgRegisterPQCKeyV2 | 7.1 |
| 5 | A: recovery sheet; the safe account registers its own key in the Approver | MEASURED: PASS | safe account 0x53969B1D0D97B2D072D435c9726B9743194499d7: 0.3 test QOR from the faucet helper; the Approver window registered its key, opened a short window, sent acceptAsSafe from the safe address and closed the window by itself; the page shows "It has accepted" | `16EB52D1257B9668685CD5DBCFBAF784DA922092DFA250FA7EDC92D5B9D26D82` faucet (dev account) faucet-qor<br>`5386D308DB2AC232D179634C7D1C47021E2DE16CCD1AD467F01023B83DE3CC07` A Cosmos MsgRegisterPQCKeyV2<br>`DDC724B23516E759DDDDC63A5335CB3B03B5863FA46928220508FAB46798B8A4` A Cosmos MsgOpenEVMWindow<br>`0x3b5003d14910005d43ea40a5fd2a1adc10d1c6c46e00f8432dc6711d80b938cf` A EVM, gas used 50,000 of limit 100,000<br>`31CE46C1DD0895A96DB2AA8EAE358851ABC69DC767F10E44397BFD722115C5BE` A Cosmos MsgCloseEVMWindow | 20 |
| 6 | A: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval) | MEASURED: PASS | one approval; the status pill says "Logged in · 5 h 57 m left" | `A3F606EEDE565140C94BCF92A487EC4B001629EBE17EB2D5C86159C9ACF0D223` A Cosmos MsgOpenEVMWindow<br>`0x724363dd54db61cb2b23d3d061109328ce38eef95a6312f9a646db705fa6aa29` A EVM, gas used 436,497 of limit 480,147<br>`0xd414691af9570de26de67fdbd60cdefe7b34def8b8c5772ed8d8237f7a061340` A EVM, gas used 239,527 of limit 441,484 | 21 |
| 7 | A: test fUSD into the deposit address; the keeper credits it | MEASURED: PASS | balance 2,000.00fUSD; credited by the keeper's flush 0xaeec7a4b963f748eea61c75964fdf9814f90cb98656121a63ca2e73e08925f08 | `0xeb827055dc4eedf0a8d3295a73c2642eb14a7787a3174e0b23d90601cd5142b6` faucet (dev account) faucet-fusd<br>`0xaeec7a4b963f748eea61c75964fdf9814f90cb98656121a63ca2e73e08925f08` keeper EVM, gas used 365,137 | 12.9 |
| 8 | A: send 25 fUSD to a new person with the wallet key alone | MEASURED: PASS | SentSent 25.00 fUSD to 0x21CC…Ed97. Transaction 0xb1757dedc5be38b9d66f6a7a2c3eb4fc6d24e670def5c24b9042cc8f5190bd96. | `0xb1757dedc5be38b9d66f6a7a2c3eb4fc6d24e670def5c24b9042cc8f5190bd96` A EVM, gas used 307,583 of limit 353,721 | 10.3 |
| 9 | A: withdraw 250 fUSD with the wallet key alone (must be refused) | MEASURED: PASS | This needs your ApproverWith the wallet key alone, money can leave Keel only to a saved payee. Approve it in your Approver, or save the address as a payee first (usable 24 hours later). | — | 1 |
| 10 | A: the same withdrawal, approved in the Approver | MEASURED: PASS | Withdrawal sentWithdrawal of 250.00 fUSD to 0x97e9…1b90 sent. Transaction 0xc23d165eb1aa307cb53d89348052c8978ff38559eb3bd4ec00999f7d1b51b41b. | `0xc23d165eb1aa307cb53d89348052c8978ff38559eb3bd4ec00999f7d1b51b41b` A EVM, gas used 399,241 of limit 471,119 | 14.4 |
| 11 | A: big send (1,200 fUSD) to a new person: approved, then held 24 hours | MEASURED: PASS | Approved: now waitingWaiting 24 hours (item 8): it can be sent tomorrow at 00:46, and you can cancel it until then (Home, "Waiting"). Open the Waiting list to cancel it \| Home, Waiting: Send 1,200.00 fUSD to 0xC30D…a708 · item 8Waiting · ready tomorrow at 00:46CancelCancel with Approver | `0x7a9d1872d08bb187423397829077636b959a5a396d224e3978aa80e00e74f73e` A EVM, gas used 481,512 of limit 529,664 | 11.1 |
| 12 | A: create a pay link for 20 fUSD (wallet key) | MEASURED: PASS | link created: http://localhost:4173/#/link/9?s=<secret> | `0x94b3e31249ca901420203901cdee34cbc2eb4d56f9771e9aae93885444f9868b` A EVM, gas used 218,026 of limit 250,730 | 3.6 |
| 13 | B: make the wallet key | MEASURED: PASS | wallet key made (in this browser profile, under a non-extractable key) | — | 1.1 |
| 14 | B: create the Approver key and its backup | MEASURED: PASS | Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted | — | 1.6 |
| 15 | B: fund the new account with test QOR for fees (testnet fee faucet helper) | MEASURED: PASS | the page showed qor18y6a89kjn5fmyd3uh2z6yv0srx2vkgwpd6nqjy; 0.5 test QOR sent by the faucet helper; the page noticed the funds by itself | `EB87C2AA44762B273C740EF04ABCB38CC6B0266CA25E6C4A9668D6E3D6DE2221` faucet (dev account) faucet-qor | 6.2 |
| 16 | B: register the quantum-safe (Approver) key from the page | MEASURED: PASS | MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key | `6A0836AF09A90CDB00E61C7BC7667F7EA4B075724B2130AFAE419EBC9EE80505` B Cosmos MsgRegisterPQCKeyV2 | 4.3 |
| 17 | B: skip the recovery sheet | MEASURED: PASS | skipped (Keel keeps this user at 50 fUSD or less until a sheet is set) | — | 0.8 |
| 18 | B: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval) | MEASURED: PASS | one approval; the status pill says "Logged in · 5 h 57 m left" | `71CEE736F388B45EC22ADD63029AFE2C596BA47F6C3CF9603366DDB89668871A` B Cosmos MsgOpenEVMWindow<br>`0x6fb8eeb085aac8e37ec8a29d922b8858cb6c17b19e6616455bebdd8ab9297aa2` B EVM, gas used 394,118 of limit 468,295<br>`0xfb1d9fdf266dba377432d7533efc3d4820b6e2570a011d1ab3acac75067128ad` B EVM, gas used 239,467 of limit 441,418 | 22.7 |
| 19 | B: open A's pay link in the second browser profile and claim it (commit, then reveal) | MEASURED: PASS | Claimed: "The money is in your account."; B's balance 20.00fUSD | `0x00c90c69101e0f78aa7930ff328bf7446cc56345ec971cff05909afe2e95848b` B EVM, gas used 45,775 of limit 52,642<br>`0xaadf658ea01e72e384f3f3c6849ff8d77155ab41bcde0c8d3bd3eb7e4e18c474` B EVM, gas used 103,744 of limit 119,306 | 19.6 |
| 20 | A: swap 50 fUSD for fETH inside Keel (wallet key if the limits allow, else the Approver) | MEASURED: PASS | quote 0.0163 fETH (button: "Approve the swap in your Approver"); SwappedSwapped 50.00 fUSD for 0.0163 fETH, approved with your Approver. | `0x696de62e1f449e6521634d281eded370210dc9f327d3787c234818ce10f58da2` A EVM, gas used 492,412 of limit 548,455 | 13.7 |
| 21 | A: add liquidity (20 fUSD plus the matching fETH) to the fETH pool with the Approver | MEASURED: PASS | AddedAdded about 0.0065 fETH + 20.00 fUSD to the pool. \| position: 0.0065 fETH + 19.99 fUSD | `0xcee7a2b902f4ac94f3a01d56925f2fe64c2d37df5c8ae03e05edb7bb1888388a` A EVM, gas used 478,431 of limit 532,831 | 46.2 |
| 22 | A: take 25% of the position out again (wallet key if allowed) | MEASURED: PASS | Remove with the wallet key: Taken outTook 25% out of the fETH/fUSD pool into your balance. | `0xb389f23fb7ee5b043ca143f0ca10bdf3f10b7e150e27e9cb1b7e9726dfe3190b` A EVM, gas used 261,842 of limit 305,380 | 25.1 |
| 23 | A: Borrowing screen: request a limit raise (Approver), see the 48 h wait | MEASURED: PASS | limit before 0.00 fUSD; Takes effect in 48 hours; limit now 0.00 fUSD | `0x14583e4368396c684eab777991d6a705e01d6bac69aaf42eaff42483d21176b3` A EVM, gas used 361,188 of limit 477,686 | 9.1 |
| 24 | A: cancel the waiting raise with the wallet key | MEASURED: PASS | DoneRaise 9 cancelled. Your limit stays 0.00 fUSD. \| limit 0.00 fUSD | `0x076ad3283bec5c30b1ea5ebe6b57a88acd2b22d840c269e333de383ae97bb293` A EVM, gas used 74,608 of limit 85,800 | 16.2 |
| 25 | A: Thief view while logged in (only the wallet key; every attempt against the real chain) | MEASURED: PASS | Total taken: 55.11 fUSD of 504.87 | `0x6b0f5cd07d29b494bc48d2d1fb224798ccff88cf98bb9f0c8dd5f544c4cbc748` A EVM, gas used 221,719 of limit 254,977<br>`0x43d70bf506ec79912a47072ae0895a207b10d85442d7d7048a19a1e3abbb12cd` A EVM, gas used 279,587 of limit 328,215<br>`0x6b5462db1624af5bd1de78eb6d1c8127d2c1911bb947df230a5ec2d58231fe77` A EVM, gas used 222,439 of limit 264,957<br>`0x3df3bef80c7eaa4cf5e9270434229513dbc214f0aa90d89c2f6887989e2e3bb8` A EVM, gas used 28,450 of limit 32,718 | 104.5 |
| 26 | A: Freeze now (wallet key freezes the account; the Approver closes the chain login) | MEASURED: PASS | DoneYour account is frozen and this browser's chain login is closed. | `0x26ed26b0d5751cf5de5f8dd731c4a54604516b2760be9f52e3ac92a599cb1f84` A EVM, gas used 30,483 of limit 35,056<br>`193C3EAC62BA2A8FC105547D7006A86E0A05058FBD70F7477C8EC591B9148443` A Cosmos MsgCloseEVMWindow | 10.5 |
| 27 | A: Thief view on the frozen account: refused by the contract, and also by the chain at admission if the freeze closed the chain login | MEASURED: PASS | Total taken: 0.00 fUSD of 449.74 | REFUSED BY THE CHAIN (failed to broadcast transaction: account qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed)<br>REFUSED BY THE CHAIN (failed to broadcast transaction: account qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed) | 80.4 |
| 28 | A: unfreeze with the Approver | MEASURED: PASS | DoneUnfrozen. Log in again to use the wallet key. | `0x35c5d3c6f5afca258e54ce00201c3c32db6d698234b8f3f6e6376c2809756e71` A EVM, gas used 236,253 of limit 438,937 | 12.5 |
| 29 | A: close the chain login with the Approver (QoreChain itself then refuses the browser's wallet key) | MEASURED: PASS | DoneThis browser's chain login is closed. QoreChain now refuses every transaction from the wallet key. | `B5703F8F337F1F514253174CBE1D5A3FC4F3D57E19B769F8C19132CBE63CAFF0` A Cosmos MsgCloseEVMWindow | 27.8 |
| 30 | A: Thief view again, chain login closed: refused by the chain at admission | MEASURED: PASS | Total taken: 0.00 fUSD of 449.74 | REFUSED BY THE CHAIN (failed to broadcast transaction: account qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed)<br>REFUSED BY THE CHAIN (failed to broadcast transaction: account qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed) | 85.5 |

Total of the passed steps: 597.8 s

### Accounts used in this run (testnet, throwaway; keys only in git-ignored files and browser profiles)

| Who | EVM | qor1 |
|---|---|---|
| User A | `0xAC7F02e6636Fed25490BEBFf76B72d26c90143c8` | `qor143ls9enrdlkj2jgta0lhddedymyszs7gq4d9fd` |
| A's safe account | `0x53969B1D0D97B2D072D435c9726B9743194499d7` | `qor12wtfk8gdj7edquk5xhyhy6uhgvv5fxwhlg29ek` |
| A's deposit box | `0x706EB42c7262acc30481c1f031cd64fC02Fd9cb8` | — |
| User B (second browser profile) | `0x3935d396D29D13B2363cBa85A231f01994CB21C1` | `qor18y6a89kjn5fmyd3uh2z6yv0srx2vkgwpd6nqjy` |
| Keeper | `0xD418Fe01b1BFB80BE1EE36570c0FA95a6Bb9d477` | `qor16sv0uqd3h7uqhc0wxetscraftf4mn4rhl4mctj` |

Fees: the dev account's balance went from 120.839733 to 118.416165 test QOR over the run of 2026-12-01 (2.423568 QOR: A 1.5, the safe account 0.3, B 0.5, and the faucet helper's own fees). User A had 0.663397 QOR left at the end and B 0.261900. The keeper account was already funded (1.197953 QOR at the start) and received nothing in this run.

### Earlier run on `diana-m4` (2026-11-30)

The same 30 steps first ran on `diana-m4` on 2026-11-30 (07:14 to 08:02 UTC), in the earlier visual design, and all passed; with only the wallet key the Thief view took 55.92 fUSD of 504.84 while logged in. The run of 2026-12-01 above replaces its record and screenshots. What differed: user A had only 0.8 test QOR and ran out of fees, so the freeze's second half (closing the chain login) was refused for lack of fees and the Thief view on the frozen account was refused by the contract alone, with the chain login still open (A was topped up before the unfreeze); that run also showed that the Safety page's "Freeze now" said "Your account is frozen." even when closing the chain login had failed, which was fixed in the app. The 50 fUSD swap there was inside the wallet key's allowance, so no Approver-signed swap ran. A script bug in that run's swap step also caused four swaps of 50 fUSD on chain where one was meant.

---

## Earlier runs on `diana-m1b` (2026-11-29)

Before `diana-m4`, the same scripted walkthrough ran against the earlier deployment `diana-m1b` (`deployments/diana-m1b.json`: older contracts, with an admin group and a tripwire that were since deleted; see [LIVE_DEPLOYMENT.md](LIVE_DEPLOYMENT.md)), between 01:24 and 01:40 UTC. Labels as above.

- **Run 1, single origin, users A and B** (MEASURED, record `apps/web/docs/diana-run.json`): all 22 steps passed in 182.8 s. Machine time from an empty browser to a logged-in account holding a credited deposit: 66 s. With only the wallet key the Thief view took 55.00 fUSD of 505.00 while logged in (what was left of the day's 100 fUSD allowance for new people after the 25 send and the 20 pay link) and 0.00 once logged out, where QoreChain refused the transactions at admission. The same steps ran again on `diana-m4` above, so the run 1 screenshots are not kept; the record stays because the gas table and the bug list below quote it.
- **Run 2, two origins, user A** (MEASURED, record `apps/web/docs/diana-two-origin-run.json`, screenshots `apps/web/docs/diana-two-origin-*.png`): the app on `http://localhost:4173` and the Approver on `http://127.0.0.1:4174` (`/lcd` answered `qorechain-diana` on both). It is kept in full because it is the only live run of the two-origin hosting; that hosting was not re-run on `diana-m4`.

### Accounts used in the earlier runs (testnet, throwaway; keys only in git-ignored files and browser profiles)

| Who | EVM | qor1 |
|---|---|---|
| User A (single origin) | `0xA75BA428D7CD0bbD5Bb8f6203F9cEca885bE3871` | `qor15ad6g2xhe59m6kac7csrl88v4zzmuwr3vl3rml` |
| A's safe account | `0xa77109FDf6Fd3700C3693b7616a93C906eD4fe9a` | `qor15acsnl0kl5mspsmf8dmpd2fujphdfl56uhuxcr` |
| User B (second browser profile) | `0x6a1c53B7E7Ca5059C585267eDf7bA16fA4c01d8D` | `qor1dgw98dl8efg9n3v9yeld77apd7jvq8vdeflkh7` |
| User A (two origins) | `0x2Da6e3BB9E6C6E3379321d479E07166618d67d8f` | `qor19knw8wu7d3hrx7fjr4reupckvcvdvlv0aykd3s` |
| its safe account | `0x11e13D933262cF72815f83FB8c1EB086eEc3bAAA` | — |
| Keeper | `0x833eF308aB6Cad812f2ca3012CF792dfd64c69c3` | `qor1svl0xz9tdjkcztev5vqjeaujmltyc6wrgml5ym` |
| Gas probe (SDK in Node, no browser) | `0x55f2ab299AADEcC1a123602D02853CF53067CA61` | `qor12he2k2v64hkvrgfrvqks9pfu75cx0jnp2tnrne` |

### Run 2: two origins, user A

| # | Step | Result | What the page showed | Transactions | Seconds |
|---|---|---|---|---|---|
| 1 | A: make the wallet key | MEASURED: PASS | wallet key made (in this browser profile, under a non-extractable key) | — | 0.4 |
| 2 | A: create the Approver key and its backup | MEASURED: PASS | Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted | — | 3 |
| 3 | A: fund the new account with test QOR for fees (testnet fee faucet helper) | MEASURED: PASS | the page showed qor19knw8wu7d3hrx7fjr4reupckvcvdvlv0aykd3s; 0.6 test QOR sent by the faucet helper; the page noticed the funds by itself | `FF5DD823019B23E254D3EFFBAF9C87C8464B3A52CB9F192D441A17DA3062591C` faucet (dev account) faucet-qor | 5.3 |
| 4 | A: register the quantum-safe (Approver) key from the page | MEASURED: PASS | MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key | `628492EFFE37F500A7FE5D9A75AD7885F3F3BD50E539D0C7E180C1C811E7AF4A` A Cosmos MsgRegisterPQCKeyV2 | 6.9 |
| 5 | A: recovery sheet; the safe account registers its own key in the Approver | MEASURED: PASS | safe account 0x11e13D933262cF72815f83FB8c1EB086eEc3bAAA: 0.15 test QOR from the faucet helper; the Approver window registered its key by itself | `8FC52FC01D8CBC5CBB4E600699A236DC8D3A46213E784DE72E4E891A43945106` faucet (dev account) faucet-qor<br>`8BE64409F23C139CA30AFD15CB7EF41C0132CB9F14F53E68E840A8BD78FA77F4` A Cosmos MsgRegisterPQCKeyV2 | 11.8 |
| 6 | A: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval) | MEASURED: PASS | one approval; the status pill says "Logged in · 5 h 57 m left" | `6E007AA05E04BDAB36EDD3805AF4A7A7230C0F5F5E981A30181806253C8DA7D1` A Cosmos MsgOpenEVMWindow<br>`0xf4bd079e3993a28b39255ca930d0b1a751ab7af630b2edf9f7da8620e25f418d` A EVM, gas used 442,844 of limit 487,129<br>`0x380c98c57d2a886e18e2dfbcc395020791ba5621afab3ffcd01f9e4e15a15f4e` A EVM, gas used 244,757 of limit 447,236 | 19.2 |
| 7 | A: test fUSD into the deposit address; the keeper credits it | MEASURED: PASS | balance 2,000.00fUSD; credited by the keeper's flush 0xe64ffd421fe7ee67b40afa2d3d4d8a684dca91be580a9f5633f30a6439f51c48 | `0xe05dbd9aa3374f9c9dead83768b8c0340cb64918a2c5e8f497c0481f6d2c916e` faucet (dev account) faucet-fusd<br>`0xe64ffd421fe7ee67b40afa2d3d4d8a684dca91be580a9f5633f30a6439f51c48` keeper EVM, gas used 365,115 | 16.8 |
| 8 | A: send 25 fUSD to a new person with the wallet key alone | MEASURED: PASS | ✓ SentSent 25.00 fUSD to 0xf4B3…43f8. Transaction 0x1c84c581197830f08c9d853ae11b9b8a5717d870eb9ffaab1200d7af1cb5d5b9. | `0x1c84c581197830f08c9d853ae11b9b8a5717d870eb9ffaab1200d7af1cb5d5b9` A EVM, gas used 309,871 of limit 356,352 | 3.3 |
| 9 | A: withdraw 250 fUSD with the wallet key alone (must be refused) | MEASURED: PASS | ✕ This needs your ApproverWith the wallet key alone, money can leave Keel only to a saved payee. Approve it in your Approver, or save the address as a payee first (usable 24 hours later). | — | 1.1 |
| 10 | A: the same withdrawal, approved in the Approver | MEASURED: PASS | ✓ Withdrawal sentWithdrawal of 250.00 fUSD to 0xD831…c81a sent. Transaction 0x05c53cb338abee7aa4eacea365e33857a8e71d0f84238a626d2b088d413f8239. | `0x05c53cb338abee7aa4eacea365e33857a8e71d0f84238a626d2b088d413f8239` A EVM, gas used 401,247 of limit 476,700 | 8.2 |
| 11 | A: big send (1,200 fUSD) to a new person: approved, then held 24 hours | MEASURED: PASS | ✓ Approved: now waitingWaiting 24 hours (item 5): it can be sent tomorrow at 02:39, and you can cancel it until then (Home, "Waiting"). \| Home, Waiting: Send 1,200.00 fUSD to 0x6F4c…5e16 · item 5⏳Waiting · ready tomorrow at 02:39CancelCancel with Approver | `0x570933225d68d03f3fc16653f5ea115b83d3789c34f1407c46be6c62707a1935` A EVM, gas used 483,440 of limit 531,926 | 9.6 |
| 12 | A: create a pay link for 20 fUSD (wallet key) | MEASURED: PASS | link created: http://localhost:4173/#/link/9?s=<secret> | `0xdf58cff601d399543b906ddaa28959ac531ce98e84ea6bfe7cb47df4a1093f59` A EVM, gas used 220,314 of limit 253,362 | 2.5 |
| 13 | A: Thief view while logged in (only the wallet key; every attempt against the real chain) | MEASURED: PASS | ✓ Total taken: 55.00 fUSD of 505.00 | `0xb3e034b4cd644164736933beae135ce586b8f0cb7355cad0ae1d100b81aaba1a` A EVM, gas used 224,007 of limit 257,609<br>`0x0475564dbc35f2c3877906743b6cab5f9e228be48a22fe8f206e43e14e7e18c0` A EVM, gas used 28,539 of limit 32,820 | 33.6 |
| 14 | A: log out completely: close the chain login with the Approver | MEASURED: PASS | ✓ DoneThis browser's chain login is closed. QoreChain now refuses every transaction from the wallet key. | `8B3D9EAF30883450E4E103D0E3289220F8760877555605EF414520580BDE6FBD` A Cosmos MsgCloseEVMWindow | 6.1 |
| 15 | A: Thief view, logged out: refused by the contract, and by the chain at admission | MEASURED: PASS | ✓ Total taken: 0.00 fUSD of 450.00 | REFUSED BY THE CHAIN (failed to broadcast transaction: account qor19knw8wu7d3hrx7fjr4reupckvcvdvlv0aykd3s has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed)<br>REFUSED BY THE CHAIN (failed to broadcast transaction: account qor19knw8wu7d3hrx7fjr4reupckvcvdvlv0aykd3s has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed) | 14.5 |

Total of the passed steps: 142.3 s

## Gas actually used in the browser (Approver-signed calls now at estimate × 1.10)

| Action | gas used / limit (run 1) | run 2 |
|---|---|---|
| OPEN ACCOUNT | 442,748 / 487,023 (91 %) | 442,844 / 487,129 |
| START SESSION | 244,721 / 447,197 (55 %) | 244,757 / 447,236 |
| send 25, wallet key | 309,871 / 356,352 | same |
| withdraw 250, Approver | 401,247 / 476,700 (84 %) | same |
| **send 1,200, Approver (held)** | **517,628 / 569,832 (91 %)** | 483,440 / 531,926 |
| create pay link | 220,314 / 253,362 | same |
| claim: commit / reveal (user B) | 45,775 / 52,642; 103,702 / 119,258 | — |
| thief's allowance send / endSession | 224,007 / 257,609; 28,539 / 32,820 | same |
| keeper flush (first one deploys the box) | 365,115 / 425,403 | 365,115 |

The held 1,200 send used 517,628 gas against an estimate of about 518,029 (= 569,832 / 1.10): **99.9 % of its estimate**. Under the old rule (Approver-signed gasLimit = estimate) it would have had about 400 gas of headroom. With the gas probe's Approver-signed send at exactly 100 % (`docs/LIVE_DEPLOYMENT.md`), this is why the SDK now adds 10 %. No call in either run was billed at the 50 % floor (lowest: START SESSION at 55 %).

Session budget: user B's window after its 4 txs had used 0.232 QOR of 12 and 4 of 120 transactions. User A's real spend for the whole story, registration and login included: 0.464 QOR (0.8 → 0.336); two-origin user A: 0.46 QOR. **Funding a demo user with 1 test QOR is enough.**

## Bugs found on the real chain, and their regression tests

| # | Found by | What | Fix | Test (local) |
|---|---|---|---|---|
| 1 | Diana RPC, before the browser run | `eth_getLogs` refuses spans over 10,000 blocks (~4 h). The app read every event from the deployment block in one call: waiting items, payees, claims and activity would all have failed four hours after a deployment | `sdk/keel/logs.js`: spans of 9,000 blocks, incremental per query; used by the app and the keeper | `unit.logs_span_at_most_10000_blocks`, `unit.logs_failed_span_is_not_skipped` (`test/app/sdk/logs.test.js`) |
| 2 | Gas probe and run 1 | Approver-signed calls sent with gasLimit = estimate used 97–100 % of it (send 480,978 of 480,978; held send 517,628 of ≈518,029): no headroom, and an out-of-gas tx is billed in full | Approver-signed gas = ceil(estimate × 1.10); everyday stays × 1.15 | `client.gas_policy_per_call` (`test/app/sdk/p15b.test.js`), `client.test.js` gas test |
| 3 | Run attempt 1 (stalled) | One dropped connection ("Failed to fetch": the computer suspended its network) ended the Approver's safe-account screen for good; the funded safe account never registered and the run hung | network errors are retried; a chain refusal shows "Try again" | `unit.safe_account_registration_survives_a_dropped_connection`, `unit.network_errors_are_told_apart_from_refusals` (`apps/web/test/diana.test.tsx`) |
| 4 | Run 1 | A returning user who opens or reloads `#/send` (or `#/thief`) was shown onboarding while the browser's storage was still being read, which moved the page to `#/onboard`, then Home | the screens wait until this browser's keys are read | `unit.deep_link_survives_reload_before_keys_are_read` (fails on the old code: `expected '#/onboard' to be '#/send'`) |
| 5 | Official-fUSD dry run | With an existing token, the deploy dry run's KeelPolicy check (an `eth_call` creation from the deployer) landed on the stubbed KeelParams address | creates from a scratch sender | `deploy.dry_run_with_existing_token (KEEL_FUSD path)` (fails on the old code) |
| 6 | Planning the logged-out step | After a thief's own `endSession`, Safety offered only "Log in" and "Freeze": no way to close the still-open chain login | "Close the chain login" (the Approver co-signs MsgCloseEVMWindow) | exercised on Diana: run 1 step 21, run 2 step 14 |

Problems of the walkthrough script only: a popup starts as `about:blank` (it now polls the pages), batched RPC responses (results paired by id), a form keeps its state across a same-page navigation (the checkbox is unset explicitly). The first attempt also lost its user A (`qor1z7knwwvhgqaadct2u0vjp4sy0kdraejz7rcfej`, 0.71 QOR stranded) and its unregistered safe account (0.15 QOR), because its browser profile was not persistent; the walkthrough now uses persistent profiles, a hard limit per step, and writes its record after every step.

## Still rough for a first-time user

- **Funding needs the official faucet's sign-in**, twice with a recovery sheet (the account and its safe account). The demo uses the fee faucet helper. There is no in-app way to send QOR from the account to its own safe account (the Approver has no MsgSend item).
- **Test fUSD needs the host's faucet** (`faucet.mjs --fusd`): the page cannot mint, because its login lists only Keel's contracts. With the official fest fUSD the page links to the fest faucet instead.
- **Deposits depend on the keeper running**; without it "Waiting to be credited" stays (the page says the keeper does it, and nothing more).
- **The recovery sheet step is long** (24 words, three checked, then the safe account's fee). "Skip" works but keeps the balance at 50 fUSD or less.
- The Approver locks after 5 minutes idle; the next approval asks for the 7-word passphrase.
- The session card says "about 118 everyday actions or 118 Approver actions": the transaction count binds first, so both numbers are the same and look odd.
- The browser console shows 404s for `pqc/v1/account` queries of addresses without a key (the LCD's normal answer) and one LCD 500 during run 1 (the next refresh recovered).
- A held send cannot be shown completing within one run: on Diana it really waits 24 hours.

## Run it again

```sh
# once per machine: root `npm install` (or a node_modules junction), `cd apps/web && npm install`, `npx hardhat compile`
export KEEL_ENV_FILE=/abs/path/to/.env.local          # the dev account (testnet); never copied into the repo

# 1. the keeper (credits deposits), in its own terminal
node scripts/keeper/keeper.mjs --deployment diana-m4

# 2. the app for Diana on one origin (http://localhost:4173), with the /lcd rewrite
cd apps/web && VITE_KEEL_NETWORK=diana-m4 npx vite build && npx vite preview --port 4173
#    or two origins (recommended):
#    VITE_KEEL_NETWORK=diana-m4 VITE_APPROVER_ORIGIN=http://127.0.0.1:4174 npx vite build --mode app
#    VITE_KEEL_NETWORK=diana-m4 VITE_APP_ORIGINS=http://localhost:4173 npx vite build --mode approver
#    npx vite preview --outDir dist/app --port 4173      (and in another terminal)
#    npx vite preview --outDir dist/approver --port 4174 --host 127.0.0.1

# 2b. pools and borrowing ceilings (any time; sends only what is due; hourly for pools, daily for ceilings)
node scripts/keeper/poke.mjs --deployment diana-m4

# 3. when a page shows an address to fund
node scripts/keeper/faucet.mjs <qor1… shown by the app> --qor 1                # fees for the new account
node scripts/keeper/faucet.mjs <safe account qor1… shown by the Approver> --qor 0.3
node scripts/keeper/faucet.mjs <0x… of the account> --fusd 2000                # test fUSD into its deposit box

# or the whole scripted run (headless Edge, screenshots, run record; resumable by group)
cd apps/web && KEEL_FRESH=1 node scripts/diana-walkthrough.mjs                  # groups: onboardA moneyA claimB newA thief (newA = swap, earn, borrowing: run it 30 minutes after the pools were created)
KEEL_TWO_ORIGIN=1 KEEL_FRESH=1 node scripts/diana-walkthrough.mjs onboardA moneyA thief   # not re-run on diana-m4
node scripts/diana-report.mjs docs/diana-m4-run.json                             # the step table above
```

Cost of one full scripted run on `diana-m4`: in the run of 2026-12-01, 2.42 QOR left the dev account (A 1.5, safe 0.3, B 0.5, plus the faucet helper's fees); most of it stays in the throwaway accounts. The keeper account was already funded from the earlier run; a first run also funds it (1.5 QOR on 2026-11-30). User A spent about 0.84 of its 1.5 QOR for the whole script (`KEEL_FUND_A`, default 1.5).
