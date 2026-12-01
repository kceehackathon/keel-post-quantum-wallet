# Keel in a real browser on QoreChain Diana

The current run is on `diana-m4`, the deployment that is live today. Two earlier runs on the `diana-m1b` deployment are summarised under "Earlier runs on `diana-m1b`".

> **About the screenshots.** The `diana-m4-*.png` and `diana-two-origin-*.png` files record the live runs as the interface looked at the time, in an earlier visual design. The current interface is shown in [`apps/web/docs/redesign/`](../apps/web/docs/redesign/). The redesign changed layout and wording on screen; the deployed contracts, and the signing texts they write, are unchanged.

## Run on `diana-m4` (2026-11-30, 07:14 to 08:02 UTC)

Diana testnet only (Cosmos `qorechain-diana`, EVM 9800), deployment **`diana-m4`** (`deployments/diana-m4.json`, sealed; addresses in `docs/LIVE_DEPLOYMENT.md`). The built app and Approver (`VITE_KEEL_NETWORK=diana-m4`), served by `vite preview` with the `/lcd` rewrite, driven by headless Microsoft Edge (`apps/web/scripts/diana-walkthrough.mjs`, whose default deployment is now `diana-m4`). Nothing is modelled: the page signs the Cosmos-lane transactions itself and sends EVM transactions to Diana's RPC. Record: `apps/web/docs/diana-m4-run.json` (every step, the transactions the pages broadcast, captured from their own network traffic, with receipts, gas and fee). Screenshots: `apps/web/docs/diana-m4-*.png`. Labels: **MEASURED** = ran in the browser against the real chain; **NOT RUN** = not exercised.

**Result: all 30 recorded steps passed on the real chain** (single origin; "What went wrong on the way" lists the steps that needed a second try and why). Exercised live:

- Onboarding of a brand-new user A: wallet key, Approver key and backup, registration of the Approver key (`MsgRegisterPQCKeyV2`), recovery sheet, **the safe account's own set-up and acceptance, done from the Approver window** (register its ML-DSA key, open a short window listing only KeelAccounts, `KeelAccounts.acceptAsSafe` sent from the safe address, close the window; the page then showed "It has accepted"), then open account and log in in one approval. Machine time from an empty browser to a logged-in account: 54.7 s (0.3 + 1.8 + 6.5 + 4.1 + 21 + 21 s). The safe address was funded with 0.3 test QOR by the testnet fee faucet helper.
- A deposit of 2,000 test fUSD to the deposit address, credited by the keeper's `flush`; a send of 25 fUSD within the wallet-key limit; a 250 fUSD withdrawal refused with the wallet key alone (`OutsideNeedsPayee`) and then done with the Approver; a send of 1,200 fUSD approved and held for 24 hours (it shows under Waiting); a pay link (20 fUSD) claimed in a second browser profile (user B, balance 20.00 fUSD).
- **New in this deployment:** a swap of 50 fUSD for fETH with the wallet key (inside its allowance; quote 0.0165 fETH at 3,014.03 fUSD per fETH, fee 0.15 fUSD; 241,672 gas); adding liquidity to the fETH/fUSD pool with the Approver (20 fUSD plus 0.0066 fETH; 480,409 gas); taking 25% out with the wallet key (213,147 gas); and the **Borrowing screen**: a request to raise the limit to 100 fUSD with the Approver (the page shows "Takes effect in 48 hours", the limit stays 0.00; 361,380 gas) and its cancellation with the wallet key ("Raise 2 cancelled. Your limit stays 0.00 fUSD."; 74,608 gas).
- Protection: the Thief view with only the wallet key took 55.92 fUSD of 504.84 while logged in (the wallet key's daily allowance for a new person plus a small pool sale; every other attempt refused in the contract's own words, for example `PhoneKeyRequired` for adding liquidity). Then freeze; the Thief view on the frozen account (every move refused with `AccountFrozen`; logging the owner out, which only takes power away, still worked); unfreeze with the Approver; closing the chain login with the Approver; and the Thief view again, where QoreChain itself refused the wallet key's transactions at admission ("no open EVM authorisation window") and 0.00 fUSD was taken.
- Keeper: `KeelPools.poke` for both pools (fBTC `0xfc792ca876b0cea950885edf2fec5c81e53ab18ff128daa975b25fd39a5c8492`, then fETH `0xb1ed0328554d60ff2f7bc0d6064c4d19c547f53e21877e4ff95466eecf0f9019` and fBTC `0x0b3313e4165a240231ead8bd4eacb0a094577f095df851056dab328ab1268acb`) and `KeelCredit.pokeCeiling` for both assets (fETH `0x71b06d3aa4b07186fc2059c8e67844f686f3978c0ab16ace40b03119e9df2b09`, fBTC `0xb051888b9cf1216ee68f34152ce3087ff460e0a11bae65643af9ee45d5cdf6fe`), sent with the new `scripts/keeper/poke.mjs`. Right after the ceiling pokes the contract reported a collateral ceiling of about 4,499.9 fUSD for each asset.

