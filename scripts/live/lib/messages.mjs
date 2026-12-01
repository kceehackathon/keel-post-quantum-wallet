// ASCII test messages shaped like Keel's ClearText (labelled lines), padded to an exact byte length.
export function asciiMessage(len, seed = "") {
  const head = [
    "KEEL ACTION v1",
    "Network: QoreChain Diana testnet (chain 9800)",
    "Contract: 0x1B2D95655CD45671712377dC7EA601f4f6630146",
    "Account: 0xd625f6BdACc9cc7A1b94A521A72FA491C5A4B59b",
    "Action: WITHDRAW TO PAYEE",
    "Amount: 125.50 fUSD",
    "To: savings payee 'Rent' 0x0502Bff4ff4eBdC548A8De8FD17d794F5fd64108",
    `Note: live gate test ${seed}`,
  ].join("\n");
  const tail = "\nNonce: 7\nValid until block: 10999999\n";
  let body = head + "\nMemo: ";
  const filler = "the quick brown fox jumps over the lazy dog 0123456789 ";
  while (body.length + tail.length < len) body += filler;
  const s = (body.slice(0, len - tail.length) + tail);
  if (s.length !== len || /[^\x20-\x7e\n]/.test(s)) throw new Error("message build failed");
  return new TextEncoder().encode(s);
}
