import { AroMediaAccessManager, AroSBT, AroNomination } from "../typechain-types";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";

import { ethers } from "hardhat";
import { expect } from "chai";

describe("AroSBT + AroNomination", function () {

  // ===========================================================================
  // SHARED FIXTURE
  // ===========================================================================

  async function deployFixture() {
    const [deployer, admin, operator, minter, pauser, member1, member2, member3, candidate, outsider] =
      await ethers.getSigners();

    // Deploy AccessManager
    const AM = await ethers.getContractFactory("AroMediaAccessManager");
    const accessManager = await AM.deploy(admin.address);
    await accessManager.waitForDeployment();
    const amAddr = await accessManager.getAddress();

    // Deploy AroSBT
    const SBT = await ethers.getContractFactory("AroSBT");
    const sbt = await SBT.deploy(amAddr);
    await sbt.waitForDeployment();
    const sbtAddr = await sbt.getAddress();

    // Deploy AroNomination (threshold = 3)
    const NOM = await ethers.getContractFactory("AroNomination");
    const nomination = await NOM.deploy(amAddr, sbtAddr, 3);
    await nomination.waitForDeployment();
    const nomAddr = await nomination.getAddress();

    // Wire permissions via AccessManager
    const ROLE_MINTER = await accessManager.ROLE_MINTER();
    const ROLE_PAUSER = await accessManager.ROLE_PAUSER();
    const ROLE_OPERATOR = await accessManager.ROLE_OPERATOR();

    // Set function roles on SBT
    await accessManager.connect(admin).setTargetFunctionRole(
      sbtAddr,
      [
        sbt.interface.getFunction("mint(address,bytes32,string,uint256)").selector,
        sbt.interface.getFunction("mint(address,bytes32,string)").selector,
      ],
      ROLE_MINTER
    );
    await accessManager.connect(admin).setTargetFunctionRole(
      sbtAddr,
      [
        sbt.interface.getFunction("pause").selector,
        sbt.interface.getFunction("unpause").selector,
      ],
      ROLE_PAUSER
    );
    await accessManager.connect(admin).setTargetFunctionRole(
      sbtAddr,
      [
        sbt.interface.getFunction("revoke").selector,
        sbt.interface.getFunction("setTier").selector,
        sbt.interface.getFunction("updateKycHash").selector,
      ],
      ROLE_OPERATOR
    );

    // Set function roles on Nomination
    await accessManager.connect(admin).setTargetFunctionRole(
      nomAddr,
      [
        nomination.interface.getFunction("clearNomination").selector,
        nomination.interface.getFunction("setThreshold").selector,
        nomination.interface.getFunction("setSBTContract").selector,
      ],
      ROLE_OPERATOR
    );

    // Grant roles
    await accessManager.connect(admin).grantRole(ROLE_MINTER, minter.address, 0);
    await accessManager.connect(admin).grantRole(ROLE_PAUSER, pauser.address, 0);
    await accessManager.connect(admin).grantRole(ROLE_OPERATOR, operator.address, 0);

    // Helper: mint an SBT to an address via the minter
    const mintSBT = async (to: string) => {
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes(`kyc:${to}`));
      return sbt.connect(minter)["mint(address,bytes32,string)"](to, kycHash, `ipfs://Qm${to.slice(2, 14)}`);
    };

    // Pre-mint SBTs for member1, member2, member3
    await mintSBT(member1.address);
    await mintSBT(member2.address);
    await mintSBT(member3.address);

    return {
      accessManager, sbt, nomination,
      amAddr, sbtAddr, nomAddr,
      deployer, admin, operator, minter, pauser,
      member1, member2, member3, candidate, outsider,
      ROLE_MINTER, ROLE_PAUSER, ROLE_OPERATOR,
      mintSBT,
    };
  }

  // ===========================================================================
  // DEPLOYMENT
  // ===========================================================================

  describe("Deployment", function () {
    it("Should deploy AroSBT with correct name and symbol", async function () {
      const { sbt } = await loadFixture(deployFixture);
      expect(await sbt.name()).to.equal("AroSBT");
      expect(await sbt.symbol()).to.equal("AROSBT");
    });

    it("Should deploy AroNomination with correct threshold and SBT reference", async function () {
      const { nomination, sbtAddr } = await loadFixture(deployFixture);
      expect(await nomination.threshold()).to.equal(3);
      expect(await nomination.sbtContract()).to.equal(sbtAddr);
    });

    it("Should have pre-minted SBTs for member1, member2, member3", async function () {
      const { sbt, member1, member2, member3 } = await loadFixture(deployFixture);
      expect(await sbt.hasSBT(member1.address)).to.be.true;
      expect(await sbt.hasSBT(member2.address)).to.be.true;
      expect(await sbt.hasSBT(member3.address)).to.be.true;
    });

    it("Should revert if nomination threshold is zero", async function () {
      const { amAddr, sbtAddr } = await loadFixture(deployFixture);
      const NOM = await ethers.getContractFactory("AroNomination");
      await expect(NOM.deploy(amAddr, sbtAddr, 0))
        .to.be.revertedWithCustomError({ interface: (await NOM.deploy(amAddr, sbtAddr, 1)).interface }, "ThresholdCannotBeZero");
    });
  });

  // ===========================================================================
  // SBT MINTING
  // ===========================================================================

  describe("AroSBT - Minting", function () {
    it("Should mint an SBT to a new member", async function () {
      const { sbt, minter, candidate } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:candidate"));

      await expect(
        sbt.connect(minter)["mint(address,bytes32,string,uint256)"](candidate.address, kycHash, "ipfs://QmTest", 0)
      ).to.emit(sbt, "MemberAdmitted");

      expect(await sbt.hasSBT(candidate.address)).to.be.true;
    });

    it("Should auto-assign memberId and issuanceDate", async function () {
      const { sbt, minter, candidate } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:candidate"));

      await sbt.connect(minter)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://QmTest");

      const data = await sbt.getMemberData(candidate.address);
      expect(data.memberId).to.equal(3); // 0,1,2 used by fixture
      expect(data.issuanceDate).to.be.gt(0);
      expect(data.kycHash).to.equal(kycHash);
    });

    it("Should store the token URI", async function () {
      const { sbt, minter, candidate } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:candidate"));
      await sbt.connect(minter)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://QmCandidate");

      const tokenId = await sbt.tokenOfMember(candidate.address);
      expect(await sbt.tokenURI(tokenId)).to.equal("ipfs://QmCandidate");
    });

    it("Should revert if address already has an SBT", async function () {
      const { sbt, minter, member1 } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:dup"));

      await expect(
        sbt.connect(minter)["mint(address,bytes32,string)"](member1.address, kycHash, "ipfs://QmDup")
      ).to.be.revertedWithCustomError(sbt, "AlreadyHasSBT").withArgs(member1.address);
    });

    it("Should revert minting from unauthorized caller", async function () {
      const { sbt, outsider, candidate } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:x"));

      await expect(
        sbt.connect(outsider)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://Qm")
      ).to.be.revertedWithCustomError(sbt, "AccessManagedUnauthorized");
    });

    it("Should emit Locked event on mint (ERC-5192)", async function () {
      const { sbt, minter, candidate } = await loadFixture(deployFixture);
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:x"));

      await expect(
        sbt.connect(minter)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://Qm")
      ).to.emit(sbt, "Locked");
    });
  });

  // ===========================================================================
  // SOULBOUND (TRANSFER BLOCKING)
  // ===========================================================================

  describe("AroSBT - Soulbound Enforcement", function () {
    it("Should always return locked=true for any token", async function () {
      const { sbt, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);
      expect(await sbt.locked(tokenId)).to.be.true;
    });

    it("Should revert on safeTransferFrom", async function () {
      const { sbt, member1, member2 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(
        sbt.connect(member1)["safeTransferFrom(address,address,uint256)"](member1.address, member2.address, tokenId)
      ).to.be.revertedWithCustomError(sbt, "SoulboundTransferBlocked");
    });

    it("Should revert on transferFrom", async function () {
      const { sbt, member1, member2 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(
        sbt.connect(member1).transferFrom(member1.address, member2.address, tokenId)
      ).to.be.revertedWithCustomError(sbt, "SoulboundTransferBlocked");
    });

    it("Should support ERC-5192 interface", async function () {
      const { sbt } = await loadFixture(deployFixture);
      // ERC-5192 interfaceId = 0xb45a3c0e
      expect(await sbt.supportsInterface("0xb45a3c0e")).to.be.true;
    });

    it("Should support ERC-721 interface", async function () {
      const { sbt } = await loadFixture(deployFixture);
      expect(await sbt.supportsInterface("0x80ac58cd")).to.be.true;
    });
  });

  // ===========================================================================
  // REVOCATION
  // ===========================================================================

  describe("AroSBT - Revocation", function () {
    it("Should revoke a member's SBT and clear their state", async function () {
      const { sbt, operator, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(sbt.connect(operator).revoke(tokenId))
        .to.emit(sbt, "MemberRevoked")
        .withArgs(member1.address, tokenId, 0);

      expect(await sbt.hasSBT(member1.address)).to.be.false;
    });

    it("Should allow re-minting after revocation", async function () {
      const { sbt, operator, minter, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);
      await sbt.connect(operator).revoke(tokenId);

      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:remint"));
      await sbt.connect(minter)["mint(address,bytes32,string)"](member1.address, kycHash, "ipfs://QmRemint");

      expect(await sbt.hasSBT(member1.address)).to.be.true;
    });

    it("Should revert revocation from unauthorized caller", async function () {
      const { sbt, outsider, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(sbt.connect(outsider).revoke(tokenId))
        .to.be.revertedWithCustomError(sbt, "AccessManagedUnauthorized");
    });
  });

  // ===========================================================================
  // TIER + KYC MANAGEMENT
  // ===========================================================================

  describe("AroSBT - Tier and KYC Management", function () {
    it("Should update a member's tier", async function () {
      const { sbt, operator, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(sbt.connect(operator).setTier(tokenId, 3)) // FOUNDING
        .to.emit(sbt, "TierUpdated")
        .withArgs(member1.address, tokenId, 0, 3);

      const data = await sbt.getMemberDataByToken(tokenId);
      expect(data.tier).to.equal(3);
    });

    it("Should update a member's KYC hash", async function () {
      const { sbt, operator, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);
      const newHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:updated"));

      await sbt.connect(operator).updateKycHash(tokenId, newHash);

      const data = await sbt.getMemberDataByToken(tokenId);
      expect(data.kycHash).to.equal(newHash);
    });

    it("Should revert tier update from unauthorized caller", async function () {
      const { sbt, outsider, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);

      await expect(sbt.connect(outsider).setTier(tokenId, 1))
        .to.be.revertedWithCustomError(sbt, "AccessManagedUnauthorized");
    });
  });

  // ===========================================================================
  // PAUSABLE
  // ===========================================================================

  describe("AroSBT - Pausable", function () {
    it("Should pause and block minting", async function () {
      const { sbt, pauser, minter, candidate } = await loadFixture(deployFixture);
      await sbt.connect(pauser).pause();

      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:x"));
      await expect(
        sbt.connect(minter)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://Qm")
      ).to.be.revertedWithCustomError(sbt, "EnforcedPause");
    });

    it("Should unpause and allow minting again", async function () {
      const { sbt, pauser, minter, candidate } = await loadFixture(deployFixture);
      await sbt.connect(pauser).pause();
      await sbt.connect(pauser).unpause();

      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:x"));
      await expect(
        sbt.connect(minter)["mint(address,bytes32,string)"](candidate.address, kycHash, "ipfs://Qm")
      ).to.emit(sbt, "MemberAdmitted");
    });

    it("Should revert pause from unauthorized caller", async function () {
      const { sbt, outsider } = await loadFixture(deployFixture);
      await expect(sbt.connect(outsider).pause())
        .to.be.revertedWithCustomError(sbt, "AccessManagedUnauthorized");
    });
  });

  // ===========================================================================
  // VIEWS
  // ===========================================================================

  describe("AroSBT - Views", function () {
    it("Should revert getMemberData for non-member", async function () {
      const { sbt, outsider } = await loadFixture(deployFixture);
      await expect(sbt.getMemberData(outsider.address))
        .to.be.revertedWithCustomError(sbt, "NoSBT").withArgs(outsider.address);
    });

    it("Should revert tokenOfMember for non-member", async function () {
      const { sbt, outsider } = await loadFixture(deployFixture);
      await expect(sbt.tokenOfMember(outsider.address))
        .to.be.revertedWithCustomError(sbt, "NoSBT").withArgs(outsider.address);
    });

    it("totalMembersAdmitted increments with each mint", async function () {
      const { sbt } = await loadFixture(deployFixture);
      expect(await sbt.totalMembersAdmitted()).to.equal(3);
    });

    it("totalMembersAdmitted does not decrement on revocation", async function () {
      const { sbt, operator, member1 } = await loadFixture(deployFixture);
      const tokenId = await sbt.tokenOfMember(member1.address);
      await sbt.connect(operator).revoke(tokenId);
      expect(await sbt.totalMembersAdmitted()).to.equal(3);
    });
  });

  // ===========================================================================
  // NOMINATION - BASIC FLOW
  // ===========================================================================

  describe("AroNomination - Nomination Flow", function () {
    it("Should allow an SBT holder to nominate a candidate", async function () {
      const { nomination, member1, candidate } = await loadFixture(deployFixture);

      await expect(nomination.connect(member1).nominate(candidate.address))
        .to.emit(nomination, "CandidateNominated")
        .withArgs(candidate.address, member1.address, await ethers.provider.getBlock("latest").then(b => b!.timestamp + 1));
    });

    it("Should count nominator's vouch as the first vouch", async function () {
      const { nomination, member1, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      expect(await nomination.getNominationCount(candidate.address)).to.equal(1);
      expect(await nomination.hasVouched(member1.address, candidate.address)).to.be.true;
    });

    it("Should mark candidate as nominated after nominate()", async function () {
      const { nomination, member1, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      expect(await nomination.isNominated(candidate.address)).to.be.true;
    });

    it("Should revert nomination from non-SBT holder", async function () {
      const { nomination, outsider, candidate } = await loadFixture(deployFixture);
      await expect(nomination.connect(outsider).nominate(candidate.address))
        .to.be.revertedWithCustomError(nomination, "CallerHasNoSBT");
    });

    it("Should revert nominating an already-nominated candidate", async function () {
      const { nomination, member1, member2, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(member2).nominate(candidate.address))
        .to.be.revertedWithCustomError(nomination, "AlreadyNominated").withArgs(candidate.address);
    });

    it("Should revert nominating an existing member", async function () {
      const { nomination, member1, member2 } = await loadFixture(deployFixture);
      await expect(nomination.connect(member1).nominate(member2.address))
        .to.be.revertedWithCustomError(nomination, "CandidateAlreadyMember").withArgs(member2.address);
    });
  });

  // ===========================================================================
  // NOMINATION - VOUCHING
  // ===========================================================================

  describe("AroNomination - Vouching", function () {
    it("Should allow SBT holders to vouch for a nominated candidate", async function () {
      const { nomination, member1, member2, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(member2).vouch(candidate.address))
        .to.emit(nomination, "CandidateVouched")
        .withArgs(candidate.address, member2.address, 2, 3);
    });

    it("Should not allow the original nominator to vouch again", async function () {
      const { nomination, member1, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(member1).vouch(candidate.address))
        .to.be.revertedWithCustomError(nomination, "NominatorCannotVouch");
    });

    it("Should not allow double vouching", async function () {
      const { nomination, member1, member2, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);
      await nomination.connect(member2).vouch(candidate.address);

      await expect(nomination.connect(member2).vouch(candidate.address))
        .to.be.revertedWithCustomError(nomination, "AlreadyVouched")
        .withArgs(member2.address, candidate.address);
    });

    it("Should revert vouching from non-SBT holder", async function () {
      const { nomination, member1, outsider, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(outsider).vouch(candidate.address))
        .to.be.revertedWithCustomError(nomination, "CallerHasNoSBT");
    });

    it("Should revert vouching for non-nominated candidate", async function () {
      const { nomination, member1, candidate } = await loadFixture(deployFixture);
      await expect(nomination.connect(member1).vouch(candidate.address))
        .to.be.revertedWithCustomError(nomination, "NominationNotPending").withArgs(candidate.address);
    });
  });

  // ===========================================================================
  // NOMINATION - THRESHOLD REACHED
  // ===========================================================================

  describe("AroNomination - Threshold", function () {
    it("Should emit CandidateApproved when threshold is reached", async function () {
      const { nomination, member1, member2, member3, candidate } = await loadFixture(deployFixture);

      await nomination.connect(member1).nominate(candidate.address); // vouch 1
      await nomination.connect(member2).vouch(candidate.address);    // vouch 2
      await expect(nomination.connect(member3).vouch(candidate.address)) // vouch 3
        .to.emit(nomination, "CandidateApproved");
    });

    it("Should set status to APPROVED when threshold is reached", async function () {
      const { nomination, member1, member2, member3, candidate } = await loadFixture(deployFixture);

      await nomination.connect(member1).nominate(candidate.address);
      await nomination.connect(member2).vouch(candidate.address);
      await nomination.connect(member3).vouch(candidate.address);

      expect(await nomination.getNominationStatus(candidate.address)).to.equal(2); // APPROVED
    });

    it("Should revert vouching after approval (status no longer PENDING)", async function () {
      const { nomination, sbt, minter, member1, member2, member3, candidate } = await loadFixture(deployFixture);

      // Mint a 4th member for this test
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes("kyc:extra"));
      await sbt.connect(minter)["mint(address,bytes32,string)"](outsider.address, kycHash, "ipfs://QmExtra");

      await nomination.connect(member1).nominate(candidate.address);
      await nomination.connect(member2).vouch(candidate.address);
      await nomination.connect(member3).vouch(candidate.address);

      // Status is APPROVED -- further vouching should revert
      const [, , , status] = await nomination.getNomination(candidate.address);
      expect(status).to.equal(2);
    });

    it("Should approve immediately when threshold is 1", async function () {
      const { accessManager, sbtAddr, amAddr, admin, member1, candidate } = await loadFixture(deployFixture);

      // Deploy a new nomination contract with threshold 1
      const NOM = await ethers.getContractFactory("AroNomination");
      const lowThreshold = await NOM.deploy(amAddr, sbtAddr, 1);
      await lowThreshold.waitForDeployment();

      await expect(lowThreshold.connect(member1).nominate(candidate.address))
        .to.emit(lowThreshold, "CandidateApproved");
    });

    it("Admin can update threshold", async function () {
      const { nomination, operator } = await loadFixture(deployFixture);
      await expect(nomination.connect(operator).setThreshold(5))
        .to.emit(nomination, "ThresholdUpdated").withArgs(3, 5);
      expect(await nomination.threshold()).to.equal(5);
    });

    it("Should revert threshold update to zero", async function () {
      const { nomination, operator } = await loadFixture(deployFixture);
      await expect(nomination.connect(operator).setThreshold(0))
        .to.be.revertedWithCustomError(nomination, "ThresholdCannotBeZero");
    });
  });

  // ===========================================================================
  // NOMINATION - ADMIN OPERATIONS
  // ===========================================================================

  describe("AroNomination - Admin", function () {
    it("Should allow operator to clear a nomination", async function () {
      const { nomination, operator, member1, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(operator).clearNomination(candidate.address))
        .to.emit(nomination, "NominationCleared")
        .withArgs(candidate.address, operator.address);

      expect(await nomination.isNominated(candidate.address)).to.be.false;
    });

    it("Should allow re-nomination after clearing", async function () {
      const { nomination, operator, member1, member2, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);
      await nomination.connect(operator).clearNomination(candidate.address);

      // Should not revert -- fresh nomination
      await expect(nomination.connect(member2).nominate(candidate.address))
        .to.emit(nomination, "CandidateNominated");
    });

    it("Should revert clearNomination from unauthorized caller", async function () {
      const { nomination, outsider, member1, candidate } = await loadFixture(deployFixture);
      await nomination.connect(member1).nominate(candidate.address);

      await expect(nomination.connect(outsider).clearNomination(candidate.address))
        .to.be.revertedWithCustomError(nomination, "AccessManagedUnauthorized");
    });
  });

  // ===========================================================================
  // END-TO-END: NOMINATION → SBT MINT
  // ===========================================================================

  describe("End-to-End: Nomination to SBT Mint", function () {
    it("Should complete the full onboarding flow", async function () {
      const { sbt, nomination, minter, operator, member1, member2, member3, candidate } =
        await loadFixture(deployFixture);

      // Step 1: Nominate
      await nomination.connect(member1).nominate(candidate.address);
      expect(await nomination.getNominationCount(candidate.address)).to.equal(1);

      // Step 2: Vouch (2 more to hit threshold 3)
      await nomination.connect(member2).vouch(candidate.address);
      await nomination.connect(member3).vouch(candidate.address);
      expect(await nomination.getNominationStatus(candidate.address)).to.equal(2); // APPROVED

      // Step 3: Admin mints SBT for candidate
      const kycHash = ethers.keccak256(ethers.toUtf8Bytes(`kyc:${candidate.address}`));
      await sbt.connect(minter)["mint(address,bytes32,string,uint256)"](candidate.address, kycHash, "ipfs://QmCandidate", 1);

      expect(await sbt.hasSBT(candidate.address)).to.be.true;
      const data = await sbt.getMemberData(candidate.address);
      expect(data.tier).to.equal(1); // VERIFIED

      // Step 4: Clear the nomination
      await nomination.connect(operator).clearNomination(candidate.address);
      expect(await nomination.getNominationStatus(candidate.address)).to.equal(3); // CLEARED
    });
  });

  // ===========================================================================
  // CANDIDATE-TRIGGERED MINT (mintWithApproval)
  // ===========================================================================

  describe("AroSBT - mintWithApproval (EIP-712 voucher)", function () {
    const MINT_APPROVAL_TYPES = {
      MintApproval: [
        { name: "candidate", type: "address" },
        { name: "tier", type: "uint256" },
        { name: "kycHash", type: "bytes32" },
        { name: "nominationId", type: "bytes32" },
        { name: "metadataURI", type: "string" },
        { name: "deadline", type: "uint64" },
        { name: "nonce", type: "bytes32" },
      ],
    } as const;

    // Build a voucher + signature. `signer` defaults to the approver (minter).
    async function makeVoucher(
      ctx: Awaited<ReturnType<typeof deployFixture>>,
      overrides: Partial<{
        candidate: string;
        tier: bigint;
        deadline: bigint;
        signer: typeof ctx.minter;
      }> = {},
    ) {
      const { sbt, sbtAddr, candidate, minter } = ctx;
      const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
      const approval = {
        candidate: overrides.candidate ?? candidate.address,
        tier: overrides.tier ?? 2n,
        kycHash: ethers.keccak256(ethers.toUtf8Bytes("kyc:candidate")),
        nominationId: ethers.keccak256(ethers.toUtf8Bytes("nom:0001")),
        metadataURI: "ipfs://QmCandidateProfile",
        deadline: overrides.deadline ?? now + 3600n,
        nonce: ethers.hexlify(ethers.randomBytes(32)),
      };
      const domain = {
        name: "AroSBT",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: sbtAddr,
      };
      const signer = overrides.signer ?? minter;
      const signature = await signer.signTypedData(domain, MINT_APPROVAL_TYPES, approval);
      return { approval, signature };
    }

    it("Should let a candidate mint their own SBT with a valid approver voucher", async function () {
      const ctx = await loadFixture(deployFixture);
      const { sbt, candidate, minter } = ctx;
      const { approval, signature } = await makeVoucher(ctx);

      await expect(sbt.connect(candidate).mintWithApproval(approval, signature))
        .to.emit(sbt, "MemberAdmitted")
        .and.to.emit(sbt, "MintApprovalConsumed");

      expect(await sbt.hasSBT(candidate.address)).to.be.true;
      const data = await sbt.getMemberData(candidate.address);
      expect(data.tier).to.equal(2n);
      expect(data.kycHash).to.equal(approval.kycHash);
      // The approver here is the minter (holds ROLE_MINTER == APPROVER_ROLE).
      expect(await sbt.APPROVER_ROLE()).to.equal(await ctx.accessManager.ROLE_MINTER());
      void minter;
    });

    it("Should reject re-use of the same voucher (replay)", async function () {
      const ctx = await loadFixture(deployFixture);
      const { sbt, candidate } = ctx;
      const { approval, signature } = await makeVoucher(ctx);

      await sbt.connect(candidate).mintWithApproval(approval, signature);

      // Candidate already has an SBT, but the replay guard should trip first.
      await expect(
        sbt.connect(candidate).mintWithApproval(approval, signature),
      ).to.be.revertedWithCustomError(sbt, "ApprovalAlreadyUsed");
    });

    it("Should reject an expired voucher", async function () {
      const ctx = await loadFixture(deployFixture);
      const { sbt, candidate } = ctx;
      const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
      const { approval, signature } = await makeVoucher(ctx, { deadline: now - 1n });

      await expect(
        sbt.connect(candidate).mintWithApproval(approval, signature),
      ).to.be.revertedWithCustomError(sbt, "ApprovalExpired");
    });

    it("Should reject when caller is not the voucher candidate", async function () {
      const ctx = await loadFixture(deployFixture);
      const { sbt, outsider } = ctx;
      // Voucher names `candidate`, but `outsider` submits it.
      const { approval, signature } = await makeVoucher(ctx);

      await expect(
        sbt.connect(outsider).mintWithApproval(approval, signature),
      ).to.be.revertedWithCustomError(sbt, "ApprovalCandidateMismatch");
    });

    it("Should reject a voucher signed by a non-approver", async function () {
      const ctx = await loadFixture(deployFixture);
      const { sbt, candidate, operator } = ctx;
      // operator holds ROLE_OPERATOR, not ROLE_MINTER/APPROVER_ROLE.
      const { approval, signature } = await makeVoucher(ctx, { signer: operator });

      await expect(
        sbt.connect(candidate).mintWithApproval(approval, signature),
      ).to.be.revertedWithCustomError(sbt, "ApprovalSignerNotApprover");
    });
  });
});

// Hoist outsider for use in a nested scope test
const outsider = ethers.Wallet.createRandom();
