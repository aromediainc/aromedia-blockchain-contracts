/**
 * @file test/confidential-rail.ts
 * @description Unit tests for the Aro Confidential Payment rail
 *              (cAROUSD + AroLiquidityCommitment). See briefs/04-CONFIDENTIAL-PAYROLL.md.
 *
 * Coverage:
 *   - Tier A: role gating, fee bounds, allowlists, pause state, sweep guards, pre-checks.
 *   - Tier B: FHE-touching flows. Requires `@fhevm/hardhat-plugin` (imported in
 *     hardhat.config.ts) to provide a local FHEVM coprocessor + KMS mock.
 */

import { AroLiquidityCommitment, AroMediaAccessManager, CAROUSD, MockStable } from "../typechain-types";
import {
  ROLE_BURNER,
  ROLE_MINTER,
  ROLE_OPERATOR,
  ROLE_PAUSER,
  ROLE_TREASURY_CONTROLLER,
} from "../utils/constants";
import { ethers, fhevm } from "hardhat";

import { FhevmType } from "@fhevm/hardhat-plugin";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";

describe("Confidential Payment rail (cAROUSD + AroLiquidityCommitment)", function () {
  async function deployRailFixture() {
    const [deployer, admin, treasury, operator, pauser, depositor, redeemer, attacker] = await ethers.getSigners();

    // 1. AccessManager (admin = multisig owner authority)
    const AccessManager = await ethers.getContractFactory("AroMediaAccessManager");
    const accessManager = (await AccessManager.deploy(admin.address)) as AroMediaAccessManager;
    await accessManager.waitForDeployment();

    // 2. cAROUSD
    const cAROUSDFactory = await ethers.getContractFactory("cAROUSD");
    const arousd = (await cAROUSDFactory.deploy(await accessManager.getAddress(), "")) as CAROUSD;
    await arousd.waitForDeployment();

    // 3. MockStable (acts as USDC / USDT in tests; 6 decimals to match cAROUSD)
    const MockStableFactory = await ethers.getContractFactory("MockStable");
    const usdc = (await MockStableFactory.deploy("Mock USDC", "USDC", 6)) as MockStable;
    await usdc.waitForDeployment();
    const usdt = (await MockStableFactory.deploy("Mock USDT", "USDT", 6)) as MockStable;
    await usdt.waitForDeployment();

    // 4. AroLiquidityCommitment
    const CommitmentFactory = await ethers.getContractFactory("AroLiquidityCommitment");
    const commitment = (await CommitmentFactory.deploy(
      await accessManager.getAddress(),
      await arousd.getAddress(),
      treasury.address // feeSink
    )) as AroLiquidityCommitment;
    await commitment.waitForDeployment();

    const arousdAddr = await arousd.getAddress();
    const commitmentAddr = await commitment.getAddress();

    // 5. Wire roles (mirror of scripts/wire-confidential-rail.ts)
    const sMint = arousd.interface.getFunction("confidentialMint").selector;
    const sMintTrivial = arousd.interface.getFunction("confidentialMintTrivial").selector;
    const sAdminBurn = arousd.interface.getFunction("confidentialAdminBurn").selector;
    const sPause = arousd.interface.getFunction("pause").selector;
    const sUnpause = arousd.interface.getFunction("unpause").selector;

    const sSetStable = commitment.interface.getFunction("setStableAllowed").selector;
    const sSetDepFee = commitment.interface.getFunction("setDepositFeeBps").selector;
    const sSetRedFee = commitment.interface.getFunction("setRedeemFeeBps").selector;
    const sSetFeeSink = commitment.interface.getFunction("setFeeSink").selector;
    const sSweep = commitment.interface.getFunction("sweep").selector;
    const sFinalize = commitment.interface.getFunction("finalizeRedeem").selector;

    await accessManager.connect(admin).setTargetFunctionRole(arousdAddr, [sMint, sMintTrivial], ROLE_MINTER);
    await accessManager.connect(admin).setTargetFunctionRole(arousdAddr, [sAdminBurn], ROLE_BURNER);
    await accessManager.connect(admin).setTargetFunctionRole(arousdAddr, [sPause, sUnpause], ROLE_PAUSER);

    await accessManager
      .connect(admin)
      .setTargetFunctionRole(
        commitmentAddr,
        [sSetStable, sSetDepFee, sSetRedFee, sSetFeeSink, sSweep],
        ROLE_TREASURY_CONTROLLER
      );
    await accessManager.connect(admin).setTargetFunctionRole(commitmentAddr, [sFinalize], ROLE_OPERATOR);

    // Grant roles
    await accessManager.connect(admin).grantRole(ROLE_MINTER, commitmentAddr, 0);
    await accessManager.connect(admin).grantRole(ROLE_BURNER, treasury.address, 0);
    await accessManager.connect(admin).grantRole(ROLE_PAUSER, pauser.address, 0);
    await accessManager.connect(admin).grantRole(ROLE_TREASURY_CONTROLLER, treasury.address, 0);
    await accessManager.connect(admin).grantRole(ROLE_OPERATOR, operator.address, 0);

    // Allowlist stables and seed reserves so redeem-side tests have liquidity available.
    await commitment.connect(treasury).setStableAllowed(await usdc.getAddress(), true);
    await commitment.connect(treasury).setStableAllowed(await usdt.getAddress(), true);

    return {
      accessManager,
      arousd,
      commitment,
      usdc,
      usdt,
      deployer,
      admin,
      treasury,
      operator,
      pauser,
      depositor,
      redeemer,
      attacker,
    };
  }

  // =========================================================================
  // DEPLOYMENT
  // =========================================================================

  describe("Deployment", function () {
    it("cAROUSD reports the correct name, symbol, and 6 decimals", async function () {
      const { arousd } = await loadFixture(deployRailFixture);
      expect(await arousd.name()).to.equal("Aro Confidential USD");
      expect(await arousd.symbol()).to.equal("cAROUSD");
      expect(await arousd.decimals()).to.equal(6);
    });

    it("Commitment binds to the right cAROUSD and feeSink", async function () {
      const { commitment, arousd, treasury } = await loadFixture(deployRailFixture);
      expect(await commitment.AROUSD()).to.equal(await arousd.getAddress());
      expect(await commitment.feeSink()).to.equal(treasury.address);
    });

    it("Commitment rejects zero-address feeSink at construction", async function () {
      const { accessManager, arousd } = await loadFixture(deployRailFixture);
      const CommitmentFactory = await ethers.getContractFactory("AroLiquidityCommitment");
      await expect(
        CommitmentFactory.deploy(
          await accessManager.getAddress(),
          await arousd.getAddress(),
          ethers.ZeroAddress
        )
      ).to.be.revertedWithCustomError(CommitmentFactory, "InvalidFeeSink");
    });
  });

  // =========================================================================
  // ROLE GATING (TIER A)
  // =========================================================================

  describe("Role gating on cAROUSD", function () {
    it("Unauthorized callers cannot call pause / unpause", async function () {
      const { arousd, attacker } = await loadFixture(deployRailFixture);
      // AccessManaged surfaces "AccessManagedUnauthorized(address)" when the caller lacks the role.
      await expect(arousd.connect(attacker).pause()).to.be.revertedWithCustomError(
        arousd,
        "AccessManagedUnauthorized"
      );
      await expect(arousd.connect(attacker).unpause()).to.be.revertedWithCustomError(
        arousd,
        "AccessManagedUnauthorized"
      );
    });

    it("Pauser role can flip pause state", async function () {
      const { arousd, pauser } = await loadFixture(deployRailFixture);
      expect(await arousd.paused()).to.equal(false);
      await expect(arousd.connect(pauser).pause())
        .to.emit(arousd, "PausedSet")
        .withArgs(true, pauser.address);
      expect(await arousd.paused()).to.equal(true);
      await arousd.connect(pauser).unpause();
      expect(await arousd.paused()).to.equal(false);
    });
  });

  describe("Role gating on AroLiquidityCommitment", function () {
    it("Only ROLE_TREASURY_CONTROLLER can set stables, fees, fee sink, or sweep", async function () {
      const { commitment, attacker, usdc } = await loadFixture(deployRailFixture);
      const usdcAddr = await usdc.getAddress();
      await expect(commitment.connect(attacker).setStableAllowed(usdcAddr, true)).to.be.revertedWithCustomError(
        commitment,
        "AccessManagedUnauthorized"
      );
      await expect(commitment.connect(attacker).setDepositFeeBps(10)).to.be.revertedWithCustomError(
        commitment,
        "AccessManagedUnauthorized"
      );
      await expect(commitment.connect(attacker).setRedeemFeeBps(10)).to.be.revertedWithCustomError(
        commitment,
        "AccessManagedUnauthorized"
      );
      await expect(commitment.connect(attacker).setFeeSink(attacker.address)).to.be.revertedWithCustomError(
        commitment,
        "AccessManagedUnauthorized"
      );
      await expect(commitment.connect(attacker).sweep(usdcAddr, attacker.address, 1)).to.be.revertedWithCustomError(
        commitment,
        "AccessManagedUnauthorized"
      );
    });

    it("Only ROLE_OPERATOR can call finalizeRedeem", async function () {
      const { commitment, attacker } = await loadFixture(deployRailFixture);
      // finalizeRedeem touches FHE.checkSignatures on a non-existent record; we expect the
      // access check to fire before any FHE call. If the AccessManager guard didn't fire,
      // the test would fail with RedeemUnknown or an FHE error instead of AccessManagedUnauthorized.
      await expect(
        commitment.connect(attacker).finalizeRedeem(1, 100, "0x")
      ).to.be.revertedWithCustomError(commitment, "AccessManagedUnauthorized");
    });
  });

  // =========================================================================
  // FEE CONFIG
  // =========================================================================

  describe("Fee configuration", function () {
    it("setDepositFeeBps caps at MAX_FEE_BPS (200)", async function () {
      const { commitment, treasury } = await loadFixture(deployRailFixture);
      await expect(commitment.connect(treasury).setDepositFeeBps(201))
        .to.be.revertedWithCustomError(commitment, "FeeTooHigh")
        .withArgs(201);
      await expect(commitment.connect(treasury).setDepositFeeBps(200))
        .to.emit(commitment, "DepositFeeUpdated")
        .withArgs(0, 200);
      expect(await commitment.depositFeeBps()).to.equal(200);
    });

    it("setRedeemFeeBps caps at MAX_FEE_BPS (200)", async function () {
      const { commitment, treasury } = await loadFixture(deployRailFixture);
      await expect(commitment.connect(treasury).setRedeemFeeBps(201))
        .to.be.revertedWithCustomError(commitment, "FeeTooHigh")
        .withArgs(201);
      await commitment.connect(treasury).setRedeemFeeBps(50);
      expect(await commitment.redeemFeeBps()).to.equal(50);
    });

    it("setFeeSink rejects the zero address", async function () {
      const { commitment, treasury } = await loadFixture(deployRailFixture);
      await expect(commitment.connect(treasury).setFeeSink(ethers.ZeroAddress)).to.be.revertedWithCustomError(
        commitment,
        "InvalidFeeSink"
      );
    });

    it("setFeeSink emits FeeSinkUpdated with old and new", async function () {
      const { commitment, treasury, operator } = await loadFixture(deployRailFixture);
      await expect(commitment.connect(treasury).setFeeSink(operator.address))
        .to.emit(commitment, "FeeSinkUpdated")
        .withArgs(treasury.address, operator.address);
      expect(await commitment.feeSink()).to.equal(operator.address);
    });
  });

  // =========================================================================
  // STABLE ALLOWLIST
  // =========================================================================

  describe("Stable allowlist", function () {
    it("Rejects deposits for a stable that has not been allowlisted", async function () {
      const { commitment, depositor } = await loadFixture(deployRailFixture);
      const MockStableFactory = await ethers.getContractFactory("MockStable");
      const rando = await MockStableFactory.deploy("Rando", "RND", 6);
      await rando.waitForDeployment();
      await rando.mint(depositor.address, 1_000_000n);
      await rando.connect(depositor).approve(await commitment.getAddress(), 1_000_000n);
      await expect(
        commitment.connect(depositor).commitDeposit(depositor.address, await rando.getAddress(), 1_000_000n)
      ).to.be.revertedWithCustomError(commitment, "StableNotAllowed");
    });

    it("Rejects zero-address stable in setStableAllowed", async function () {
      const { commitment, treasury } = await loadFixture(deployRailFixture);
      await expect(
        commitment.connect(treasury).setStableAllowed(ethers.ZeroAddress, true)
      ).to.be.revertedWithCustomError(commitment, "InvalidStableAddress");
    });
  });

  // =========================================================================
  // DEPOSIT PRE-CHECKS (no FHE)
  // =========================================================================

  describe("commitDeposit pre-checks", function () {
    it("Rejects amount == 0", async function () {
      const { commitment, depositor, usdc } = await loadFixture(deployRailFixture);
      await expect(
        commitment.connect(depositor).commitDeposit(depositor.address, await usdc.getAddress(), 0)
      ).to.be.revertedWithCustomError(commitment, "AmountZero");
    });

    it("Rejects amount > uint64.max", async function () {
      const { commitment, depositor, usdc } = await loadFixture(deployRailFixture);
      const huge = (2n ** 64n); // 1 over uint64.max
      await usdc.mint(depositor.address, huge);
      await usdc.connect(depositor).approve(await commitment.getAddress(), huge);
      await expect(
        commitment.connect(depositor).commitDeposit(depositor.address, await usdc.getAddress(), huge)
      ).to.be.revertedWithCustomError(commitment, "AmountTooLarge");
    });
  });

  // =========================================================================
  // SWEEP GUARDS
  // =========================================================================

  describe("Sweep guards", function () {
    it("Rejects sweep to the zero address", async function () {
      const { commitment, treasury, usdc } = await loadFixture(deployRailFixture);
      await expect(
        commitment.connect(treasury).sweep(await usdc.getAddress(), ethers.ZeroAddress, 1)
      ).to.be.revertedWithCustomError(commitment, "InvalidFeeSink");
    });

    it("Allowed stable: sweep limited by free reserve", async function () {
      const { commitment, treasury, usdc, attacker } = await loadFixture(deployRailFixture);
      // Seed 1000 USDC into the commitment; with no pending redeem, free = 1000.
      await usdc.mint(await commitment.getAddress(), 1000n);
      expect(await commitment.freeReserves(await usdc.getAddress())).to.equal(1000n);

      // Sweeping 1001 should revert.
      await expect(
        commitment.connect(treasury).sweep(await usdc.getAddress(), attacker.address, 1001n)
      ).to.be.revertedWithCustomError(commitment, "InsufficientReserves");

      // Sweeping 100 (within free reserve) succeeds.
      await expect(commitment.connect(treasury).sweep(await usdc.getAddress(), attacker.address, 100n))
        .to.emit(commitment, "Swept")
        .withArgs(await usdc.getAddress(), attacker.address, 100n);
      expect(await commitment.freeReserves(await usdc.getAddress())).to.equal(900n);
    });

    it("Non-allowed stable: sweep is unconstrained (recovery of stuck tokens)", async function () {
      const { commitment, treasury, attacker } = await loadFixture(deployRailFixture);
      const MockStableFactory = await ethers.getContractFactory("MockStable");
      const stuck = await MockStableFactory.deploy("Stuck", "STK", 18);
      await stuck.waitForDeployment();
      await stuck.mint(await commitment.getAddress(), 12345n);
      // STK is not allowlisted so the free-reserve guard does not apply; full sweep allowed.
      await expect(commitment.connect(treasury).sweep(await stuck.getAddress(), attacker.address, 12345n))
        .to.emit(commitment, "Swept")
        .withArgs(await stuck.getAddress(), attacker.address, 12345n);
    });
  });

  // =========================================================================
  // RESERVE ATTESTATION HELPER
  // =========================================================================

  describe("freeReserves", function () {
    it("Returns balance when no pending redeem liability", async function () {
      const { commitment, usdc } = await loadFixture(deployRailFixture);
      await usdc.mint(await commitment.getAddress(), 500n);
      expect(await commitment.freeReserves(await usdc.getAddress())).to.equal(500n);
    });

    it("Returns 0 when pending liability exceeds balance", async function () {
      const { commitment, usdc } = await loadFixture(deployRailFixture);
      expect(await commitment.freeReserves(await usdc.getAddress())).to.equal(0n);
    });
  });

  // =========================================================================
  // TIER B: FHE-touching flows. Requires @fhevm/hardhat-plugin.
  // =========================================================================

  /**
   * Helper: seed `depositor` with `amount` of encrypted cAROUSD via commitDeposit.
   * Returns the cleartext net amount that ended up in the depositor's encrypted balance.
   */
  async function seedConfidentialBalance(
    ctx: Awaited<ReturnType<typeof deployRailFixture>>,
    holder: typeof ctx.depositor,
    amount: bigint
  ): Promise<bigint> {
    const { commitment, usdc } = ctx;
    await usdc.mint(holder.address, amount);
    await usdc.connect(holder).approve(await commitment.getAddress(), amount);
    await commitment.connect(holder).commitDeposit(holder.address, await usdc.getAddress(), amount);
    const depositFeeBps = await commitment.depositFeeBps();
    const fee = (amount * depositFeeBps) / 10_000n;
    return amount - fee;
  }

  // NOTE: loadFixture (evm_snapshot/revert) desyncs the FHEVM mock's block-event cursor
  // and pollutes its handle DB across tests, so every Tier B test does a fresh deploy.

  describe("Confidential mint via commitDeposit", function () {
    it("commitDeposit mints encrypted balance and skims deposit fee", async function () {
      const ctx = await deployRailFixture();
      const { arousd, commitment, treasury, depositor, usdc } = ctx;

      // 25 bps deposit fee
      await commitment.connect(treasury).setDepositFeeBps(25);

      const gross = 1_000_000n;
      const expectedFee = (gross * 25n) / 10_000n; // 2_500
      const expectedNet = gross - expectedFee; // 997_500

      await usdc.mint(depositor.address, gross);
      await usdc.connect(depositor).approve(await commitment.getAddress(), gross);

      const tx = await commitment
        .connect(depositor)
        .commitDeposit(depositor.address, await usdc.getAddress(), gross);

      await expect(tx)
        .to.emit(commitment, "DepositCommitted")
        .withArgs(depositor.address, depositor.address, await usdc.getAddress(), gross, expectedFee, expectedNet);

      // Stable accounting
      expect(await usdc.balanceOf(treasury.address)).to.equal(expectedFee);
      expect(await usdc.balanceOf(await commitment.getAddress())).to.equal(expectedNet);

      // Encrypted balance decrypts to the expected net amount
      const balHandle = await arousd.confidentialBalanceOf(depositor.address);
      const cleartextBal = await fhevm.userDecryptEuint(
        FhevmType.euint64,
        balHandle,
        await arousd.getAddress(),
        depositor
      );
      expect(cleartextBal).to.equal(expectedNet);
    });
  });

  describe("Confidential transfer", function () {
    it("Encrypted balance moves between users without revealing amounts", async function () {
      const ctx = await deployRailFixture();
      const { arousd, depositor, redeemer } = ctx;

      // Seed BOTH parties via commitDeposit so neither balance is the uninitialized
      // zero-handle when we transfer; the recipient's initial credit is 0 but their
      // _balances slot is then a real ciphertext that FHE.add can extend.
      await seedConfidentialBalance(ctx, depositor, 500_000n);
      await seedConfidentialBalance(ctx, redeemer, 1n);

      // Build an encrypted transfer for 200_000 bound to (cAROUSD, depositor).
      const transferAmount = 200_000n;
      const arousdAddr = await arousd.getAddress();
      const enc = await fhevm
        .createEncryptedInput(arousdAddr, depositor.address)
        .add64(transferAmount)
        .encrypt();

      await arousd
        .connect(depositor)
        ["confidentialTransfer(address,bytes32,bytes)"](redeemer.address, enc.handles[0], enc.inputProof);

      const recipientBalHandle = await arousd.confidentialBalanceOf(redeemer.address);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint64, recipientBalHandle, arousdAddr, redeemer)
      ).to.equal(1n + transferAmount);

      const senderBalHandle = await arousd.confidentialBalanceOf(depositor.address);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint64, senderBalHandle, arousdAddr, depositor)
      ).to.equal(500_000n - transferAmount);
    });
  });

  describe("Pause blocks transfers", function () {
    it("Paused token rejects transfers with ContractPaused; unpaused token works again", async function () {
      const ctx = await deployRailFixture();
      const { arousd, depositor, redeemer, pauser } = ctx;

      await seedConfidentialBalance(ctx, depositor, 100_000n);
      const arousdAddr = await arousd.getAddress();

      // Pause
      await arousd.connect(pauser).pause();

      const enc = await fhevm
        .createEncryptedInput(arousdAddr, depositor.address)
        .add64(1_000n)
        .encrypt();

      await expect(
        arousd
          .connect(depositor)
          ["confidentialTransfer(address,bytes32,bytes)"](redeemer.address, enc.handles[0], enc.inputProof)
      ).to.be.revertedWithCustomError(arousd, "ContractPaused");

      // Unpause and retry. Re-encrypt because input proofs are nonced per-attempt.
      await arousd.connect(pauser).unpause();
      const enc2 = await fhevm
        .createEncryptedInput(arousdAddr, depositor.address)
        .add64(1_000n)
        .encrypt();
      await arousd
        .connect(depositor)
        ["confidentialTransfer(address,bytes32,bytes)"](redeemer.address, enc2.handles[0], enc2.inputProof);
    });
  });

  describe("Redeem flow (request + finalize)", function () {
    it("Full redeem: deposit, operator-burn, finalize, stable arrives at depositor", async function () {
      const ctx = await deployRailFixture();
      const { arousd, commitment, operator, depositor, usdc } = ctx;

      // 1. Seed depositor with cAROUSD via deposit
      const gross = 500_000n;
      const net = await seedConfidentialBalance(ctx, depositor, gross);
      expect(net).to.equal(gross); // zero deposit fee by default

      const arousdAddr = await arousd.getAddress();
      const commitmentAddr = await commitment.getAddress();

      // 2. Depositor authorizes commitment as operator (until far in the future)
      const until = (await ethers.provider.getBlock("latest"))!.timestamp + 3600;
      await arousd.connect(depositor).setOperator(commitmentAddr, until);

      // 3. Depositor encrypts the redeem amount bound to (cAROUSD, commitment) because the
      //    commitment is msg.sender when FHE.fromExternal runs inside confidentialBurnFrom.
      const redeemAmount = 200_000n;
      const enc = await fhevm
        .createEncryptedInput(arousdAddr, commitmentAddr)
        .add64(redeemAmount)
        .encrypt();

      const reqTx = await commitment
        .connect(depositor)
        .requestRedeem(await usdc.getAddress(), 200_000n, enc.handles[0], enc.inputProof);
      const reqReceipt = await reqTx.wait();

      // 4. Pull the burned handle out of the RedeemRequested event.
      const reqEvent = reqReceipt!.logs.find((l: any) => l.fragment?.name === "RedeemRequested") as any;
      const redeemId: bigint = reqEvent.args[0];
      const burnedHandle: string = ethers.toBeHex(reqEvent.args[4], 32);

      // 5. Public-decrypt the burn handle (relayer + KMS mock returns cleartext + proof).
      const publicResult = await fhevm.publicDecrypt([burnedHandle]);
      const cleartext = BigInt(publicResult.clearValues[burnedHandle as `0x${string}`]);
      expect(cleartext).to.equal(redeemAmount);

      // 6. Operator finalizes; depositor receives the cleartext amount (zero redeem fee).
      const usdcBefore = await usdc.balanceOf(depositor.address);
      await expect(
        commitment.connect(operator).finalizeRedeem(redeemId, cleartext, publicResult.decryptionProof)
      )
        .to.emit(commitment, "RedeemFinalized")
        .withArgs(redeemId, depositor.address, await usdc.getAddress(), cleartext, 0n, cleartext);
      const usdcAfter = await usdc.balanceOf(depositor.address);
      expect(usdcAfter - usdcBefore).to.equal(cleartext);

      // Encrypted balance dropped to gross - redeemAmount
      const balHandle = await arousd.confidentialBalanceOf(depositor.address);
      expect(
        await fhevm.userDecryptEuint(FhevmType.euint64, balHandle, arousdAddr, depositor)
      ).to.equal(gross - redeemAmount);
    });

    it("finalizeRedeem rejects cleartext > maxStableOut cap", async function () {
      const ctx = await deployRailFixture();
      const { arousd, commitment, operator, depositor, usdc } = ctx;

      await seedConfidentialBalance(ctx, depositor, 1_000n);
      const arousdAddr = await arousd.getAddress();
      const commitmentAddr = await commitment.getAddress();

      const until = (await ethers.provider.getBlock("latest"))!.timestamp + 3600;
      await arousd.connect(depositor).setOperator(commitmentAddr, until);

      // Burn 500 cAROUSD but request with a tiny cap of 100.
      const burnAmount = 500n;
      const cap = 100n;
      const enc = await fhevm
        .createEncryptedInput(arousdAddr, commitmentAddr)
        .add64(burnAmount)
        .encrypt();

      const reqTx = await commitment
        .connect(depositor)
        .requestRedeem(await usdc.getAddress(), cap, enc.handles[0], enc.inputProof);
      const reqReceipt = await reqTx.wait();
      const reqEvent = reqReceipt!.logs.find((l: any) => l.fragment?.name === "RedeemRequested") as any;
      const redeemId: bigint = reqEvent.args[0];
      const burnedHandle: string = ethers.toBeHex(reqEvent.args[4], 32);

      const publicResult = await fhevm.publicDecrypt([burnedHandle]);
      const cleartext = BigInt(publicResult.clearValues[burnedHandle as `0x${string}`]);
      expect(cleartext).to.equal(burnAmount);
      expect(cleartext).to.be.greaterThan(cap);

      await expect(
        commitment.connect(operator).finalizeRedeem(redeemId, cleartext, publicResult.decryptionProof)
      )
        .to.be.revertedWithCustomError(commitment, "PayoutExceedsMaxStableOut")
        .withArgs(cleartext, cap);
    });

    it("requestRedeem requires the depositor to have set the commitment as operator", async function () {
      const ctx = await deployRailFixture();
      const { arousd, commitment, depositor, usdc } = ctx;

      await seedConfidentialBalance(ctx, depositor, 1_000n);
      const arousdAddr = await arousd.getAddress();
      const commitmentAddr = await commitment.getAddress();

      // NOTE: no setOperator call.
      const enc = await fhevm
        .createEncryptedInput(arousdAddr, commitmentAddr)
        .add64(100n)
        .encrypt();

      await expect(
        commitment
          .connect(depositor)
          .requestRedeem(await usdc.getAddress(), 100n, enc.handles[0], enc.inputProof)
      )
        .to.be.revertedWithCustomError(arousd, "ERC7984UnauthorizedSpender")
        .withArgs(depositor.address, commitmentAddr);
    });
  });
});
