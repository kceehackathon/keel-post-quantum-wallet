"use strict";
const { expect } = require("chai");
const { ethers, rpc, sdk, det } = require("../helpers");

describe("base/SpendLimits", function () {
  let L, snap, key;
  before(async () => {
    snap = await rpc("evm_snapshot");
    L = await (await ethers.getContractFactory("SpendLimitsHarness")).deploy();
    key = ethers.Wallet.createRandom().address;
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  it("reverts NoCap when no cap is configured", async () => {
    await expect(L.spend(key, 1)).to.be.revertedWithCustomError(L, "NoCap");
    expect(await L.remaining(key)).to.equal(0n);
  });

  it("allows spends up to the cap within a window, then CapExceeded; remaining tracks it", async () => {
    await L.setCap(key, 1000, 86400);
    await L.spend(key, 400);
    await L.spend(key, 600);
    expect(await L.remaining(key)).to.equal(0n);
    await expect(L.spend(key, 1)).to.be.revertedWithCustomError(L, "CapExceeded");
  });

  it("a single amount above the cap is refused outright", async () => {
    await expect(L.spend(key, 1001)).to.be.revertedWithCustomError(L, "CapExceeded");
    await expect(L.spend(key, ethers.MaxUint256)).to.be.revertedWithCustomError(L, "CapExceeded");
  });

  it("the window resets in the next period", async () => {
    await rpc("evm_increaseTime", [86400 + 1]);
    await rpc("evm_mine", []);
    expect(await L.remaining(key)).to.equal(1000n);
    await L.spend(key, 1000);
  });

  it("keys are independent", async () => {
    const k2 = ethers.Wallet.createRandom().address;
    await L.setCap(k2, 5, 86400); // a long window: on a loaded machine a 60 s window could roll over between the two spends
    await L.spend(k2, 5);
    await expect(L.spend(k2, 1)).to.be.revertedWithCustomError(L, "CapExceeded");
  });
});

describe("base/SealedClock: stall-safe posting time", function () {
  let C, snap;
  before(async () => {
    snap = await rpc("evm_snapshot");
    C = await (await ethers.getContractFactory("SealedClockHarness")).deploy();
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  it("a post in a stale-timestamp block is sealed by the next touch, whose later timestamp exposes it", async () => {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const T = now + 1000; // a deadline
    await rpc("evm_setNextBlockTimestamp", [T - 100]);
    const r1 = await (await C.touch()).wait(); // honest touch
    await rpc("evm_setNextBlockTimestamp", [T - 99]);
    await (await C.tick()).wait(); // seals block r1
    expect(await C.sealedTime(r1.blockNumber)).to.equal(BigInt(T - 99));
    // a stall: the next block carries a STALE time (T - 98) although real time is past T; it is a touch
    await rpc("evm_setNextBlockTimestamp", [T - 98]);
    const r2 = await (await C.touch()).wait();
    const ownTs = (await ethers.provider.getBlock(r2.blockNumber)).timestamp;
    expect(await C.sealedTime(r2.blockNumber)).to.equal(0n); // not sealed yet
    await rpc("evm_setNextBlockTimestamp", [T + 61]);
    await (await C.tick()).wait();
    const sealed = await C.sealedTime(r2.blockNumber);
    expect(ownTs).to.be.lessThanOrEqual(T); // naive rule (own block time <= T) would accept it
    expect(sealed).to.equal(BigInt(T + 61)); // sealed rule sees it was only sealed after T
  });

  it("two touches in one block seal once; a block that was never touched has no sealed time", async () => {
    await rpc("evm_setAutomine", [false]);
    const a = await C.touch();
    const b = await C.touch();
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const [ra, rb] = [await a.wait(), await b.wait()];
    expect(ra.blockNumber).to.equal(rb.blockNumber);
    await rpc("evm_mine", []);
    expect(await C.sealedTime(ra.blockNumber)).to.equal(0n); // mining an empty block is not a touch
    await (await C.tick()).wait();
    expect(await C.sealedTime(ra.blockNumber)).to.not.equal(0n);
    expect(await C.sealedTime(1)).to.equal(0n);
  });
});

describe("base/Tickets: index-bound hash tickets", function () {
  let T, snap, tree, chainId;
  before(async () => {
    snap = await rpc("evm_snapshot");
    T = await (await ethers.getContractFactory("TicketsHarness")).deploy();
    chainId = (await ethers.provider.getNetwork()).chainId;
    tree = new sdk.TicketTree({ seed: det("tk-seed"), treeId: det("tk-id", 16), chainId, height: 10 });
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  it("the contract recomputes exactly the SDK tree root for several indices", async () => {
    for (const i of [0, 1, 37, 511, 1023]) {
      expect(await T.rootOf(sdk.hex(tree.treeId), i, sdk.hex(tree.x(i)), sdk.hex(tree.path(i)))).to.equal(sdk.hex(tree.root));
    }
  });

  it("a ticket only opens its own index, tree id and path", async () => {
    const args = (i, x, p, id = tree.treeId) => [sdk.hex(id), i, sdk.hex(x), sdk.hex(p)];
    expect(await T.rootOf(...args(38, tree.x(37), tree.path(37)))).to.not.equal(sdk.hex(tree.root));
    expect(await T.rootOf(...args(37, tree.x(38), tree.path(37)))).to.not.equal(sdk.hex(tree.root));
    expect(await T.rootOf(...args(37, tree.x(37), tree.path(37), det("other-id", 16)))).to.not.equal(sdk.hex(tree.root));
  });

  it("refuses a path that is not a multiple of 32 bytes or longer than 32 levels", async () => {
    await expect(T.rootOf(sdk.hex(tree.treeId), 0, sdk.hex(tree.x(0)), "0x" + "00".repeat(33))).to.be.revertedWithCustomError(T, "BadPathLength");
    await expect(T.rootOf(sdk.hex(tree.treeId), 0, sdk.hex(tree.x(0)), "0x" + "00".repeat(32 * 33))).to.be.revertedWithCustomError(T, "BadPathLength");
  });
});
