# Tests

```sh
npm test                 # everything (some searches are long; npm run test:fast shortens them)
npm run test:app         # test/app: the Keel contracts, the SDK, the invariant campaign
npm run test:model       # test/model: the reference model
npm run invariants       # test/app/invariants, including the counterexample tests
```

| Folder | What it covers |
|---|---|
| `base/` | The base library in `contracts/base` ([docs/BASE.md](../docs/BASE.md)) |
| `sdk/` | The base helpers in `sdk/*.js` |
| `experiments/` | The "before" experiment against a standard vault ([docs/EXPERIMENT_BASELINE.md](../docs/EXPERIMENT_BASELINE.md)) |
| `app/` | The Keel contracts by area (accounts, policy, ledger, pools, credit, claims, render, params, lens, deploy), the Keel SDK (`app/sdk/`) and the stateful invariant campaign (`app/invariants/`) |
| `model/` | The reference model in `model/` |

The web app has its own tests in `apps/web/test/` ([apps/web/README.md](../apps/web/README.md)).

The local contract tests use real ML-DSA-87 signatures behind a stand-in precompile (`contracts/test/MockPqcPrecompile.sol`): a signature counts as valid only if `@noble/post-quantum` verified it off chain first. They check Keel's logic, not QoreChain's verifier.

## Labels in test names and comments

Test names are kept exactly as they are because [docs/AUDIT.md](../docs/AUDIT.md), [docs/FORMAL_SAFETY.md](../docs/FORMAL_SAFETY.md) and the other documents quote them. Some carry labels from development:

| Label | Meaning |
|---|---|
| `C1` to `C11` | Counterexamples found by the safety review; their fix status is in [docs/FORMAL_SAFETY.md](../docs/FORMAL_SAFETY.md) section 0.0. Tests named `c1_fixed_...` assert a fix. |
| `ADV` | An adversarial test: it plays an attacker and asserts the attack fails or stays within the stated bound. |
| `D1` to `D73` | Design decisions, [docs/DECISIONS.md](../docs/DECISIONS.md). |
| `I1`, `I2`, ... | Numbered invariants: [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) section 5.7 and the campaign's checks in `app/invariants/checks.js`. |
| `F1` to `F10` | Findings of the reference model, [docs/MODEL_FINDINGS.md](../docs/MODEL_FINDINGS.md). |
| `T1` and up | Theorems in [docs/FORMAL_SAFETY.md](../docs/FORMAL_SAFETY.md). |
| `W2` to `W9` | Live measurements on Diana, [docs/LIVE_GATES.md](../docs/LIVE_GATES.md). |
| `A6.2`, `A8.4`, ... | Sections of [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md). |
| `P00` to `P30`, `A1` to `A3`, `R1` to `R3`, `M1` to `M5`, `L0` to `L9` | Internal milestone and work-item labels from development, kept so that test names match the audit record. `M1` to `M5` are the build milestones (M1: accounts, policy, ledger, render, claims; M2 adds pools; M3 adds credit); `R1` to `R3` are the matching sets of signing texts in `KeelRender`; `A1` to `A3` are the `KeelAccounts` work items (authority table, swaps and liquidity, credit); `L0` to `L9` are acceptance-test groups of the original design. The `p01` to `p30` folders under `contracts/test/keel/` and `app/p02/` group test harnesses the same way (for example `p01` fixed-point maths and buckets, `p02` ClearText and PQGate, `p20` pools, `p30` credit). |
