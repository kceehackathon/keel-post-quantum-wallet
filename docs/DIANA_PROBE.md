# Diana probe: pqcVerify and pqcKeyStatus (read-only)

- Endpoint: https://evm-testnet.qore.host
- Chain id: 9800
- Block: 10811006 (every eth_call pinned to it)
- Run at (UTC): 2026-11-26T21:27:22.093Z
- Requests: eth_chainId, eth_blockNumber, 3 x eth_call. No transactions were sent.
- Calldata: pqcVerify 7620 bytes (pubkey 2592, signature 4627, message 187)

| id | check | expected | observed |
|----|-------|----------|----------|
| V1 | fresh hedged ML-DSA-87 signature, 187-byte product message | true | true |
| V2 | same signature, one bit flipped | false | false |
| K1 | pqcKeyStatus of a fresh, never-registered address | registered=false | registered=false, algorithmId=0, pubkey empty, possessionProven=false; 160 bytes |

Result: all three checks matched the expectation.

Reproduce: `npm run probe:diana` (needs network access to the RPC; the key pair is generated fresh each run).
