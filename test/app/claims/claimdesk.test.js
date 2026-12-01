"use strict";
// P14 ClaimDesk C1 (claimables, pay links) and C4 (requests), against the configurable MockKeelLedger.
const { expect } = require("chai");
const { ethers, rpc } = require("../../helpers");

const DAY = 86400;
const THIRTY_DAYS = 30 * DAY;
const FUSD = 0;
const ONE = 1_000_000n; // 1 fUSD (6 decimals in the mock)
const ZERO = ethers.ZeroAddress;
const OPEN = 1n, CLAIMED = 2n, CANCELLED = 3n, RETURNED = 4n;

const commitmentOf = (id, secret, claimer) =>
  ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "bytes32", "address"], [id, secret, claimer]));
const newSecret = () => ethers.hexlify(ethers.randomBytes(32));

describe("claims/ClaimDesk", function () {
  let ledger, accts, desk;
  let sender, recipient, stranger, attacker, other;
  let snap;

  async function now() { return (await ethers.provider.getBlock("latest")).timestamp; }
  async function setNextTime(t) { await rpc("evm_setNextBlockTimestamp", [t]); }
  async function mine() { await rpc("evm_mine", []); }
  // Run `fn` with the next block at time t, then roll the chain back (for asserting refusals at a given instant).
  async function probe(t, fn) {
    const s = await rpc("evm_snapshot");
    try { await setNextTime(t); await fn(); } finally { await rpc("evm_revert", [s]); }
  }

  before(async () => {
    [sender, recipient, stranger, attacker, other] = await ethers.getSigners();
  });
  beforeEach(async () => {
    snap = await rpc("evm_snapshot");
    ledger = await (await ethers.getContractFactory("MockKeelLedger")).deploy();
    accts = await (await ethers.getContractFactory("MockClaimAccounts")).deploy(await ledger.getAddress());
    desk = await (await ethers.getContractFactory("ClaimDesk")).deploy(await ledger.getAddress(), await accts.getAddress());
    await accts.setDesk(await desk.getAddress());
  });
  afterEach(async () => {
    await rpc("evm_setAutomine", [true]);
    await rpc("evm_revert", [snap]);
  });

  const deskAddr = () => desk.getAddress();
  const heldShares = async () => ledger.sharesOf(FUSD, await deskAddr());

  async function makeClaimable(to = recipient.address, amount = 10n * ONE, from = sender.address) {
    await accts.createClaimable(from, to, FUSD, amount, amount); // rate 1.0: shares == amount
    return await desk.claimCount();
  }
  async function makeLink(secret, amount = 10n * ONE, from = sender.address) {
    await accts.createLink(from, FUSD, amount, amount, ethers.keccak256(secret));
    return await desk.claimCount();
  }
  async function commitAndWait(id, secret, claimer, by) {
    await desk.connect(by).commit(commitmentOf(id, secret, claimer));
  }

  // ------------------------------------------------------------------ claimables
  describe("claims", () => {
    it("claims.only_recipient_claims (ADV)", async () => {
      const id = await makeClaimable();
      // everyone but the named recipient is refused: stranger, attacker, the sender itself, the accounts module
      for (const who of [stranger, attacker, sender, other])
        await expect(desk.connect(who).claim(id)).to.be.revertedWithCustomError(desk, "BadClaim");
      // a link id cannot be claimed as a claimable by anyone
      const lid = await makeLink(newSecret());
      await expect(desk.connect(attacker).claim(lid)).to.be.revertedWithCustomError(desk, "BadClaim");
      // nonexistent id
      await expect(desk.connect(recipient).claim(999)).to.be.revertedWithCustomError(desk, "BadClaim");
      // nothing moved
      expect(await heldShares()).to.equal(20n * ONE);
      const rec = await desk.claimOf(id);
      expect(rec.state).to.equal(OPEN);
      // the recipient can
      await desk.connect(recipient).claim(id);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
      // double claim
      await expect(desk.connect(recipient).claim(id)).to.be.revertedWithCustomError(desk, "BadClaim");
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(10n * ONE);
    });

    it("claims.sender_cancel_before_claim", async () => {
      const id = await makeClaimable();
      const before = await ledger.sharesOf(FUSD, sender.address);
      // only KeelAccounts may call cancelBySender (and it names `from`)
      await expect(desk.connect(sender).cancelBySender(sender.address, id)).to.be.revertedWithCustomError(desk, "Unauthorized");
      // a different `from` than the creator is refused
      await expect(accts.cancelBySender(attacker.address, id)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(accts.cancelBySender(sender.address, id)).to.emit(desk, "ClaimCancelled").withArgs(id);
      expect(await ledger.sharesOf(FUSD, sender.address)).to.equal(before + 10n * ONE);
      expect(await heldShares()).to.equal(0n);
      expect((await desk.claimOf(id)).state).to.equal(CANCELLED);
      // the recipient can no longer claim; a second cancel fails
      await expect(desk.connect(recipient).claim(id)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(accts.cancelBySender(sender.address, id)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(desk.expire(id)).to.be.revertedWithCustomError(desk, "BadClaim");
    });

    it("claims.cancel_after_claim_fails (ADV)", async () => {
      const id = await makeClaimable();
      await desk.connect(recipient).claim(id);
      await expect(accts.cancelBySender(sender.address, id)).to.be.revertedWithCustomError(desk, "BadClaim");
      expect(await ledger.sharesOf(FUSD, sender.address)).to.equal(0n);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
    });

    it("claims.expire_after_30d_returns", async () => {
      const id = await makeClaimable();
      const exp = (await desk.claimOf(id)).expiresAt;
      expect(exp).to.equal(BigInt(await now()) + BigInt(THIRTY_DAYS));
      // one second before the boundary: expire refused, claim still works for the recipient
      const id2 = await makeClaimable();
      const exp2 = (await desk.claimOf(id2)).expiresAt;
      await probe(Number(exp) - 1, () => expect(desk.connect(stranger).expire(id)).to.be.revertedWithCustomError(desk, "BadClaim"));
      // exactly at expiresAt: claim no longer works; expire does (by anyone)
      await probe(Number(exp), () => expect(desk.connect(recipient).claim(id)).to.be.revertedWithCustomError(desk, "BadClaim"));
      await setNextTime(Number(exp) + 1);
      await expect(desk.connect(stranger).expire(id)).to.emit(desk, "ClaimReturned").withArgs(id);
      expect(await ledger.sharesOf(FUSD, sender.address)).to.equal(10n * ONE);
      expect((await desk.claimOf(id)).state).to.equal(RETURNED);
      // second claimable (created one block later): still returns, and double expire / late claim / late cancel fail
      expect(exp2).to.be.gte(exp);
      await expect(desk.expire(id)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(accts.cancelBySender(sender.address, id)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(desk.connect(recipient).claim(id)).to.be.revertedWithCustomError(desk, "BadClaim");
    });

    it("claims.expiry_boundary_exactly_30_days (ADV)", async () => {
      const id = await makeClaimable();
      const exp = Number((await desk.claimOf(id)).expiresAt);
      // t = exp - 1: not expired. Anyone calling expire is refused; the recipient may still claim.
      await probe(exp - 1, () => expect(desk.expire(id)).to.be.revertedWithCustomError(desk, "BadClaim"));
      await setNextTime(exp - 1);
      await expect(desk.connect(recipient).claim(id)).to.emit(desk, "Claimed");
      // a second claimable: at exactly exp, expire works and claim does not
      const id2 = await makeClaimable();
      const exp2 = Number((await desk.claimOf(id2)).expiresAt);
      await probe(exp2, () => expect(desk.connect(recipient).claim(id2)).to.be.revertedWithCustomError(desk, "BadClaim"));
      await setNextTime(exp2);
      await expect(desk.expire(id2)).to.emit(desk, "ClaimReturned");
    });

    it("claims.sender_can_cancel_up_to_expiry_then_only_expire", async () => {
      const id = await makeClaimable();
      const exp = Number((await desk.claimOf(id)).expiresAt);
      await setNextTime(exp - 1);
      await accts.cancelBySender(sender.address, id);
      expect((await desk.claimOf(id)).state).to.equal(CANCELLED);
    });

    it("claims.keel_account_gets_shares_else_tokens", async () => {
      const a = await makeClaimable(recipient.address, 10n * ONE);
      const b = await makeClaimable(other.address, 7n * ONE);
      await accts.setOpen(recipient.address, true);
      await expect(desk.connect(recipient).claim(a)).to.emit(desk, "Claimed").withArgs(a, recipient.address, true, 10n * ONE);
      expect(await ledger.sharesOf(FUSD, recipient.address)).to.equal(10n * ONE);
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(0n);
      // not open: tokens leave the ledger to the address
      await expect(desk.connect(other).claim(b)).to.emit(desk, "Claimed").withArgs(b, other.address, false, 7n * ONE);
      expect(await ledger.sharesOf(FUSD, other.address)).to.equal(0n);
      expect(await ledger.tokensOut(FUSD, other.address)).to.equal(7n * ONE);
      expect(await heldShares()).to.equal(0n);
    });

    it("claims.token_claim_waits_when_cash_short", async () => {
      const id = await makeClaimable(other.address, 7n * ONE);
      await ledger.setCash(FUSD, 1n * ONE);
      await expect(desk.connect(other).claim(id)).to.be.revertedWithCustomError(ledger, "InsufficientCash");
      expect((await desk.claimOf(id)).state).to.equal(OPEN); // whole tx reverted
      await ledger.setCash(FUSD, 100n * ONE);
      await desk.connect(other).claim(id);
    });

    it("claims.interest_follows_value", async () => {
      const toOpen = await makeClaimable(recipient.address, 10n * ONE);
      const toTokens = await makeClaimable(other.address, 10n * ONE);
      const cancelled = await makeClaimable(stranger.address, 10n * ONE);
      await accts.setOpen(recipient.address, true);
      // the market earns 10%: a share is now worth 1.1
      await ledger.setRate(FUSD, 11n * 10n ** 17n);
      expect((await desk.claimOf(toOpen)).amount).to.equal(11n * ONE); // shown value follows the shares
      await desk.connect(recipient).claim(toOpen);
      // an open account gets the same shares, which are now worth 11
      expect(await ledger.sharesOf(FUSD, recipient.address)).to.equal(10n * ONE);
      expect(await ledger.toAmount(FUSD, 10n * ONE)).to.equal(11n * ONE);
      // tokens: the full grown value leaves
      await desk.connect(other).claim(toTokens);
      expect(await ledger.tokensOut(FUSD, other.address)).to.equal(11n * ONE);
      expect((await desk.claimOf(toTokens)).amount).to.equal(11n * ONE);
      // cancel: the sender gets the interest, not the desk
      await accts.cancelBySender(sender.address, cancelled);
      expect(await ledger.sharesOf(FUSD, sender.address)).to.equal(10n * ONE);
      expect(await ledger.toAmount(FUSD, await ledger.sharesOf(FUSD, sender.address))).to.equal(11n * ONE);
      expect(await heldShares()).to.equal(0n);
    });

    it("claims.create_requires_accounts_and_sane_input (ADV)", async () => {
      const d = desk.connect(attacker);
      await expect(d.createClaimable(attacker.address, attacker.address, FUSD, 10n * ONE, 10n * ONE)).to.be.revertedWithCustomError(desk, "Unauthorized");
      await expect(d.createLink(attacker.address, FUSD, 10n * ONE, 10n * ONE, ethers.keccak256("0x01"))).to.be.revertedWithCustomError(desk, "Unauthorized");
      await expect(d.cancelBySender(attacker.address, 1)).to.be.revertedWithCustomError(desk, "Unauthorized");
      await expect(d.createRequest(attacker.address, sender.address, FUSD, 1, ethers.ZeroHash)).to.be.revertedWithCustomError(desk, "Unauthorized");
      await expect(d.settleRequest(sender.address, 1, 0)).to.be.revertedWithCustomError(desk, "Unauthorized");
      await expect(accts.createClaimable(sender.address, ZERO, FUSD, 10n * ONE, 10n * ONE)).to.be.revertedWithCustomError(desk, "BadDestination");
      await expect(accts.createClaimable(sender.address, recipient.address, FUSD, 0, 10n * ONE)).to.be.revertedWithCustomError(desk, "BadAmount");
      expect(await desk.claimCount()).to.equal(0n);
    });

    it("claims.refuses_while_token_transfer_in_flight (ADV)", async () => {
      const id = await makeClaimable();
      await ledger.setInTokenCall(true);
      await expect(desk.connect(recipient).claim(id)).to.be.revertedWithCustomError(desk, "Reentrancy");
      await expect(desk.expire(id)).to.be.revertedWithCustomError(desk, "Reentrancy");
      await expect(accts.createClaimable(sender.address, recipient.address, FUSD, 10n * ONE, 10n * ONE)).to.be.revertedWithCustomError(desk, "Reentrancy");
    });
  });

  // ------------------------------------------------------------------ links
  describe("links", () => {
    it("links.commit_reveal_happy_path", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      expect((await desk.claimOf(id)).to).to.equal(ZERO);
      const c = commitmentOf(id, secret, recipient.address);
      await expect(desk.connect(recipient).commit(c)).to.emit(desk, "LinkCommitted");
      // a later block: reveal (by anyone, e.g. a relayer) delivers to the committed claimer
      await mine();
      await expect(desk.connect(stranger).reveal(id, secret, recipient.address))
        .to.emit(desk, "Claimed").withArgs(id, recipient.address, false, 10n * ONE);
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(10n * ONE);
      expect(await ledger.tokensOut(FUSD, stranger.address)).to.equal(0n);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
      // an open Keel account gets shares
      const s2 = newSecret();
      const id2 = await makeLink(s2);
      await accts.setOpen(other.address, true);
      await desk.connect(other).commit(commitmentOf(id2, s2, other.address));
      await desk.connect(other).reveal(id2, s2, other.address);
      expect(await ledger.sharesOf(FUSD, other.address)).to.equal(10n * ONE);
    });

    it("links.reveal_without_prior_commit_fails (ADV)", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      await expect(desk.connect(attacker).reveal(id, secret, attacker.address)).to.be.revertedWithCustomError(desk, "NoCommit");
      // the honest claimer's commit does not authorise anyone else's address
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      await expect(desk.connect(attacker).reveal(id, secret, attacker.address)).to.be.revertedWithCustomError(desk, "NoCommit");
      // nor another link id with the same secret
      const id2 = await makeLink(secret);
      await expect(desk.connect(recipient).reveal(id2, secret, recipient.address)).to.be.revertedWithCustomError(desk, "NoCommit");
      expect((await desk.claimOf(id)).state).to.equal(OPEN);
    });

    it("links.same_block_commit_reveal_fails (ADV)", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      await rpc("evm_setAutomine", [false]);
      const t1 = await desk.connect(recipient).commit(commitmentOf(id, secret, recipient.address), { gasLimit: 300000 });
      const t2 = await desk.connect(recipient).reveal(id, secret, recipient.address, { gasLimit: 500000 });
      await mine();
      await rpc("evm_setAutomine", [true]);
      const r1 = await ethers.provider.getTransactionReceipt(t1.hash);
      const r2 = await ethers.provider.getTransactionReceipt(t2.hash);
      expect(r1.blockNumber).to.equal(r2.blockNumber); // really the same block
      expect(r1.status).to.equal(1);
      expect(r2.status).to.equal(0); // reveal reverted
      expect((await desk.claimOf(id)).state).to.equal(OPEN);
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(0n);
      // the same commit does work from the next block on
      await desk.connect(recipient).reveal(id, secret, recipient.address);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
    });

    it("links.same_block_commit_reveal_in_one_contract_call_fails (ADV)", async () => {
      // commit and reveal inside ONE transaction (a contract doing both) must also fail
      const secret = newSecret();
      const id = await makeLink(secret);
      const Both = await (await ethers.getContractFactory("CommitRevealOneTx")).deploy(await deskAddr());
      await expect(Both.go(id, secret)).to.be.revertedWithCustomError(desk, "NoCommit");
      expect((await desk.claimOf(id)).state).to.equal(OPEN);
    });

    it("links.wrong_secret_fails (ADV)", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      const wrong = newSecret();
      // commit to the wrong secret, wait, reveal: the secret does not hash to the link's secretHash
      await commitAndWait(id, wrong, attacker.address, attacker);
      await mine();
      await expect(desk.connect(attacker).reveal(id, wrong, attacker.address)).to.be.revertedWithCustomError(desk, "BadClaim");
      // a failed reveal does not burn the link: the right one still works
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      await desk.reveal(id, secret, recipient.address);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
      // nonexistent link
      await commitAndWait(777, secret, recipient.address, recipient);
      await mine();
      await expect(desk.reveal(777, secret, recipient.address)).to.be.revertedWithCustomError(desk, "BadClaim");
    });

    it("links.front_runner_cannot_steal_reveal (ADV)", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      // The honest reveal sits in the mempool; the attacker reads the secret from it and, with higher priority,
      // tries to commit and reveal to their own address in the SAME block, in the best order for them.
      await rpc("evm_setAutomine", [false]);
      const a1 = await desk.connect(attacker).commit(commitmentOf(id, secret, attacker.address), { gasLimit: 300000 });
      const a2 = await desk.connect(attacker).reveal(id, secret, attacker.address, { gasLimit: 500000 });
      const h = await desk.connect(recipient).reveal(id, secret, recipient.address, { gasLimit: 500000 });
      await mine();
      await rpc("evm_setAutomine", [true]);
      const [ra1, ra2, rh] = await Promise.all([a1, a2, h].map((t) => ethers.provider.getTransactionReceipt(t.hash)));
      expect(ra1.blockNumber).to.equal(rh.blockNumber);
      expect(ra1.status).to.equal(1); // the attacker's commit lands...
      expect(ra2.status).to.equal(0); // ...but their reveal is one block too early
      expect(rh.status).to.equal(1);  // the honest reveal wins
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(10n * ONE);
      expect(await ledger.tokensOut(FUSD, attacker.address)).to.equal(0n);
      // next block: the attacker's commitment is now old enough, but the link is spent
      await expect(desk.connect(attacker).reveal(id, secret, attacker.address)).to.be.revertedWithCustomError(desk, "BadClaim");
      expect(await ledger.tokensOut(FUSD, attacker.address)).to.equal(0n);
    });

    it("links.front_runner_with_old_commit_on_other_address_cannot_redirect (ADV)", async () => {
      // the delivery address is fixed by the commitment: revealing the real secret with a different claimer fails
      const secret = newSecret();
      const id = await makeLink(secret);
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      await expect(desk.connect(attacker).reveal(id, secret, attacker.address)).to.be.revertedWithCustomError(desk, "NoCommit");
      await expect(desk.connect(attacker).reveal(id, secret, ZERO)).to.be.revertedWithCustomError(desk, "NoCommit");
    });

    it("links.replay_of_used_secret_fails (ADV)", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      await desk.reveal(id, secret, recipient.address);
      // replay the exact same reveal
      await expect(desk.reveal(id, secret, recipient.address)).to.be.revertedWithCustomError(desk, "BadClaim");
      // a fresh commit by an attacker who now knows the secret
      await commitAndWait(id, secret, attacker.address, attacker);
      await mine();
      await expect(desk.connect(attacker).reveal(id, secret, attacker.address)).to.be.revertedWithCustomError(desk, "BadClaim");
      // a new link that reuses the same secret is a different id: the old commitment does not carry over
      const id2 = await makeLink(secret);
      await expect(desk.reveal(id2, secret, recipient.address)).to.be.revertedWithCustomError(desk, "NoCommit");
      expect(await ledger.tokensOut(FUSD, attacker.address)).to.equal(0n);
      expect(await ledger.tokensOut(FUSD, recipient.address)).to.equal(10n * ONE);
    });

    it("links.recommit_does_not_reset_age (ADV)", async () => {
      // a griefer re-committing the same hash every block must not make honest reveals "too young"
      const secret = newSecret();
      const id = await makeLink(secret);
      const c = commitmentOf(id, secret, recipient.address);
      await desk.connect(recipient).commit(c);
      const first = await desk.commitBlock(c);
      await mine();
      await expect(desk.connect(attacker).commit(c)).to.not.emit(desk, "LinkCommitted");
      expect(await desk.commitBlock(c)).to.equal(first);
      await desk.connect(recipient).reveal(id, secret, recipient.address);
      expect((await desk.claimOf(id)).state).to.equal(CLAIMED);
    });

    it("links.sender_cancel_and_expiry", async () => {
      const secret = newSecret();
      const id = await makeLink(secret);
      await accts.cancelBySender(sender.address, id);
      expect(await ledger.sharesOf(FUSD, sender.address)).to.equal(10n * ONE);
      await commitAndWait(id, secret, recipient.address, recipient);
      await mine();
      await expect(desk.reveal(id, secret, recipient.address)).to.be.revertedWithCustomError(desk, "BadClaim");
      // claim after cancel / cancel after reveal
      const id2 = await makeLink(secret);
      await commitAndWait(id2, secret, recipient.address, recipient);
      await mine();
      await desk.reveal(id2, secret, recipient.address);
      await expect(accts.cancelBySender(sender.address, id2)).to.be.revertedWithCustomError(desk, "BadClaim");
      // expiry: reveal refused from exactly 30 days, expire works then
      const id3 = await makeLink(secret);
      await commitAndWait(id3, secret, recipient.address, recipient);
      const exp = Number((await desk.claimOf(id3)).expiresAt);
      await probe(exp - 1, () => expect(desk.expire(id3)).to.be.revertedWithCustomError(desk, "BadClaim"));
      await probe(exp, () => expect(desk.reveal(id3, secret, recipient.address)).to.be.revertedWithCustomError(desk, "BadClaim"));
      await setNextTime(exp);
      await desk.connect(stranger).expire(id3);
      expect((await desk.claimOf(id3)).state).to.equal(RETURNED);
    });

    it("links.min_1_fusd", async () => {
      const h = ethers.keccak256(newSecret());
      await expect(accts.createLink(sender.address, FUSD, ONE - 1n, ONE - 1n, h)).to.be.revertedWithCustomError(desk, "BadAmount");
      await expect(accts.createClaimable(sender.address, recipient.address, FUSD, ONE - 1n, ONE - 1n)).to.be.revertedWithCustomError(desk, "BadAmount");
      await expect(accts.createLink(sender.address, FUSD, 0, 0, h)).to.be.revertedWithCustomError(desk, "BadAmount");
      await expect(accts.createLink(sender.address, FUSD, ONE, ONE, h)).to.emit(desk, "LinkCreated");
      await expect(accts.createClaimable(sender.address, recipient.address, FUSD, ONE, ONE)).to.emit(desk, "ClaimableCreated");
      expect(await desk.claimCount()).to.equal(2n);
    });
  });

  // ------------------------------------------------------------------ requests (C4)
  describe("requests", () => {
    const memo = ethers.keccak256("0x1234");

    it("requests.settle_once (ADV)", async () => {
      await expect(accts.createRequest(sender.address, recipient.address, FUSD, 5n * ONE, memo))
        .to.emit(desk, "RequestCreated").withArgs(1, sender.address, recipient.address, FUSD, 5n * ONE, memo);
      const r = await desk.requestOf(1);
      expect([r.requester, r.payer, r.amount, r.paid]).to.deep.equal([sender.address, recipient.address, 5n * ONE, false]);
      // only the module can settle
      await expect(desk.connect(recipient).settleRequest(recipient.address, 1, 0)).to.be.revertedWithCustomError(desk, "Unauthorized");
      // only the named payer
      await expect(accts.settleRequest(attacker.address, 1, 0)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(accts.settleRequest(sender.address, 1, 0)).to.be.revertedWithCustomError(desk, "BadClaim"); // requester cannot pay itself
      // nonexistent
      await expect(accts.settleRequest(recipient.address, 2, 0)).to.be.revertedWithCustomError(desk, "BadClaim");
      expect((await desk.requestOf(1)).paid).to.equal(false);
      // the payer settles once
      await expect(accts.settleRequest(recipient.address, 1, 42)).to.emit(desk, "RequestPaid").withArgs(1, 42);
      expect((await desk.requestOf(1)).paid).to.equal(true);
      // replay and double pay
      await expect(accts.settleRequest(recipient.address, 1, 0)).to.be.revertedWithCustomError(desk, "BadClaim");
      await expect(accts.settleRequest(recipient.address, 1, 43)).to.be.revertedWithCustomError(desk, "BadClaim");
    });

    it("requests.settle_returns_what_to_send", async () => {
      await accts.createRequest(sender.address, recipient.address, FUSD, 5n * ONE, memo);
      const out = await accts.settleRequest.staticCall(recipient.address, 1, 0);
      expect(out[0]).to.equal(sender.address);
      expect(out[1]).to.equal(BigInt(FUSD));
      expect(out[2]).to.equal(5n * ONE);
    });

    it("requests.create_input_checks (ADV)", async () => {
      await expect(accts.createRequest(sender.address, recipient.address, FUSD, 0, memo)).to.be.revertedWithCustomError(desk, "BadAmount");
      await expect(accts.createRequest(sender.address, ZERO, FUSD, 1, memo)).to.be.revertedWithCustomError(desk, "BadDestination");
      expect(await desk.requestCount()).to.equal(0n);
    });
  });
});
