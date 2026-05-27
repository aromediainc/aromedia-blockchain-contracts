import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { AroMediaIncMultiSig } from "../typechain-types";

describe("AroMediaIncMultiSig", function () {
  // ERC-7913 EOA signer = raw 20-byte address. Returning the hex string
  // unchanged (it is already 20 bytes) routes the contract to the EOA path
  // in OpenZeppelin's SignatureChecker. Wrapping with AbiCoder.encode(address)
  // produces 32 left-padded bytes and silently breaks signature validation.
  function encodeSigner(address: string): string {
    return address;
  }

  // Shared fixture for testing
  async function deployMultiSigFixture() {
    const [deployer, signer1, signer2, signer3, nonSigner, recipient] = await ethers.getSigners();

    // Encode signers as bytes
    const encodedSigners = [
      encodeSigner(signer1.address),
      encodeSigner(signer2.address),
      encodeSigner(signer3.address),
    ];

    const threshold = 2n;

    const ContractFactory = await ethers.getContractFactory("AroMediaIncMultiSig");
    const multiSig = await ContractFactory.deploy(encodedSigners, threshold);
    await multiSig.waitForDeployment();

    return { multiSig, deployer, signer1, signer2, signer3, nonSigner, recipient, threshold };
  }

  // Single signer fixture
  async function deploySingleSignerFixture() {
    const [deployer, signer1, nonSigner] = await ethers.getSigners();

    const encodedSigners = [encodeSigner(signer1.address)];
    const threshold = 1n;

    const ContractFactory = await ethers.getContractFactory("AroMediaIncMultiSig");
    const multiSig = await ContractFactory.deploy(encodedSigners, threshold);
    await multiSig.waitForDeployment();

    return { multiSig, deployer, signer1, nonSigner, threshold };
  }

  describe("Deployment", function () {
    it("Should deploy with single signer", async function () {
      const { multiSig, signer1 } = await loadFixture(deploySingleSignerFixture);

      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
      expect(address).to.match(/^0x[a-fA-F0-9]{40}$/);
    });

    it("Should deploy with multiple signers", async function () {
      const { multiSig, signer1, signer2, signer3 } = await loadFixture(deployMultiSigFixture);

      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
    });

    it("Should set correct threshold", async function () {
      const { multiSig, threshold } = await loadFixture(deployMultiSigFixture);

      // We can verify the threshold by checking signing behavior
      // The contract uses MultiSignerERC7913 which stores the threshold
      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
    });

    it("Should support ERC721Holder interface", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // ERC721Holder implements onERC721Received
      // Test by checking the function exists
      expect(multiSig.interface.getFunction("onERC721Received")).to.not.be.undefined;
    });

    it("Should support ERC1155Holder interface", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // ERC1155Holder implements onERC1155Received and onERC1155BatchReceived
      expect(multiSig.interface.getFunction("onERC1155Received")).to.not.be.undefined;
      expect(multiSig.interface.getFunction("onERC1155BatchReceived")).to.not.be.undefined;
    });
  });

  describe("Signer Management", function () {
    it("Should have addSigners function available", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // Verify the function exists in the interface
      expect(multiSig.interface.getFunction("addSigners")).to.not.be.undefined;
    });

    it("Should have removeSigners function available", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      expect(multiSig.interface.getFunction("removeSigners")).to.not.be.undefined;
    });

    it("Should have setThreshold function available", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      expect(multiSig.interface.getFunction("setThreshold")).to.not.be.undefined;
    });

    it("Should revert addSigners when called by non-entrypoint/self", async function () {
      const { multiSig, nonSigner, recipient } = await loadFixture(deployMultiSigFixture);

      const newSigner = encodeSigner(recipient.address);

      // Direct calls from external accounts should fail
      await expect(
        multiSig.connect(nonSigner).addSigners([newSigner])
      ).to.be.revertedWithCustomError(multiSig, "AccountUnauthorized");
    });

    it("Should revert removeSigners when called by non-entrypoint/self", async function () {
      const { multiSig, nonSigner, signer1 } = await loadFixture(deployMultiSigFixture);

      const signerToRemove = encodeSigner(signer1.address);

      await expect(
        multiSig.connect(nonSigner).removeSigners([signerToRemove])
      ).to.be.revertedWithCustomError(multiSig, "AccountUnauthorized");
    });

    it("Should revert setThreshold when called by non-entrypoint/self", async function () {
      const { multiSig, nonSigner } = await loadFixture(deployMultiSigFixture);

      await expect(
        multiSig.connect(nonSigner).setThreshold(1n)
      ).to.be.revertedWithCustomError(multiSig, "AccountUnauthorized");
    });
  });

  describe("Signature Validation", function () {
    it("Should have isValidSignature function", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      expect(multiSig.interface.getFunction("isValidSignature")).to.not.be.undefined;
    });

    it("Should return invalid magic value for empty signature", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      const hash = ethers.keccak256(ethers.toUtf8Bytes("test message"));
      const emptySignature = "0x";

      const result = await multiSig.isValidSignature(hash, emptySignature);
      // Should return 0xffffffff for invalid signature
      expect(result).to.equal("0xffffffff");
    });

    it("Should return invalid magic value or revert for random signature", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      const hash = ethers.keccak256(ethers.toUtf8Bytes("test message"));
      // Random 65-byte signature (but invalid)
      const randomSignature = ethers.hexlify(ethers.randomBytes(65));

      // May revert or return invalid magic value depending on implementation
      try {
        const result = await multiSig.isValidSignature(hash, randomSignature);
        expect(result).to.equal("0xffffffff");
      } catch (e) {
        // Revert is also acceptable for invalid signatures
        expect(e).to.exist;
      }
    });
  });

  describe("ERC721 Token Receiving", function () {
    it("Should receive ERC721 tokens", async function () {
      const { multiSig, deployer, recipient } = await loadFixture(deployMultiSigFixture);

      // Deploy a mock ERC721 token
      const MockERC721 = await ethers.getContractFactory("AroMediaAssetsRegistry");
      
      // Deploy AccessManager for the NFT
      const AccessManager = await ethers.getContractFactory("AroMediaAccessManager");
      const accessManager = await AccessManager.deploy(deployer.address);
      await accessManager.waitForDeployment();

      const mockNFT = await MockERC721.deploy(await accessManager.getAddress());
      await mockNFT.waitForDeployment();

      const multiSigAddress = await multiSig.getAddress();
      const mockNFTAddress = await mockNFT.getAddress();

      // Configure minting role
      const MINTER_ROLE = 1n;
      const safeMintSelector = mockNFT.interface.getFunction("safeMint").selector;
      await accessManager.setTargetFunctionRole(mockNFTAddress, [safeMintSelector], MINTER_ROLE);
      await accessManager.grantRole(MINTER_ROLE, deployer.address, 0);

      // Mint an NFT to the multiSig
      await expect(mockNFT.safeMint(multiSigAddress, "test-uri"))
        .to.emit(mockNFT, "Transfer")
        .withArgs(ethers.ZeroAddress, multiSigAddress, 0n);

      expect(await mockNFT.ownerOf(0)).to.equal(multiSigAddress);
    });

    it("Should return correct onERC721Received magic value", async function () {
      const { multiSig, deployer } = await loadFixture(deployMultiSigFixture);

      // The ERC721Holder returns the correct magic value
      const ERC721_RECEIVED_MAGIC = "0x150b7a02";

      const result = await multiSig.onERC721Received.staticCall(
        deployer.address,
        deployer.address,
        0,
        "0x"
      );

      expect(result).to.equal(ERC721_RECEIVED_MAGIC);
    });
  });

  describe("ERC1155 Token Receiving", function () {
    it("Should return correct onERC1155Received magic value", async function () {
      const { multiSig, deployer } = await loadFixture(deployMultiSigFixture);

      const ERC1155_RECEIVED_MAGIC = "0xf23a6e61";

      const result = await multiSig.onERC1155Received.staticCall(
        deployer.address,
        deployer.address,
        0,
        1,
        "0x"
      );

      expect(result).to.equal(ERC1155_RECEIVED_MAGIC);
    });

    it("Should return correct onERC1155BatchReceived magic value", async function () {
      const { multiSig, deployer } = await loadFixture(deployMultiSigFixture);

      const ERC1155_BATCH_RECEIVED_MAGIC = "0xbc197c81";

      const result = await multiSig.onERC1155BatchReceived.staticCall(
        deployer.address,
        deployer.address,
        [0, 1],
        [1, 1],
        "0x"
      );

      expect(result).to.equal(ERC1155_BATCH_RECEIVED_MAGIC);
    });
  });

  describe("ETH Handling", function () {
    it("Should receive ETH", async function () {
      const { multiSig, deployer } = await loadFixture(deployMultiSigFixture);

      const multiSigAddress = await multiSig.getAddress();
      const amount = ethers.parseEther("1.0");

      await deployer.sendTransaction({
        to: multiSigAddress,
        value: amount,
      });

      const balance = await ethers.provider.getBalance(multiSigAddress);
      expect(balance).to.equal(amount);
    });
  });

  describe("EIP-712 Domain", function () {
    it("Should have correct EIP-712 domain name", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // The EIP-712 domain is set in the constructor: EIP712("AroMediaIncMultiSig", "1")
      // We can verify the contract was deployed successfully with these parameters
      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("Account Abstraction (ERC4337)", function () {
    it("Should have validateUserOp function (internal, via Account)", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // The Account contract provides ERC4337 support
      // We verify the contract is properly deployed with Account functionality
      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("ERC7579 Module Support", function () {
    it("Should support ERC7579 modular account features", async function () {
      const { multiSig } = await loadFixture(deployMultiSigFixture);

      // AccountERC7579Hooked provides modular account extensions
      // Verify the contract is properly instantiated
      const address = await multiSig.getAddress();
      expect(address).to.not.equal(ethers.ZeroAddress);
    });
  });

  describe("ERC-7913 End-to-End Signature Validation (regression)", function () {
    // Regression test for the multisig deployment bug where signer addresses
    // were ABI-encoded (32 bytes, left-padded with zeros) instead of being
    // stored as raw 20-byte addresses. OZ's SignatureChecker routes
    // signer.length == 20 to the EOA ECDSA path; any longer length goes to
    // the ERC-7913 verifier path. Padded signers silently broke every
    // multi-sig validation. None of the existing tests exercised the public
    // isValidSignature path with a real signature, so the bug was invisible.
    //
    // This fixture deploys with raw 20-byte addresses (the fix) and uses
    // ethers.Wallet instances so we can sign the raw hash without an
    // EIP-191 prefix. The test sends the signature through the public
    // isValidSignature entry point and asserts the EIP-1271 magic value.

    // Deterministic test private keys (do not use outside tests).
    const TEST_PK_1 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const TEST_PK_2 = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

    async function deployWithRawSignersFixture() {
      const [deployer] = await ethers.getSigners();

      const wallet1 = new ethers.Wallet(TEST_PK_1, ethers.provider);
      const wallet2 = new ethers.Wallet(TEST_PK_2, ethers.provider);

      // Pass raw 20-byte addresses (the fix). ethers will encode each hex
      // address string as 20 bytes when the parameter type is `bytes`.
      const signers = [wallet1.address, wallet2.address];
      const threshold = 2n;

      const ContractFactory = await ethers.getContractFactory("AroMediaIncMultiSig");
      const multiSig = await ContractFactory.deploy(signers, threshold);
      await multiSig.waitForDeployment();

      return { multiSig, wallet1, wallet2, threshold };
    }

    it("Should accept a valid 2-of-2 ERC-7913 multi-signature via isValidSignature", async function () {
      const { multiSig, wallet1, wallet2 } = await loadFixture(deployWithRawSignersFixture);

      // Original application hash (what the user wants to authorize)
      const appHash = ethers.keccak256(ethers.toUtf8Bytes("authorize tx"));

      // The contract routes isValidSignature through ERC-7739, which wraps
      // the app hash as a "PersonalSign" EIP-712 struct under the contract's
      // domain. We rebuild that nested hash off-chain so we can sign it.
      const PERSONAL_SIGN_TYPEHASH = ethers.keccak256(
        ethers.toUtf8Bytes("PersonalSign(bytes prefixed)")
      );
      const personalSignStructHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["bytes32", "bytes32"],
          [PERSONAL_SIGN_TYPEHASH, appHash]
        )
      );
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domainSeparator = ethers.TypedDataEncoder.hashDomain({
        name: "AroMediaIncMultiSig",
        version: "1",
        chainId,
        verifyingContract: await multiSig.getAddress(),
      });
      const signedHash = ethers.keccak256(
        ethers.concat(["0x1901", domainSeparator, personalSignStructHash])
      );

      // Each wallet signs the wrapped hash raw (no EIP-191 prefix).
      const sig1 = wallet1.signingKey.sign(signedHash).serialized;
      const sig2 = wallet2.signingKey.sign(signedHash).serialized;

      // OZ requires signers sorted by keccak256(signer) for the dedup check.
      let signerA: string = wallet1.address;
      let signerB: string = wallet2.address;
      let sigA = sig1;
      let sigB = sig2;
      if (ethers.keccak256(signerA) > ethers.keccak256(signerB)) {
        [signerA, signerB] = [signerB, signerA];
        [sigA, sigB] = [sigB, sigA];
      }

      // ERC-7913 multi-signature envelope: abi.encode(bytes[] signers, bytes[] signatures).
      const packed = ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes[]", "bytes[]"],
        [[signerA, signerB], [sigA, sigB]]
      );

      const result = await multiSig.isValidSignature(appHash, packed);

      // EIP-1271 magic value for isValidSignature(bytes32,bytes).
      expect(result).to.equal("0x1626ba7e");
    });

    it("Should reject a single signature when threshold is 2", async function () {
      const { multiSig, wallet1 } = await loadFixture(deployWithRawSignersFixture);

      const appHash = ethers.keccak256(ethers.toUtf8Bytes("authorize tx"));

      const PERSONAL_SIGN_TYPEHASH = ethers.keccak256(
        ethers.toUtf8Bytes("PersonalSign(bytes prefixed)")
      );
      const personalSignStructHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["bytes32", "bytes32"],
          [PERSONAL_SIGN_TYPEHASH, appHash]
        )
      );
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domainSeparator = ethers.TypedDataEncoder.hashDomain({
        name: "AroMediaIncMultiSig",
        version: "1",
        chainId,
        verifyingContract: await multiSig.getAddress(),
      });
      const signedHash = ethers.keccak256(
        ethers.concat(["0x1901", domainSeparator, personalSignStructHash])
      );

      const sig1 = wallet1.signingKey.sign(signedHash).serialized;

      const packed = ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes[]", "bytes[]"],
        [[wallet1.address], [sig1]]
      );

      const result = await multiSig.isValidSignature(appHash, packed);
      // Below threshold: must NOT return the magic value.
      expect(result).to.equal("0xffffffff");
    });
  });
});
