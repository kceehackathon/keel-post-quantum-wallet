# Invariant campaign: recorded runs

Raw output of the stateful invariant campaign (`test/app/invariants/`), recorded on 2026-11-29.

**These runs predate the fixes for counterexamples C1 to C10** ([FORMAL_SAFETY.md](../../FORMAL_SAFETY.md) section 0.0; the first of those fixes landed on 2026-11-30). They describe the code as it was then, which still had the admin quorum, the price brake and the tripwire. They are kept as history, not as evidence for the current code. The executable checks for the current code are the campaign itself and the counterexample tests (`npm run invariants`).

| File | What it is |
|---|---|
| `long-A.log`, `long-A.json` | Long run A (about 4 hours): 20 sequences, 4,211 actions. It recorded one I4 violation (limits rose in another account through `sheetMove` into it), the C1 class that was then fixed. The JSON holds the per-attacker-class statistics, coverage, liveness and gas maxima. |
| `long-B.log`, `long-B.json` | Long run B, a second long run (about 4 hours): 18 sequences, 4,081 actions, 0 violations. |
| `seeded-borrowLimit.json` | Seeded-bug check (`npm run invariants:seeded-bugs`): the borrow-limit rule removed from a scratch copy; the campaign found it (I4); the whole check took about 8 minutes. |
| `seeded-heldHealth.json` | Seeded-bug check: the health rule removed from the held send/withdraw path; found (I4); about 9 minutes. |
| `seeded-brake48.json` | Seeded-bug check against the price brake, which was later deleted (C6); the script now seeds a different bug (`rewire`), whose result is not recorded here. |

The seeded-bug script ([`scripts/invariants/seeded-bugs.js`](../../../scripts/invariants/seeded-bugs.js)) works on scratch copies of the repository and never modifies the real contracts.
