const { expect } = require("chai");
const { ethers } = require("hardhat");

const ONE = ethers.parseEther("1");

describe("Vault", function () {
  async function deployVault() {
    const [owner, alice, bob, mallory] = await ethers.getSigners();
    const Vault = await ethers.getContractFactory("Vault");
    const vault = await Vault.deploy();
    return { vault, owner, alice, bob, mallory };
  }

  describe("deposit / withdraw basics", () => {
    it("lets a user deposit and see their balance go up", async () => {
      const { vault, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      expect(await vault.balances(alice.address)).to.equal(ONE);
      expect(await vault.totalDeposits()).to.equal(ONE);
    });

    it("withdraw decreases balance and pays out the exact amount", async () => {
      const { vault, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      const half = ONE / 2n;
      await expect(vault.connect(alice).withdraw(half)).to.changeEtherBalances(
        [alice, vault],
        [half, -half]
      );
      expect(await vault.balances(alice.address)).to.equal(half);
      expect(await vault.totalDeposits()).to.equal(half);
    });

    it("reverts with InsufficientBalance instead of underflowing", async () => {
      const { vault, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      await expect(vault.connect(alice).withdraw(ONE + 1n))
        .to.be.revertedWithCustomError(vault, "InsufficientBalance")
        .withArgs(ONE + 1n, ONE);
      expect(await vault.balances(alice.address)).to.equal(ONE);
    });

    it("cannot withdraw funds that belong to someone else", async () => {
      const { vault, alice, bob } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      await expect(vault.connect(bob).withdraw(1n)).to.be.revertedWithCustomError(
        vault,
        "InsufficientBalance"
      );
    });

    it("rejects zero-value deposit/withdraw", async () => {
      const { vault, alice } = await deployVault();
      await expect(vault.connect(alice).deposit({ value: 0 })).to.be.revertedWithCustomError(vault, "ZeroAmount");
      await expect(vault.connect(alice).withdraw(0)).to.be.revertedWithCustomError(vault, "ZeroAmount");
    });

    it("reverts and keeps state if the recipient rejects ETH", async () => {
      const { vault } = await deployVault();
      const R = await (await ethers.getContractFactory("RejectEther")).deploy();
      await R.callDeposit(await vault.getAddress(), { value: ONE });
      await expect(R.callWithdraw(await vault.getAddress(), ONE)).to.be.revertedWithCustomError(vault, "TransferFailed");
      expect(await vault.balances(await R.getAddress())).to.equal(ONE);
    });
  });

  describe("reentrancy", () => {
    async function setup() {
      const ctx = await deployVault();
      // victims fund the vault
      await ctx.vault.connect(ctx.alice).deposit({ value: ONE * 5n });
      await ctx.vault.connect(ctx.bob).deposit({ value: ONE * 5n });
      const Attacker = await ethers.getContractFactory("ReentrantAttacker");
      const attacker = await Attacker.connect(ctx.mallory).deploy(await ctx.vault.getAddress());
      return { ...ctx, attacker };
    }

    it("attacker cannot drain more than it deposited", async () => {
      const { vault, attacker, mallory } = await setup();
      const before = await ethers.provider.getBalance(await vault.getAddress());
      // The re-entrant call reverts; the attacker swallows it with try/catch,
      // so the outer withdraw still succeeds for exactly its own deposit.
      await attacker.connect(mallory).attack({ value: ONE });
      const after = await ethers.provider.getBalance(await vault.getAddress());

      expect(await attacker.reentries()).to.equal(1n);
      expect(await attacker.lastReentryFailed()).to.equal(true);
      expect(after).to.equal(before); // deposited 1, withdrew 1, nothing stolen
      expect(await ethers.provider.getBalance(await attacker.getAddress())).to.equal(ONE);
      expect(await vault.balances(await attacker.getAddress())).to.equal(0n);
    });
  });

  describe("access control", () => {
    it("non-owner cannot call emergencyWithdraw / admin functions", async () => {
      const { vault, mallory } = await deployVault();
      await expect(vault.connect(mallory).emergencyWithdraw()).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(mallory).pause()).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(mallory).setMaxWithdrawal(1)).to.be.revertedWithCustomError(vault, "NotOwner");
      await expect(vault.connect(mallory).transferOwnership(mallory.address)).to.be.revertedWithCustomError(vault, "NotOwner");
    });

    it("tx.origin phishing via a relay contract no longer works", async () => {
      const { vault, owner, mallory } = await deployVault();
      const Relay = await ethers.getContractFactory("PhishingRelay");
      const relay = await Relay.deploy(await vault.getAddress(), mallory.address);
      // owner (tx.origin) is tricked into calling the relay
      await expect(relay.connect(owner).poke()).to.be.revertedWithCustomError(vault, "NotOwner");
      expect(await vault.owner()).to.equal(owner.address);
      expect(await vault.pendingOwner()).to.equal(ethers.ZeroAddress);
    });

    it("emergencyWithdraw never touches user funds; sweeps only surplus", async () => {
      const { vault, owner, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      await expect(vault.emergencyWithdraw()).to.be.revertedWithCustomError(vault, "NothingToSweep");

      await (await ethers.getContractFactory("ForceSend")).deploy(await vault.getAddress(), { value: ONE / 4n });
      await expect(vault.emergencyWithdraw()).to.changeEtherBalance(owner, ONE / 4n);

      expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(ONE);
      await expect(vault.connect(alice).withdraw(ONE)).to.changeEtherBalance(alice, ONE);
    });

    it("invariant: contract balance >= sum of balances after mixed activity", async () => {
      const { vault, alice, bob } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE * 3n });
      await vault.connect(bob).deposit({ value: ONE });
      await vault.connect(alice).withdraw(ONE);
      const sum = (await vault.balances(alice.address)) + (await vault.balances(bob.address));
      expect(await vault.totalDeposits()).to.equal(sum);
      expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(sum);
    });
  });

  describe("events", () => {
    it("emits Deposited and Withdrawn with new balance", async () => {
      const { vault, alice } = await deployVault();
      await expect(vault.connect(alice).deposit({ value: ONE }))
        .to.emit(vault, "Deposited").withArgs(alice.address, ONE, ONE);
      await expect(vault.connect(alice).withdraw(ONE / 4n))
        .to.emit(vault, "Withdrawn").withArgs(alice.address, ONE / 4n, (ONE * 3n) / 4n);
    });
  });

  describe("withdrawal limit", () => {
    it("is unlimited by default, then enforced once set", async () => {
      const { vault, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE * 2n });
      await vault.setMaxWithdrawal(ONE / 2n);
      await expect(vault.connect(alice).withdraw(ONE))
        .to.be.revertedWithCustomError(vault, "ExceedsWithdrawalLimit")
        .withArgs(ONE, ONE / 2n);
      await expect(vault.connect(alice).withdraw(ONE / 2n)).to.not.be.reverted;
    });

    it("emits MaxWithdrawalUpdated", async () => {
      const { vault } = await deployVault();
      await expect(vault.setMaxWithdrawal(5)).to.emit(vault, "MaxWithdrawalUpdated").withArgs(ethers.MaxUint256, 5);
    });
  });

  describe("pause", () => {
    it("blocks deposit and withdraw while paused, resumes after unpause", async () => {
      const { vault, alice } = await deployVault();
      await vault.connect(alice).deposit({ value: ONE });
      await expect(vault.pause()).to.emit(vault, "Paused");
      await expect(vault.connect(alice).deposit({ value: 1 })).to.be.revertedWithCustomError(vault, "EnforcedPause");
      await expect(vault.connect(alice).withdraw(1)).to.be.revertedWithCustomError(vault, "EnforcedPause");
      await expect(vault.unpause()).to.emit(vault, "Unpaused");
      await expect(vault.connect(alice).withdraw(1)).to.not.be.reverted;
    });

    it("rejects double pause / unpause when not paused", async () => {
      const { vault } = await deployVault();
      await expect(vault.unpause()).to.be.revertedWithCustomError(vault, "ExpectedPause");
      await vault.pause();
      await expect(vault.pause()).to.be.revertedWithCustomError(vault, "EnforcedPause");
    });
  });

  describe("two-step ownership", () => {
    it("completes transfer → accept, and old owner loses rights", async () => {
      const { vault, owner, bob } = await deployVault();
      await expect(vault.transferOwnership(bob.address))
        .to.emit(vault, "OwnershipTransferStarted").withArgs(owner.address, bob.address);
      expect(await vault.owner()).to.equal(owner.address); // not yet
      await expect(vault.connect(bob).acceptOwnership())
        .to.emit(vault, "OwnershipTransferred").withArgs(owner.address, bob.address);
      expect(await vault.owner()).to.equal(bob.address);
      expect(await vault.pendingOwner()).to.equal(ethers.ZeroAddress);
      await expect(vault.pause()).to.be.revertedWithCustomError(vault, "NotOwner");
    });

    it("only the pending owner can accept; zero address rejected", async () => {
      const { vault, bob, mallory } = await deployVault();
      await expect(vault.transferOwnership(ethers.ZeroAddress)).to.be.revertedWithCustomError(vault, "ZeroAddress");
      await vault.transferOwnership(bob.address);
      await expect(vault.connect(mallory).acceptOwnership()).to.be.revertedWithCustomError(vault, "NotPendingOwner");
    });

    it("owner can overwrite a pending nomination", async () => {
      const { vault, bob, mallory } = await deployVault();
      await vault.transferOwnership(bob.address);
      await vault.transferOwnership(mallory.address);
      await expect(vault.connect(bob).acceptOwnership()).to.be.revertedWithCustomError(vault, "NotPendingOwner");
      await vault.connect(mallory).acceptOwnership();
      expect(await vault.owner()).to.equal(mallory.address);
    });
  });
});
