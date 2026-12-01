// The SDK's ONE link to the Cosmos encoder (scripts/lib/qore-cosmos.mjs: byte-identical to @qorechain/wallet-adapter
// 0.6.0 and @qorechain/sdk 0.14.0, DEPLOY_RUNBOOK 2-3). Re-exported, not forked: every file under sdk/keel imports the
// encoder from here, so a bundler or a packager has exactly one path outside the package to resolve (or to vendor),
// and test/app/sdk/p15b.test.js checks that no other file under sdk/keel reaches outside it.
export * from "../../../scripts/lib/qore-cosmos.mjs";