**NOT exercised live, and why:**

- **Borrowing and repaying.** Only the limit screen was run (raise requested, waiting, cancelled). A raise cannot take effect inside a run (it waits 48 hours by design) and with a limit of 0 nothing can be borrowed; the collateral-ceiling ratchet that borrowing needs builds up over about a day after the pools were created (2026-11-30, about 07:06 UTC). So no loan, interest, repayment or liquidation ran on Diana; those exist only in the local tests.
- The Approver-signed swap and its signed text (the 50 fUSD swap was inside the wallet key's allowance, so no Approver prompt appeared and there is no screenshot of one). A zap and "remove with the Approver" were not run either.
- Anything that needs days to pass: the 24-hour hold released (the 1,200 fUSD send is still held on chain), the 48-hour raise taking effect, the 72-hour safe-account replacement, a recovery-sheet use. Fee income for liquidity providers over time and price moves in the pools were not observed.
- The gas probe (`apps/web/scripts/diana-gas-probe.mjs`) was only re-pointed at `diana-m4`; it was not re-run. Two origins (`KEEL_TWO_ORIGIN=1`) was not re-run on `diana-m4`.

**What went wrong on the way (none hidden):**

1. *The swap step failed three times in the script while the swaps succeeded on chain.* The script waited for text that begins with "Swapped"; the page puts the title and the message in one element ("Swapped" then "Swapped 50.00 fUSD for ..."), so a start-anchored match never found it. Four swaps of 50 fUSD each therefore happened on chain (`0xbfa94061163eabddda99b3e94250db408d0ebaba11c4e9698c8d28a5ccd9935e`, `0x19195060c552d5ac963c0ff4ee6c357b665ce050773ebaa0e38d7f55d0873a43`, `0xeb6d1fa1721d969559e6a25cfe871f672120455216771242ddf67551549e625c`, and the one recorded as the passing step, `0xf0ba6a89b8ce8c8742f88fc032f68b0c0406757493bee9b8ee2d3b637e10ad8d`). The same mistake was fixed in the add-liquidity, remove and borrowing steps before they ran. A script bug, not an app bug.
2. *User A ran out of test QOR for fees.* A had 0.8 test QOR and about 20 EVM transactions at 0.003 to 0.06 QOR each used it up. The second half of the freeze (closing the chain login with the Approver, a Cosmos transaction that needs 45,000 uqor) was refused by the chain ("spendable balance 41990uqor is smaller than 45000uqor", code 5, `9548F6E484A0B0C1F4B752D90A9CBE88DD9D5F49FA2B3D42733EE0A5B712C2F4`), and the unfreeze was refused at broadcast ("sender balance < tx cost"). **An app bug showed up there:** the Safety page's logged-out "Freeze now" always said "Your account is frozen." even when closing the chain login had failed. It is fixed (with a test): both Freeze buttons now say "The chain login is still open (closing it did not go through: ...)". The freeze itself stood all along (the Thief view then showed `AccountFrozen` for every move). After 0.5 more test QOR for A, the unfreeze, close-login and last Thief view ran. The script now funds user A with 1.5 QOR by default (`KEEL_FUND_A`). The app does not warn a person that their fee balance is nearly used up; that is a gap to know about.
3. *A step name.* The step "A.thief2" was originally named as if the freeze had closed the chain login; it had not (item 2). It is now named "Thief view on the frozen, logged-out account (chain login still open): refused by the contract", and the chain's admission refusal is the separate step A.thief3, after A.closeLogin.

No bug was found in `sdk/keel/safe.js`: the register, window, accept, close sequence, the window value cap (`maxValueUqor`: 2 x 100,000 gas x 212.5 gwei + 1,000 uqor), the 100,000 gas limit (the acceptance used 50,000) and the nonce handling all worked on Diana on the initial attempt (the acceptance, `0xf81ab9f80a14943c3b5b39e5da5841daba344dcd816565fe2df3e6567b9fbcb7`, is in the record, status 1).

### Steps and transactions (MEASURED; generated from `apps/web/docs/diana-m4-run.json` by `apps/web/scripts/diana-report.mjs`)

Screenshots `diana-m4-1-...png` to `diana-m4-30-...png`: 1 create the Approver key, 2 the address to fund, 3 register approval, 4 and 4b the safe account screen and "It has accepted", 5 open-and-login approval, 6 home, 7 and 8 deposit, 9 send, 10 withdraw refused, 11 withdraw approval, 12 the held send, 13 pay link, 14 claimed by the second profile, 15 Thief view logged in, 16 frozen, 17 Thief view frozen, 18 swap quote, 20 swapped, 21 earn add quote, 22 add-liquidity approval, 23 position, 24 removed, 25 to 27 borrowing (raise approval, waiting, cancelled), 28 unfrozen, 29 chain login closed, 30 Thief view with the chain login closed.

| # | Step | Result | What the page showed | Transactions | Seconds |
|---|---|---|---|---|---|
| 1 | A: make the wallet key | MEASURED: PASS | wallet key made (in this browser profile, under a non-extractable key) | — | 0.3 |
| 2 | A: create the Approver key and its backup | MEASURED: PASS | Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted | — | 1.8 |
| 3 | A: fund the new account with test QOR for fees (testnet fee faucet helper) | MEASURED: PASS | the page showed qor1l8c87v68tp3ldaqpur55ha3y7wljafa6pq53d5; 0.8 test QOR sent by the faucet helper; the page noticed the funds by itself | `9813D49CE14E349305A848AB93352858A7CAFA0F11ED7FE9A67E88DF2C03F709` faucet (dev account) faucet-qor | 6.5 |
| 4 | A: register the quantum-safe (Approver) key from the page | MEASURED: PASS | MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key | `35212DD47C6066B62D574D45CE4E2D62BE47BE1CD29910D8CA7048E1EF3A641C` A Cosmos MsgRegisterPQCKeyV2 | 4.1 |
| 5 | A: recovery sheet; the safe account registers its own key in the Approver | MEASURED: PASS | safe account 0xFFc0fC7Bd808B5E8922598490FDceD7F02475585: 0.3 test QOR from the faucet helper; the Approver window registered its key, opened a short window, sent acceptAsSafe from the safe address and closed the window by itself; the page shows "It has accepted" | `8D0F46A5E3C5F49DF220B10DF11CB5CAFD694E06349BC3E92B0E278D0D5AA4BB` faucet (dev account) faucet-qor<br>`11E72795A42D70D125070D5738CC653D4EC3CA7CF09B317690ABF3B44F0DBCF4` A Cosmos MsgRegisterPQCKeyV2<br>`91F601A9A28C20288CB0221E6900212F71A64192A1808498E601206CB0FCB483` A Cosmos MsgOpenEVMWindow<br>`0xf81ab9f80a14943c3b5b39e5da5841daba344dcd816565fe2df3e6567b9fbcb7` A EVM, gas used 50,000 of limit 100,000<br>`ED1DD68940AF65E553A9F1C5A2084F633D9BBEC3F19965C706E3501A2510C78C` A Cosmos MsgCloseEVMWindow | 21 |
| 6 | A: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval) | MEASURED: PASS | one approval; the status pill says "Logged in · 5 h 57 m left" | `BED9566529BC696C36D291C3BA62050755F2B1B706936ADA159A7BC9AC044BE3` A Cosmos MsgOpenEVMWindow<br>`0x8ef1c69961de9f99737fc1b1900b1265833c89eafbec84e93a0a70ca4e46d210` A EVM, gas used 436,605 of limit 480,266<br>`0x59b28f1905509303c64ebd3102dd828f9a976e8e92432ffb67a1f962b5a2a27a` A EVM, gas used 239,623 of limit 441,590 | 21 |
| 7 | A: test fUSD into the deposit address; the keeper credits it | MEASURED: PASS | balance 2,000.00fUSD; credited by the keeper's flush 0xa77a78cdf4a1f797d757cb37abbfa2cd5c2078630d0afb2d1ff9f9059953b46d | `0x14a7b32eec235b5e6d396b7cc239e83623e8ab3dbcd05b7745bc62f068b93139` faucet (dev account) faucet-fusd<br>`0xa77a78cdf4a1f797d757cb37abbfa2cd5c2078630d0afb2d1ff9f9059953b46d` keeper EVM, gas used 365,137 | 16 |
| 8 | A: send 25 fUSD to a new person with the wallet key alone | MEASURED: PASS | ✓ SentSent 25.00 fUSD to 0x1417…26c0. Transaction 0xe23963e2683f91dbf4f22b5dfd7011b270ed14bc24e8ceaf4ed7278a8b9a4ed7. | `0xe23963e2683f91dbf4f22b5dfd7011b270ed14bc24e8ceaf4ed7278a8b9a4ed7` A EVM, gas used 341,783 of limit 393,051 | 3.7 |
| 9 | A: withdraw 250 fUSD with the wallet key alone (must be refused) | MEASURED: PASS | ✕ This needs your ApproverWith the wallet key alone, money can leave Keel only to a saved payee. Approve it in your Approver, or save the address as a payee first (usable 24 hours later). | — | 1.1 |
| 10 | A: the same withdrawal, approved in the Approver | MEASURED: PASS | ✓ Withdrawal sentWithdrawal of 250.00 fUSD to 0x6df1…349f sent. Transaction 0x37f406a95607f6f6305c07e6cb1df233fb2138e15b941ba922a49cd431845416. | `0x37f406a95607f6f6305c07e6cb1df233fb2138e15b941ba922a49cd431845416` A EVM, gas used 398,905 of limit 470,750 | 6.1 |
| 11 | A: big send (1,200 fUSD) to a new person: approved, then held 24 hours | MEASURED: PASS | ✓ Approved: now waitingWaiting 24 hours (item 1): it can be sent tomorrow at 08:15, and you can cancel it until then (Home, "Waiting"). \| Home, Waiting: Send 1,200.00 fUSD to 0x3da9…8ca9 · item 1⏳Waiting · ready tomorrow at 08:15CancelCancel with Approver | `0x5223ae16b8ca062d6658f8d7f945fc67375b94ee8d7940480f902fdab12e262a` A EVM, gas used 532,572 of limit 585,830 | 10.5 |
| 12 | A: create a pay link for 20 fUSD (wallet key) | MEASURED: PASS | link created: http://localhost:4173/#/link/2?s=<secret> | `0xe94b6b68871f0aa39b82b5da691835f78dd29b5159ae4db154ce318d6f8750db` A EVM, gas used 218,026 of limit 250,730 | 3.6 |
| 13 | B: make the wallet key | MEASURED: PASS | wallet key made (in this browser profile, under a non-extractable key) | — | 0.3 |
| 14 | B: create the Approver key and its backup | MEASURED: PASS | Approver key created (ML-DSA-87; Argon2id 64 MiB + AES-256-GCM), backup file downloaded and test-decrypted | — | 1.9 |
| 15 | B: fund the new account with test QOR for fees (testnet fee faucet helper) | MEASURED: PASS | the page showed qor1pcpwkt0z8832ump0g59neeqy3g44k08ltcx8gk; 0.5 test QOR sent by the faucet helper; the page noticed the funds by itself | `11EA54B62B66892A23EA19A4BB0B67EE9D47BBB06E62FCAD5CF9D3EC19026400` faucet (dev account) faucet-qor | 6.4 |
| 16 | B: register the quantum-safe (Approver) key from the page | MEASURED: PASS | MsgRegisterPQCKeyV2 (the account's initial tx, classical-only, possession proof signed in the Approver); the page then read pqcKeyStatus = exactly this Approver key | `544AC8362F69B4C2F518B21F1C7B6B5B0121E4D03B9AC25984A35439FCEF9F38` B Cosmos MsgRegisterPQCKeyV2 | 4.4 |
| 17 | B: skip the recovery sheet | MEASURED: PASS | skipped (Keel keeps this user at 50 fUSD or less until a sheet is set) | — | 0 |
| 18 | B: open the account and log in (window + OPEN ACCOUNT + START SESSION, one approval) | MEASURED: PASS | one approval; the status pill says "Logged in · 5 h 57 m left" | `C227841188583789B4D71BC3A613FB2BC3F67374B0E3EFF01FA49C92FF1C16B5` B Cosmos MsgOpenEVMWindow<br>`0x7dd089f043ad70726aa53f5e4fa1f5645ac7e91e99cc99c9ad915c751faeeb1e` B EVM, gas used 393,962 of limit 468,123<br>`0x159ebfe6b44ffd861f97ce4199f6486abdc0c166edbca8943c9dd7e0001acd6c` B EVM, gas used 239,635 of limit 441,603 | 21.7 |
| 19 | B: open A's pay link in the second browser profile and claim it (commit, then reveal) | MEASURED: PASS | Claimed: "The money is in your account."; B's balance 20.00fUSD | `0x0e1c1ee8b94f921b6a17ed3133d01a89a8318915845158219f7e0eafce3c112f` B EVM, gas used 45,775 of limit 52,642<br>`0xc509649f4dd0920ff1a448b7eb684748b0af44016cd732e37ad2fe2a68c8168f` B EVM, gas used 103,768 of limit 119,334 | 14.3 |
| 20 | A: swap 50 fUSD for fETH inside Keel (wallet key if the limits allow, else the Approver) | MEASURED: PASS | quote 0.0165 fETH (button: "Swap with the wallet key"); ✓ SwappedSwapped 50.00 fUSD for 0.0165 fETH with your wallet key. | `0xf0ba6a89b8ce8c8742f88fc032f68b0c0406757493bee9b8ee2d3b637e10ad8d` A EVM, gas used 241,672 of limit 281,822 | 11.6 |
| 21 | A: add liquidity (20 fUSD plus the matching fETH) to the fETH pool with the Approver | MEASURED: PASS | ✓ AddedAdded about 0.0066 fETH + 20.00 fUSD to the pool. \| position: 0.0066 fETH + 19.99 fUSD | `0x73f45724b61ed35751504eaed5ef01cecbb58bea87b400668c4824a45c5e39d8` A EVM, gas used 480,409 of limit 535,042 | 16.6 |
| 22 | A: take 25% of the position out again (wallet key if allowed) | MEASURED: PASS | Remove with the wallet key: ✓ Taken outTook 25% out of the fETH/fUSD pool into your balance. | `0xce3f1916ae7cb7d8b37181090dff96ac4ec39edbef023ea1fed4762fd523b5df` A EVM, gas used 213,147 of limit 248,492 | 5.5 |
| 23 | A: Borrowing screen: request a limit raise (Approver), see the 48 h wait | MEASURED: PASS | limit before 0.00 fUSD; Takes effect in 48 hours; limit now 0.00 fUSD | `0x7edf0c628f89f0de38e4607cc5ec315a53df60fcb261c734db234d16bc111f2b` A EVM, gas used 361,380 of limit 477,898 | 8.6 |
| 24 | A: cancel the waiting raise with the wallet key | MEASURED: PASS | ✓ DoneRaise 2 cancelled. Your limit stays 0.00 fUSD. \| limit 0.00 fUSD | `0xf443d68be54d5293d3d26608582cbd016b46680095b5a3454570de5b0254b572` A EVM, gas used 74,608 of limit 85,800 | 4.9 |
| 25 | A: Thief view while logged in (only the wallet key; every attempt against the real chain) | MEASURED: PASS | ✓ Total taken: 55.92 fUSD of 504.84 | `0x409a69d343635697a4999af058d99844ab9a4d20ffe28ce56d980a8e3dbf39ba` A EVM, gas used 221,707 of limit 254,964<br>`0xca08d74221bc44b25c4ba69a7f957d920465f5d06dce7a16fbc70b51ed3e5864` A EVM, gas used 236,858 of limit 281,807<br>`0xd4d00a9913ef7e7cfea30f3296c045c95561bf4384b7c36154c3012bbdbe7dcc` A EVM, gas used 222,441 of limit 264,959<br>`0xa5172ea54ed5ad1270aad55ec4b3ca19afcd30b537124a9693b68ab27d3a9c9b` A EVM, gas used 229,755 of limit 267,901<br>`0x6106f04f8e4ce30a3acccaad3458ca29f149ea235a5e84b8d810dfd2b54fff44` A EVM, gas used 28,450 of limit 32,718 | 126.3 |
| 26 | A: Freeze now (wallet key freezes the account; the Approver closes the chain login) | MEASURED: PASS | ✓ DoneYour account is frozen. | `0xd6f23c7405baf93727fd4933348347a1dc61c9efe975a378a8cc52b4249a18a2` A EVM, gas used 30,483 of limit 35,056<br>`9548F6E484A0B0C1F4B752D90A9CBE88DD9D5F49FA2B3D42733EE0A5B712C2F4` A Cosmos code 5 | 7.5 |
| 27 | A: Thief view on the frozen, logged-out account (chain login still open): refused by the contract | MEASURED: PASS | ✓ Total taken: 0.00 fUSD of 448.69 | `0x1a2002b55ce484fe71d37c8a4e71f094551d947ce9f196e1622940c5f222fc64` A EVM, gas used 25,650 of limit 30,446 | 92.1 |
| 28 | A: unfreeze with the Approver | MEASURED: PASS | ✓ DoneUnfrozen. Log in again to use the wallet key. | `0x56aa8ca6cad720d422091db59337468d865c0a66cc355b9873a2c0670938c6f9` A EVM, gas used 236,397 of limit 439,095 | 14.6 |
| 29 | A: close the chain login with the Approver (QoreChain itself then refuses the browser's wallet key) | MEASURED: PASS | ✓ DoneThis browser's chain login is closed. QoreChain now refuses every transaction from the wallet key. | `F9CCDDDC917506D82C0E066E0E9F75E37DB0F8605DD1F4B3CA5825C63ADAC356` A Cosmos MsgCloseEVMWindow | 12.4 |
| 30 | A: Thief view again, chain login closed: refused by the chain at admission | MEASURED: PASS | ✓ Total taken: 0.00 fUSD of 448.69 | REFUSED BY THE CHAIN (failed to broadcast transaction: account qor1l8c87v68tp3ldaqpur55ha3y7wljafa6pq53d5 has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed)<br>REFUSED BY THE CHAIN (failed to broadcast transaction: account qor1l8c87v68tp3ldaqpur55ha3y7wljafa6pq53d5 has no open EVM authorisation window; open one with MsgOpenEVMWindow, signed) | 94.2 |

Total of the passed steps: 539.0 s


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

Cost of one full scripted run on `diana-m4`: about 3.9 QOR left the dev account for this run (keeper account 1.5, A 0.8 + 0.5 top-up, safe 0.3, B 0.5, plus about 0.3 of fees); most of it stays in the throwaway accounts. User A needs about 1.5 QOR for the whole script (the script now funds 1.5).
