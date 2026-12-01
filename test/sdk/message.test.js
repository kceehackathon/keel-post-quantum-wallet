"use strict";
const { expect } = require("chai");
const { ethers, sdk, det, hre, rpc } = require("../helpers");

describe("sdk/message: encoding agrees byte for byte with contracts/base/PqMessage.sol", function () {
  let H, snap, chainId;
  before(async () => {
    snap = await rpc("evm_snapshot");
    H = await (await ethers.getContractFactory("PqAuthHarness")).deploy();
    chainId = (await ethers.provider.getNetwork()).chainId;
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  const rndAddr = (l) => ethers.getAddress(sdk.hex(det("addr/" + l, 20)));
  const rnd32 = (l) => sdk.hex(det("w/" + l));

  const cases = [
    { name: "ordinary values", chainId: 9800n, nonce: 7n, deadlineBlock: 123456789n },
    { name: "zero values", chainId: 0n, nonce: 0n, deadlineBlock: 0n },
    { name: "max nonce and deadline", chainId: 2n ** 256n - 1n, nonce: 2n ** 256n - 1n, deadlineBlock: 2n ** 64n - 1n },
    { name: "hardhat chain id", chainId: 31337n, nonce: 2n ** 200n + 5n, deadlineBlock: 1n },
  ];
  for (const c of cases) {
    it(`pure encoder: ${c.name}`, async () => {
      const f = { ...c, verifyingContract: rndAddr("v" + c.name), account: rndAddr("a" + c.name), actionType: sdk.actionType("WITHDRAW"), payloadHash: rnd32("p" + c.name) };
      const js = sdk.hex(sdk.encodeMessage(f));
      const sol = await H.encodeWithChain(f.chainId, f.verifyingContract, f.account, f.actionType, f.payloadHash, f.nonce, f.deadlineBlock);
      expect(js).to.equal(sol);
      expect(sdk.unhex(js).length).to.equal(sdk.MESSAGE_LENGTH);
      expect(sdk.MESSAGE_LENGTH).to.equal(187);
    });
  }

  it("on-chain encoder with the real chain id and address(this) equals the SDK output", async () => {
    const account = rndAddr("acct"), actionType = sdk.actionType("SEND"), payloadHash = rnd32("payload");
    const sol = await H.messageFor(account, actionType, payloadHash, 42n, 1000n);
    const js = sdk.hex(sdk.encodeMessage({ chainId, verifyingContract: await H.getAddress(), account, actionType, payloadHash, nonce: 42n, deadlineBlock: 1000n }));
    expect(sol).to.equal(js);
  });

  it("field layout: tag, chain id, contract, account, action type, payload hash, nonce, deadline at fixed offsets", () => {
    const f = { chainId: 9800n, verifyingContract: rndAddr("lv"), account: rndAddr("la"), actionType: sdk.actionType("X"), payloadHash: rnd32("lp"), nonce: 5n, deadlineBlock: 77n };
    const m = sdk.encodeMessage(f);
    const hexOf = (a, b) => sdk.hex(m.slice(a, b));
    expect(Buffer.from(m.slice(0, 11)).toString("ascii")).to.equal("QDAY/MSG/v1");
    expect(BigInt(hexOf(11, 43))).to.equal(9800n);
    expect(ethers.getAddress(hexOf(43, 63))).to.equal(f.verifyingContract);
    expect(ethers.getAddress(hexOf(63, 83))).to.equal(f.account);
    expect(hexOf(83, 115)).to.equal(f.actionType);
    expect(hexOf(115, 147)).to.equal(f.payloadHash);
    expect(BigInt(hexOf(147, 179))).to.equal(5n);
    expect(BigInt(hexOf(179, 187))).to.equal(77n);
  });

  it("every field changes the encoding (no field is ignored)", () => {
    const base = { chainId: 1n, verifyingContract: rndAddr("v"), account: rndAddr("a"), actionType: sdk.actionType("A"), payloadHash: rnd32("p"), nonce: 1n, deadlineBlock: 1n };
    const ref = sdk.hex(sdk.encodeMessage(base));
    const variants = { chainId: 2n, verifyingContract: rndAddr("v2"), account: rndAddr("a2"), actionType: sdk.actionType("B"), payloadHash: rnd32("p2"), nonce: 2n, deadlineBlock: 2n };
    for (const [k, v] of Object.entries(variants)) expect(sdk.hex(sdk.encodeMessage({ ...base, [k]: v })), k).to.not.equal(ref);
  });

  it("rejects malformed field sizes", () => {
    const f = { chainId: 1n, verifyingContract: rndAddr("v"), account: rndAddr("a"), actionType: sdk.actionType("A"), payloadHash: rnd32("p"), nonce: 1n, deadlineBlock: 1n };
    expect(() => sdk.encodeMessage({ ...f, account: "0x1234" })).to.throw(RangeError);
    expect(() => sdk.encodeMessage({ ...f, payloadHash: "0x1234" })).to.throw(RangeError);
    expect(() => sdk.encodeMessage({ ...f, deadlineBlock: 2n ** 64n })).to.throw(RangeError);
  });
});
