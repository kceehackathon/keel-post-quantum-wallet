# Security

## Status

Keel is testnet software. It runs on the QoreChain Diana test network with test tokens that have no value. It is not meant for real funds, it has not been audited for real funds, and nothing is deployed on mainnet. The two stages recorded in [docs/AUDIT.md](docs/AUDIT.md) were run with the QCAI audit tool and triaged by the team; no independent audit has finished.

The deployed contracts are sealed: there is no admin, no pause and no way to change a parameter. A fault in them cannot be patched in place; it needs a new deployment.

## What to read first

- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): every attacker considered, one by one, and what each can take.
- [docs/CLAIMS_WE_DO_NOT_MAKE.md](docs/CLAIMS_WE_DO_NOT_MAKE.md): what Keel does not promise.
- [docs/LIMITS.md](docs/LIMITS.md): every default limit and bound.
- [docs/FORMAL_SAFETY.md](docs/FORMAL_SAFETY.md): the hand-written safety review, its counterexamples, and which are fixed (section 0.0). Some are open.
- [docs/AUDIT.md](docs/AUDIT.md): the audit findings and how each was closed.
- The "Known limits" section of the [README](README.md).

## Reporting a problem

Please report a security problem through GitHub's private vulnerability reporting for this repository (the "Report a vulnerability" button on the Security tab). For anything that is not sensitive, open a GitHub issue. Include the deployment (for example `diana-m4`), the contract or file, and the steps or transactions that show the problem.
