# AI usage

Keel was built with AI tools. This file says which ones, what they did, what the human on the team did, and how the AI's output was checked. It is written for the AI-Native award of Build Before Q-Day and for anyone deciding how much to trust the code.

## Short version

Almost all of the code, tests and documents in this repository were written by AI models working under a human's direction. The human chose what to build, set the rules, approved each stage before it was built, tested the app by hand on the live test network, and reported the faults that were then fixed. No independent human audit of the code has taken place.

## Tools

| Tool | Used for |
|---|---|
| Claude Code (Anthropic's coding agent, run on the developer's own computer) | Design, contracts, SDK, web app, tests, the reference model, deployment scripts, documents |
| Claude models inside Claude Code: Claude Fable as the lead, Claude Sonnet and Claude Opus as helpers | The lead model planned the work, handed parts to helper models, and checked what came back by reading the code and running the tests itself. Sonnet did most tasks; Opus did the harder ones |
| QCAI, the hackathon's automated audit tool | Two audit runs on the contracts. Scores and every finding are in [docs/AUDIT.md](docs/AUDIT.md) |

No AI model runs inside Keel. The contracts, the web app and the Approver contain no AI component and call no AI service.

## What the AI did

- **Design.** The account rules, the limits and the threat model ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), [docs/LIMITS.md](docs/LIMITS.md)), with each design decision recorded in [docs/DECISIONS.md](docs/DECISIONS.md).
- **Code.** The Solidity contracts (`contracts/`), the JavaScript SDK (`sdk/keel/`), the web app and the Approver (`apps/web/`), and the deploy and keeper scripts (`scripts/`).
- **Tests.** The contract and SDK tests (`test/`), the web app's browser tests (`apps/web/test/`), the reference model used to search the rules for holes (`model/`), and the invariant campaign.
- **Review of its own work.** [docs/FORMAL_SAFETY.md](docs/FORMAL_SAFETY.md) and [docs/MODEL_FINDINGS.md](docs/MODEL_FINDINGS.md) are AI reviews of AI-written code. They found real faults, listed there with their fix status. Where those documents say "our own review", this is what is meant.
- **Live work on the Diana testnet.** Deploying the contracts, measuring gas and chain behaviour ([docs/LIVE_GATES.md](docs/LIVE_GATES.md)), and the scripted browser run ([docs/LIVE_APP_RUN.md](docs/LIVE_APP_RUN.md)), all from a test account created for the project.
- **Documents.** The README and everything under `docs/`.

## What the human did

- Chose the track and the idea to pursue, and approved each build stage before work on it started.
- Set the working rules: test network only, nothing on mainnet; the AI never sees or types a private key, recovery phrase or password belonging to the human; any step that spends the human's own test tokens needs a yes first; no claims the evidence does not support ([docs/CLAIMS_WE_DO_NOT_MAKE.md](docs/CLAIMS_WE_DO_NOT_MAKE.md)).
- Did every sign-in and account step personally: GitHub, the hosting provider, and the hosting settings.
- Tested the hosted app by hand on Diana as a new user: setting up an account, deposit, sends, withdrawal, a held send, the Thief view, freeze and unfreeze, swap, and adding and removing liquidity.
- Found faults the automated tests had missed, which were then fixed: a blank page on the first hosted build, a button that became usable again before the screen had caught up with the chain, and slow page loads caused by re-reading the whole event history.
- Recorded the demo videos.

## How the AI's output was checked

- **Tests that run.** 611 contract and SDK tests and 50 browser tests of the web app pass on the published code. Contract tests use real ML-DSA-87 signatures. The README's [Tests](README.md#tests) section says how to run them.
- **A search for holes in the rules.** The reference model was used to attack the design, and the invariant campaign is checked against deliberately planted bugs to show it can catch them.
- **Measurement on the real chain.** Claims about QoreChain's behaviour are marked as measured, with transaction hashes, or marked as not measured.
- **An outside tool.** The QCAI audit, run twice, with every finding answered.
- **A person using it.** The hand testing above, on the hosted build.

## Limits of this way of working

- The reviews were done by AI models and one automated audit tool. No independent human auditor has read the contracts.
- The human directed and tested the work but did not write or line-by-line review the code.
- AI-written tests can share the blind spots of AI-written code. The reference model, the planted-bug check and the hand testing reduce that risk; they do not remove it.
- Everything runs on a test network with tokens of no value. Do not put real funds behind this code.
