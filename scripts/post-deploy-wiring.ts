/**
 * @file scripts/post-deploy-wiring.ts
 * @description Post-deployment access-control wiring for the core Aro Media
 *              contract set, executed THROUGH the multisig using the same
 *              method as the admin portal (src/hooks/useEntryPoint.ts):
 *              an ERC-4337 v0.8 PackedUserOperation whose callData is the
 *              ERC-7579 execute(mode, executionData), signed by the multisig
 *              signers (ERC-7913) and submitted via EntryPoint.handleOps.
 *
 * Run AFTER scripts/deploy-all.ts has deployed the full set.
 *
 * Performs two owner/admin-only AccessManager calls, batched into one
 * multisig UserOperation:
 *   1. configureAccessControlForAllContracts(rwa, registry, ftm, sbt)
 *   2. grantRole(ROLE_MINTER, APPROVER_ADDRESS, 0)  -- the approver is the
 *      admin-backend EIP-712 voucher signer for AroSBT.mintWithApproval
 *      (APPROVER_ROLE == ROLE_MINTER).
 *
 * The confidential rail (cAROUSD + AroLiquidityCommitment) is wired by
 * scripts/wire-confidential-rail.ts -- run that too if the rail was deployed
 * (it must be adapted to the same multisig flow, since it is also admin-only).
 *
 * Required environment variables:
 *   APPROVER_ADDRESS       Address that receives ROLE_MINTER
 *   MULTISIG_SIGNER_KEYS   Comma-separated private keys of multisig signers,
 *                          at least `threshold` of them. Used to sign the
 *                          UserOperation. (WALLET_KEY submits handleOps and
 *                          pays the outer tx gas; the inner gas is prefunded
 *                          from the multisig's EntryPoint deposit.)
 *
 * Optional environment variables:
 *   DRY_RUN=1              Build and sign but do not submit; print the UserOp.
 *   ENTRYPOINT_ADDRESS     Override EntryPoint (default v0.8 canonical).
 *   VERIFICATION_GAS_LIMIT, CALL_GAS_LIMIT, PRE_VERIFICATION_GAS  Gas overrides.
 *   ACCESS_MANAGER_ADDRESS, RWA_ADDRESS, ASSETS_REGISTRY_ADDRESS,
 *   FORCED_TRANSFER_MANAGER_ADDRESS, SBT_ADDRESS, MULTISIG_ADDRESS  Address
 *                          overrides (otherwise read from the Ignition
 *                          deployment for the connected chain).
 *
 * Usage:
 *   APPROVER_ADDRESS=0x... MULTISIG_SIGNER_KEYS=0xkey1,0xkey2 \
 *     npx hardhat run scripts/post-deploy-wiring.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { ethers } from "hardhat";

import { ROLE_MINTER } from "../utils/constants";

// ERC-4337 EntryPoint v0.8 (matches the admin portal's CONTRACT_ADDRESSES.entryPoint).
const DEFAULT_ENTRYPOINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";

const ENTRYPOINT_ABI = [
  "function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function depositTo(address account) payable",
];

const MULTISIG_ABI = [
  "function execute(bytes32 mode, bytes executionCalldata) payable",
  "function threshold() view returns (uint64)",
];

const ACCESS_MANAGER_ABI = [
  "function configureAccessControlForAllContracts(address rwaToken, address assetsRegistry, address forcedTransferManager, address sbt)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
];

// ERC-4337 v0.8 PackedUserOperation EIP-712 type (mirrors useEntryPoint.ts).
const USEROP_TYPES = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
  ],
};

function requireAddressEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} environment variable is required.`);
  if (!/^0x[a-fA-F0-9]{40}$/.test(v)) throw new Error(`${name}="${v}" is not a valid Ethereum address.`);
  return v;
}

function resolveAddress(envName: string, ignitionKey: string, deployed: Record<string, string>): string {
  const fromEnv = process.env[envName];
  if (fromEnv) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(fromEnv)) throw new Error(`${envName}="${fromEnv}" is not a valid address.`);
    return fromEnv;
  }
  const fromFile = deployed[ignitionKey];
  if (!fromFile) {
    throw new Error(`Could not resolve ${ignitionKey}. Set ${envName}, or run deploy-all.ts first.`);
  }
  return fromFile;
}

// ERC-7579 execution mode: [callType][execType][unused...]. (mirrors useMultisig.buildExecutionMode)
function buildExecutionMode(callType: "single" | "batch", execType: "default" | "try" = "default"): string {
  const callByte = callType === "single" ? "00" : "01";
  const execByte = execType === "default" ? "00" : "01";
  return "0x" + callByte + execByte + "0".repeat(60);
}

// Pack two uint128 into bytes32 (mirrors useEntryPoint.packUint128).
function packUint128(high: bigint, low: bigint): string {
  return ethers.concat([
    ethers.zeroPadValue(ethers.toBeHex(high), 16),
    ethers.zeroPadValue(ethers.toBeHex(low), 16),
  ]);
}

async function main() {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const approver = requireAddressEnv("APPROVER_ADDRESS");
  const entryPointAddr = process.env.ENTRYPOINT_ADDRESS || DEFAULT_ENTRYPOINT;

  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  const deploymentsFile = path.resolve(
    __dirname, "..", "ignition", "deployments", `chain-${chainId}`, "deployed_addresses.json",
  );
  let deployed: Record<string, string> = {};
  if (fs.existsSync(deploymentsFile)) {
    deployed = JSON.parse(fs.readFileSync(deploymentsFile, "utf8"));
  }

  const multisigAddr = resolveAddress("MULTISIG_ADDRESS", "AroMediaIncMultiSigModule#AroMediaIncMultiSig", deployed);
  const accessManagerAddr = resolveAddress("ACCESS_MANAGER_ADDRESS", "AroMediaAccessManagerModule#AroMediaAccessManager", deployed);
  const rwaAddr = resolveAddress("RWA_ADDRESS", "AroMediaRWAModule#AroMediaRWA", deployed);
  const registryAddr = resolveAddress("ASSETS_REGISTRY_ADDRESS", "AroMediaAssetsRegistryModule#AroMediaAssetsRegistry", deployed);
  const ftmAddr = resolveAddress("FORCED_TRANSFER_MANAGER_ADDRESS", "ForcedTransferManagerModule#ForcedTransferManager", deployed);
  const sbtAddr = resolveAddress("SBT_ADDRESS", "AroSBTModule#AroSBT", deployed);

  // --- Parse signer keys and confirm threshold -------------------------------
  const signerKeysRaw = process.env.MULTISIG_SIGNER_KEYS;
  if (!signerKeysRaw) throw new Error("MULTISIG_SIGNER_KEYS environment variable is required.");
  const signerWallets = signerKeysRaw
    .split(",").map((k) => k.trim()).filter(Boolean)
    .map((k) => new ethers.Wallet(k, ethers.provider));

  const multisig = new ethers.Contract(multisigAddr, MULTISIG_ABI, ethers.provider);
  const threshold: bigint = await multisig.threshold();
  if (BigInt(signerWallets.length) < threshold) {
    throw new Error(`Need at least ${threshold} signer keys in MULTISIG_SIGNER_KEYS, got ${signerWallets.length}.`);
  }

  const [bundler] = await ethers.getSigners(); // WALLET_KEY: submits handleOps
  const entryPoint = new ethers.Contract(entryPointAddr, ENTRYPOINT_ABI, bundler);

  // --- Build the two inner AccessManager calls -------------------------------
  const amIface = new ethers.Interface(ACCESS_MANAGER_ABI);
  const calls = [
    {
      target: accessManagerAddr,
      value: 0n,
      data: amIface.encodeFunctionData("configureAccessControlForAllContracts", [rwaAddr, registryAddr, ftmAddr, sbtAddr]),
    },
    {
      target: accessManagerAddr,
      value: 0n,
      data: amIface.encodeFunctionData("grantRole", [ROLE_MINTER, approver, 0]),
    },
  ];

  // ERC-7579 batch execution data + execute() callData (mirrors useEntryPoint.encodeBatchExecuteCallData)
  const executionData = coder.encode(
    ["(address,uint256,bytes)[]"],
    [calls.map((c) => [c.target, c.value, c.data])],
  );
  const msIface = new ethers.Interface(MULTISIG_ABI);
  const callData = msIface.encodeFunctionData("execute", [buildExecutionMode("batch"), executionData]);

  // --- Assemble the PackedUserOperation --------------------------------------
  const nonce: bigint = await entryPoint.getNonce(multisigAddr, 0n);
  const fee = await ethers.provider.getFeeData();
  const maxFeePerGas = fee.maxFeePerGas ?? ethers.parseUnits("1", "gwei");
  const maxPriorityFeePerGas = fee.maxPriorityFeePerGas ?? ethers.parseUnits("0.1", "gwei");

  const verificationGasLimit = BigInt(process.env.VERIFICATION_GAS_LIMIT ?? "500000");
  const callGasLimit = BigInt(process.env.CALL_GAS_LIMIT ?? "3000000"); // batch wiring is many SSTOREs
  const preVerificationGas = BigInt(process.env.PRE_VERIFICATION_GAS ?? "100000");

  const userOp: Record<string, unknown> = {
    sender: multisigAddr,
    nonce,
    initCode: "0x",
    callData,
    accountGasLimits: packUint128(verificationGasLimit, callGasLimit),
    preVerificationGas,
    gasFees: packUint128(maxPriorityFeePerGas, maxFeePerGas),
    paymasterAndData: "0x",
    signature: "0x",
  };

  // --- Sign with the multisig signers (ERC-4337 v0.8 typed data) -------------
  const domain = { name: "ERC4337", version: "1", chainId, verifyingContract: entryPointAddr };
  const signMessage = {
    sender: userOp.sender, nonce: userOp.nonce, initCode: userOp.initCode, callData: userOp.callData,
    accountGasLimits: userOp.accountGasLimits, preVerificationGas: userOp.preVerificationGas,
    gasFees: userOp.gasFees, paymasterAndData: userOp.paymasterAndData,
  };

  // Use exactly `threshold` signers.
  const signing = signerWallets.slice(0, Number(threshold));
  const signed = await Promise.all(
    signing.map(async (w) => ({
      signer: ethers.getAddress(w.address) as string, // raw 20-byte ERC-7913 signer (post encoding fix)
      signature: await w.signTypedData(domain, USEROP_TYPES, signMessage),
    })),
  );

  // ERC-7913 envelope: abi.encode(bytes[] signers, bytes[] signatures), signers
  // sorted by keccak256(signer) (matches OZ MultiSignerERC7913 dedup expectation).
  signed.sort((a, b) => (ethers.keccak256(a.signer) < ethers.keccak256(b.signer) ? -1 : 1));
  const envelope = coder.encode(
    ["bytes[]", "bytes[]"],
    [signed.map((s) => s.signer), signed.map((s) => s.signature)],
  );
  userOp.signature = envelope;

  // --- Report ----------------------------------------------------------------
  console.log(`Chain                : ${chainId}`);
  console.log(`EntryPoint           : ${entryPointAddr}`);
  console.log(`Multisig (sender)    : ${multisigAddr}`);
  console.log(`AccessManager        : ${accessManagerAddr}`);
  console.log(`Approver (ROLE_MINTER): ${approver}`);
  console.log(`Threshold / signing  : ${threshold} / ${signing.map((w) => w.address).join(", ")}`);
  console.log(`Nonce                : ${nonce}`);

  const deposit: bigint = await entryPoint.balanceOf(multisigAddr);
  console.log(`Multisig EP deposit  : ${ethers.formatEther(deposit)} ETH`);
  if (deposit === 0n) {
    console.log(
      "\nWARNING: the multisig has no EntryPoint deposit, so handleOps will " +
        "revert (AA21). Fund it first, e.g.:\n" +
        `  entryPoint.depositTo(${multisigAddr}) with value, or send via the admin portal.`,
    );
  }

  if (process.env.DRY_RUN === "1") {
    console.log("\nDRY_RUN=1 -- not submitting. UserOp:");
    console.log(JSON.stringify(userOp, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    return;
  }

  console.log("\nSubmitting via EntryPoint.handleOps...");
  const tx = await entryPoint.handleOps([userOp], bundler.address);
  console.log(`  tx: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`  mined in block ${receipt?.blockNumber}. Status: ${receipt?.status === 1 ? "success" : "failed"}`);
  console.log("\nNext: run scripts/wire-confidential-rail.ts (same multisig flow) for the cAROUSD rail, if deployed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
