"use strict";
// freshAccount(): a funded wallet with a strong ML-DSA-87 key registered with the mock; if KeelAccounts exists in the
// system, the account is also opened and a session is started.
const hre = require("hardhat");
const { keccak_256 } = require("@noble/hashes/sha3.js");
const sdk = require("../../../sdk");
const { currentMocks } = require("./precompiles");
const { signAction, useKey } = require("./sign");
const { blockNumber } = require("./time");

let counter = 0;

/**
 * Create an account.
 * @param {object} [system] result of deploySystem / loadSystem. Without KeelAccounts the account is only keyed.
 * @param {object} [opts]
 * @param {string} [opts.label] label for the deterministic keys (default `fresh/<n>`); same label -> same keys.
 * @param {bigint} [opts.balance] native balance in wei (default 1,000 ETH-units).
 * @param {number} [opts.sessionBlocks] session length in blocks (default 600).
 * @param {boolean} [opts.open] open the account (default true when KeelAccounts exists).
 * @param {boolean} [opts.session] start a session after opening (default true).
 * @param {string} [opts.safeAccount] safe account committed at open (default none).
 * @param {string} [opts.sheetTip] sheet tip committed at open (default 0x00..00).
 * @returns {Promise<{wallet: import("ethers").Wallet, address: string, key: object, opened: boolean, sessionUntil: number}>}
 */
async function freshAccount(system, opts = {}) {
  const label = opts.label ?? `fresh/${++counter}`;
  const provider = hre.ethers.provider;
  const wallet = new hre.ethers.Wallet(hre.ethers.hexlify(keccak_256(sdk.utf8("qday-app-test/wallet/" + label))), provider);
  await provider.send("hardhat_setBalance", [wallet.address, "0x" + (opts.balance ?? 1000n * 10n ** 18n).toString(16)]);

  const key = sdk.keygen(keccak_256(sdk.utf8("qday-app-test/mldsa/" + label)));
  const { statusMock } = await currentMocks();
  await sdk.mock.registerKey(statusMock, wallet.address, key.publicKey, { algorithmId: 1, possessionProven: true });
  useKey(wallet.address, key);

  const out = { wallet, address: wallet.address, key, opened: false, sessionUntil: 0 };
  const accounts = system?.contracts?.KeelAccounts;
  if (!accounts || opts.open === false) return out;

  const send = async (data) => (await wallet.sendTransaction({ to: accounts.target, data })).wait();
  // a safe account committed at open must have accepted the account first (KeelAccounts.acceptAsSafe)
  if (opts.safeAccount && opts.safeAccount !== hre.ethers.ZeroAddress && opts.acceptSafe !== false) await acceptSafe(accounts, opts.safeAccount, wallet.address);
  await send(await signAction(wallet, accounts, "open", [opts.sheetTip ?? hre.ethers.ZeroHash, opts.safeAccount ?? hre.ethers.ZeroAddress]));
  out.opened = true;
  if (opts.session !== false) {
    out.sessionUntil = (await blockNumber()) + (opts.sessionBlocks ?? 600);
    await send(await signAction(wallet, accounts, "startSession", [out.sessionUntil]));
  }
  return out;
}

/**
 * The safe account `safe` accepts `account` (KeelAccounts.acceptAsSafe sent FROM `safe`). Test convenience: the
 * call is sent by impersonating `safe` (Hardhat), so it works for any safe address, keyed or not.
 * @param {import("ethers").Contract} accounts KeelAccounts.
 * @param {string} safe the safe account (msg.sender of acceptAsSafe).
 * @param {string} account the account that will name it.
 * @param {boolean} [on] accept (default) or stop accepting.
 */
async function acceptSafe(accounts, safe, account, on = true) {
  const provider = hre.ethers.provider;
  safe = hre.ethers.getAddress(safe);
  await provider.send("hardhat_impersonateAccount", [safe]);
  const bal = await provider.getBalance(safe);
  if (bal < 10n ** 17n) await provider.send("hardhat_setBalance", [safe, "0x" + (10n ** 18n).toString(16)]);
  try {
    const s = await hre.ethers.getSigner(safe);
    await (await accounts.connect(s).acceptAsSafe(account, on)).wait();
  } finally {
    await provider.send("hardhat_stopImpersonatingAccount", [safe]);
  }
}

module.exports = { freshAccount, acceptSafe };
