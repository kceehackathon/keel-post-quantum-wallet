"use strict";
const { expect } = require("chai");
const { ethers, rpc, sdk, det, testKey, withMocks, signAndRegister, flipBit } = require("../helpers");

const coder = ethers.AbiCoder.defaultAbiCoder();
const erc20 = new ethers.Interface(["function transfer(address,uint256) returns (bool)"]);
const DAY = 24 * 3600;

describe("base/Quorum: k-of-n ML-DSA-87 approvals with hash tickets", function () {
  const ctx = withMocks();
  let chainId, token, sink, members, F;

  before(async () => {
    chainId = (await ethers.provider.getNetwork()).chainId;
    token = await (await ethers.getContractFactory("TestToken")).deploy("T", "T");
    [, , , sink] = await ethers.getSigners();
    members = [0, 1, 2].map((i) => ({
      kp: testKey("quorum-m" + i),
      tree: new sdk.TicketTree({ seed: det("quorum-t" + i), treeId: det("quorum-tid" + i, 16), chainId, height: 10 }),
    }));
    F = await ethers.getContractFactory("Quorum");
  });

  const memberStruct = (ms = members) => ms.map((m) => ({ pkHash: ethers.keccak256(sdk.hex(m.kp.publicKey)), ticketRoot: sdk.hex(m.tree.root), treeId: sdk.hex(m.tree.treeId) }));
  const deployQ = async (k = 2, ms = members) => {
    const Q = await F.deploy(memberStruct(ms), k);
    await token.mint(await Q.getAddress(), 1000n);
    return Q;
  };
  const contentFor = (amount = 250n, target) =>
    coder.encode(["tuple(address target,uint256 value,bytes data)[]"], [[{ target: target ?? token.target, value: 0n, data: erc20.encodeFunctionData("transfer", [sink.address, amount]) }]]);
  const pk = (m) => sdk.hex(members[m].kp.publicKey);
  const msgFor = async (Q, tag, p, content) =>
    sdk.unhex(ethers.solidityPacked(["string", "uint256", "address", "uint64", "bytes32"], [tag, chainId, await Q.getAddress(), p, ethers.keccak256(content)]));
  const sigFor = async (Q, m, tag, p, content, key = members[m].kp) => sdk.hex(await signAndRegister(ctx, key, await msgFor(Q, tag, p, content)));
  const propose = async (Q, m, content) => {
    const p = await Q.propCount();
    return Q.propose(content, m, pk(m), await sigFor(Q, m, "QDAY/QPROP/v1", p, content));
  };
  const approvalIn = async (Q, m, p, content, over = {}) => ({
    p, m, pk: pk(m), sig: await sigFor(Q, m, "QDAY/QAPP/v1", p, content),
    x: sdk.hex(members[m].tree.x(2 * Number(p))), path: sdk.hex(members[m].tree.path(2 * Number(p))), ...over,
  });
  const cancel = async (Q, m, p, content) => Q.cancel(p, m, pk(m), await sigFor(Q, m, "QDAY/QCAN/v1", p, content));
  const advance = async (s) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine", []); };

  describe("construction", () => {
    it("accepts valid parameters and exposes them", async () => {
      const Q = await deployQ(2);
      expect(await Q.k()).to.equal(2n);
      expect(await Q.memberCount()).to.equal(3n);
    });
    it("rejects k = 0 and k > n", async () => {
      await expect(F.deploy(memberStruct(), 0)).to.be.revertedWithCustomError(F, "InvalidThreshold");
      await expect(F.deploy(memberStruct(), 4)).to.be.revertedWithCustomError(F, "InvalidThreshold");
    });
    it("rejects a duplicate member (one key could otherwise count twice) and a zero key hash", async () => {
      const ms = memberStruct();
      await expect(F.deploy([ms[0], ms[1], { ...ms[2], pkHash: ms[0].pkHash }], 2)).to.be.revertedWithCustomError(F, "DuplicateMember");
      await expect(F.deploy([ms[0], { ...ms[1], pkHash: ethers.ZeroHash }], 1)).to.be.revertedWithCustomError(F, "DuplicateMember");
    });
    it("rejects more than 32 members", async () => {
      const many = Array.from({ length: 33 }, (_, i) => ({ pkHash: ethers.keccak256(ethers.toBeHex(i + 1, 32)), ticketRoot: ethers.ZeroHash, treeId: "0x" + "00".repeat(16) }));
      await expect(F.deploy(many, 17)).to.be.revertedWithCustomError(F, "TooManyMembers");
    });
  });

  describe("threshold, delay and execution (2 of 3)", () => {
    let Q, content;
    before(async () => { Q = await deployQ(2); content = contentFor(250n); });

    it("a member proposes; a non-member index, a wrong key and a bad signature are refused", async () => {
      const p = await Q.propCount();
      const goodSig = await sigFor(Q, 0, "QDAY/QPROP/v1", p, content);
      await expect(Q.propose(content, 3, pk(0), goodSig)).to.be.revertedWithCustomError(Q, "BadMember");
      await expect(Q.propose(content, 1, pk(0), goodSig)).to.be.revertedWithCustomError(Q, "BadKey"); // member 0's key presented as member 1
      await expect(Q.propose(content, 0, pk(0), sdk.hex(flipBit(sdk.unhex(goodSig), 500)))).to.be.revertedWithCustomError(Q, "BadSig");
      await expect(Q.propose(content, 0, pk(0), "0x" + "00".repeat(10))).to.be.revertedWithCustomError(Q, "BadLength");
      await expect(Q.propose(content, 0, pk(0), goodSig)).to.emit(Q, "Proposed");
      expect((await Q.props(0)).state).to.equal(1n);
    });

    it("one approval is not enough, even after the delay", async () => {
      await (await Q.approve(await approvalIn(Q, 0, 0n, content))).wait();
      await advance(DAY + 1);
      await expect(Q.execute(0, content)).to.be.revertedWithCustomError(Q, "NotReady");
    });

    it("the same member cannot approve twice (duplicate signer)", async () => {
      await expect(Q.approve(await approvalIn(Q, 0, 0n, content))).to.be.revertedWithCustomError(Q, "Already");
    });

    it("a ticket for another proposal id, or another member's ticket, does not count", async () => {
      await expect(Q.approve(await approvalIn(Q, 1, 0n, content, { x: sdk.hex(members[1].tree.x(2)), path: sdk.hex(members[1].tree.path(2)) })))
        .to.be.revertedWithCustomError(Q, "BadTicket"); // index 2 = proposal 1's ticket
      await expect(Q.approve(await approvalIn(Q, 1, 0n, content, { x: sdk.hex(members[2].tree.x(0)), path: sdk.hex(members[2].tree.path(0)) })))
        .to.be.revertedWithCustomError(Q, "BadTicket"); // member 2's ticket presented by member 1
      await expect(Q.approve(await approvalIn(Q, 1, 0n, content, { x: sdk.hex(members[1].tree.x(1)), path: sdk.hex(members[1].tree.path(1)) })))
        .to.be.revertedWithCustomError(Q, "BadTicket"); // the odd (cancel) leaf cannot approve
    });

    it("an approval needs a valid signature: wrong key, tampered, or over the wrong content", async () => {
      const a = await approvalIn(Q, 1, 0n, content);
      await expect(Q.approve({ ...a, pk: pk(2) })).to.be.revertedWithCustomError(Q, "BadKey");
      await expect(Q.approve({ ...a, sig: sdk.hex(flipBit(sdk.unhex(a.sig), 900)) })).to.be.revertedWithCustomError(Q, "BadSig");
      const other = contentFor(999n);
      await expect(Q.approve({ ...a, sig: await sigFor(Q, 1, "QDAY/QAPP/v1", 0n, other) })).to.be.revertedWithCustomError(Q, "BadSig");
    });

    it("the second approval makes it executable only after the delay; wrong content is refused", async () => {
      await (await Q.approve(await approvalIn(Q, 1, 0n, content))).wait();
      await expect(Q.execute(0, contentFor(251n))).to.be.revertedWithCustomError(Q, "NotReady");
      expect((await Q.props(0)).approvals).to.equal(0b011n);
      // the delay already passed in an earlier step of this suite (time was advanced), so execution is now allowed
      await expect(Q.execute(0, content)).to.emit(Q, "Executed");
      expect(await token.balanceOf(sink.address)).to.equal(250n);
      expect((await Q.props(0)).state).to.equal(2n);
    });

    it("an executed proposal cannot run again, be approved, or be cancelled", async () => {
      await expect(Q.execute(0, content)).to.be.revertedWithCustomError(Q, "NotReady");
      await expect(Q.approve(await approvalIn(Q, 2, 0n, content))).to.be.revertedWithCustomError(Q, "NotPending");
      await expect(cancel(Q, 2, 0n, content)).to.be.revertedWithCustomError(Q, "NotPending");
    });

    it("execution is refused before the delay even with k approvals", async () => {
      const c = contentFor(10n);
      await (await propose(Q, 2, c)).wait(); // proposal 1
      await (await Q.approve(await approvalIn(Q, 0, 1n, c))).wait();
      await (await Q.approve(await approvalIn(Q, 2, 1n, c))).wait();
      await expect(Q.execute(1, c)).to.be.revertedWithCustomError(Q, "NotReady");
      await advance(DAY + 1);
      await expect(Q.execute(1, c)).to.emit(Q, "Executed");
    });

    it("a call that fails reverts the whole execution and the proposal stays pending", async () => {
      const c = contentFor(5000n); // more than the quorum holds
      await (await propose(Q, 0, c)).wait(); // proposal 2
      await (await Q.approve(await approvalIn(Q, 0, 2n, c))).wait();
      await (await Q.approve(await approvalIn(Q, 1, 2n, c))).wait();
      await advance(DAY + 1);
      await expect(Q.execute(2, c)).to.be.revertedWithCustomError(Q, "CallFailed").withArgs(0n);
      expect((await Q.props(2)).state).to.equal(1n);
    });

    it("a proposal whose call targets the quorum itself cannot execute", async () => {
      const c = coder.encode(["tuple(address target,uint256 value,bytes data)[]"], [[{ target: await Q.getAddress(), value: 0n, data: "0x" }]]);
      await (await propose(Q, 0, c)).wait(); // proposal 3
      await (await Q.approve(await approvalIn(Q, 0, 3n, c))).wait();
      await (await Q.approve(await approvalIn(Q, 1, 3n, c))).wait();
      await advance(DAY + 1);
      await expect(Q.execute(3, c)).to.be.revertedWithCustomError(Q, "CallFailed");
    });
  });

  describe("cancel and postpone (2 of 3: one cancel postpones once, n-k+1 = 2 cancels kill)", () => {
    let Q, content;
    before(async () => { Q = await deployQ(2); content = contentFor(100n); });

    it("one cancel postpones execution by another full delay, once", async () => {
      await (await propose(Q, 0, content)).wait();
      await (await Q.approve(await approvalIn(Q, 0, 0n, content))).wait();
      await (await Q.approve(await approvalIn(Q, 1, 0n, content))).wait();
      await advance(DAY - 3600); // 23 h in
      await (await cancel(Q, 2, 0n, content)).wait();
      let pr = await Q.props(0);
      expect(pr.state).to.equal(1n);
      expect(pr.postponed).to.equal(1n);
      const eta = pr.eta;
      await advance(2 * 3600); // 25 h after proposing: the original eta has passed, the postponed one has not
      await expect(Q.execute(0, content)).to.be.revertedWithCustomError(Q, "NotReady");
      expect(await Q.k()).to.equal(2n);
      const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
      expect(eta).to.be.greaterThan(now);
    });

    it("the same member cannot cancel twice", async () => {
      await expect(cancel(Q, 2, 0n, content)).to.be.revertedWithCustomError(Q, "Already");
    });

    it("a cancel by a non-member index or with a wrong key is refused", async () => {
      await expect(Q.cancel(0, 3, pk(0), "0x")).to.be.revertedWithCustomError(Q, "BadMember");
      await expect(Q.cancel(0, 1, pk(0), "0x")).to.be.revertedWithCustomError(Q, "BadKey");
    });

    it("the postponed proposal executes once its new delay passes", async () => {
      await advance(DAY);
      await expect(Q.execute(0, content)).to.emit(Q, "Executed");
    });

    it("a second distinct cancel (n - k + 1 = 2) kills a proposal; afterwards approve and execute fail", async () => {
      const c = contentFor(7n);
      await (await propose(Q, 1, c)).wait(); // proposal 1
      await (await Q.approve(await approvalIn(Q, 0, 1n, c))).wait();
      await (await Q.approve(await approvalIn(Q, 1, 1n, c))).wait();
      await (await cancel(Q, 2, 1n, c)).wait();
      expect((await Q.props(1)).state).to.equal(1n);
      await expect(cancel(Q, 0, 1n, c)).to.emit(Q, "Cancelled").withArgs(1n);
      expect((await Q.props(1)).state).to.equal(3n);
      await advance(3 * DAY);
      await expect(Q.execute(1, c)).to.be.revertedWithCustomError(Q, "NotReady");
      await expect(Q.approve(await approvalIn(Q, 2, 1n, c))).to.be.revertedWithCustomError(Q, "NotPending");
    });

    it("with k = n (3 of 3) a single cancel already kills (blocking minority = 1)", async () => {
      const Q3 = await deployQ(3);
      const c = contentFor(1n);
      await (await propose(Q3, 0, c)).wait();
      await expect(cancel(Q3, 1, 0n, c)).to.emit(Q3, "Cancelled");
      expect((await Q3.props(0)).state).to.equal(3n);
    });
  });

  describe("signatures are bound to the quorum, the proposal and the chain", () => {
    it("a signature for one quorum is useless at another quorum with the same members", async () => {
      const QA = await deployQ(2), QB = await deployQ(2);
      const c = contentFor(1n);
      const p = await QA.propCount();
      const sigA = await sigFor(QA, 0, "QDAY/QPROP/v1", p, c);
      await expect(QB.propose(c, 0, pk(0), sigA)).to.be.revertedWithCustomError(QB, "BadSig");
      await expect(QA.propose(c, 0, pk(0), sigA)).to.emit(QA, "Proposed");
    });
    it("a proposal signature cannot be reused as an approval or a cancel (different tags)", async () => {
      const Q = await deployQ(2);
      const c = contentFor(1n);
      const sigProp = await sigFor(Q, 0, "QDAY/QPROP/v1", 0n, c);
      await Q.propose(c, 0, pk(0), sigProp);
      const a = await approvalIn(Q, 0, 0n, c);
      await expect(Q.approve({ ...a, sig: sigProp })).to.be.revertedWithCustomError(Q, "BadSig");
      await expect(Q.cancel(0, 0, pk(0), sigProp)).to.be.revertedWithCustomError(Q, "BadSig");
    });
    it("the signature on the wrong chain id (message built for 9800) is refused", async () => {
      const Q = await deployQ(2);
      const c = contentFor(1n);
      const wrong = sdk.unhex(ethers.solidityPacked(["string", "uint256", "address", "uint64", "bytes32"], ["QDAY/QPROP/v1", 9800n, await Q.getAddress(), 0n, ethers.keccak256(c)]));
      const sig = sdk.hex(await signAndRegister(ctx, members[0].kp, wrong));
      await expect(Q.propose(c, 0, pk(0), sig)).to.be.revertedWithCustomError(Q, "BadSig");
    });
  });

  describe("precompile failure modes", () => {
    it("empty, zero word and revert all stop a proposal", async () => {
      const Q = await deployQ(2);
      const c = contentFor(1n);
      const sig = await sigFor(Q, 0, "QDAY/QPROP/v1", 0n, c);
      await sdk.mock.setMode(ctx, sdk.mock.Mode.Empty);
      await expect(Q.propose(c, 0, pk(0), sig)).to.be.revertedWithCustomError(Q, "PrecompileUnavailable");
      await sdk.mock.setMode(ctx, sdk.mock.Mode.ZeroWord);
      await expect(Q.propose(c, 0, pk(0), sig)).to.be.revertedWithCustomError(Q, "BadSig");
      await sdk.mock.setMode(ctx, sdk.mock.Mode.Revert);
      await expect(Q.propose(c, 0, pk(0), sig)).to.be.revertedWithCustomError(Q, "PrecompileUnavailable");
      expect(await Q.propCount()).to.equal(0n);
    });
  });
});
