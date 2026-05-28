/**
 * @file scripts/post-deploy-wiring.ts
 *
 * @deprecated Superseded by the Deployment Setup section on the admin
 * portal's /access-control page (aromedia-admin-portal). The portal
 * escalates the same two AccessManager calls
 * (configureAccessControlForAllContracts + grantRole(ROLE_MINTER,
 * approver, 0)) as one multisig transaction through the standard
 * UserOperation pipeline. Prefer the portal for new deployments.
 *
 * This script remains runnable as a fallback for one release cycle.
 * Planned removal in the next contracts release once the portal feature
 * is in use.
 *
 * @description Post-deployment access-control wiring for the core Aro Media
 *              contract set, executed THROUGH the multisig using the admin
 *              portal's ERC-4337 v0.8 + ERC-7913 method via the shared
 *              scripts/lib/multisig-userop helper.
 *
 * Run AFTER scripts/deploy-all.ts.
 *
 * Inner calls (batched into one ERC-7579 execute):
 *   1. configureAccessControlForAllContracts(rwa, registry, ftm, sbt)
 *   2. grantRole(ROLE_MINTER, APPROVER_ADDRESS, 0)  -- APPROVER_ROLE on AroSBT
 *                                                     equals ROLE_MINTER, so
 *                                                     this is the EIP-712
 *                                                     voucher signer for
 *                                                     mintWithApproval.
 *
 * The cAROUSD rail is wired by scripts/wire-confidential-rail.ts, which uses
 * the same helper.
 *
 * Required environment variables:
 *   APPROVER_ADDRESS       Address that receives ROLE_MINTER.
 *   MULTISIG_SIGNER_KEYS   Comma-separated private keys; at least `threshold`
 *                          must be supplied. They sign the UserOperation.
 *                          WALLET_KEY submits handleOps as the bundler.
 *
 * Optional environment variables:
 *   DRY_RUN=1              Build and sign but do not submit; print the UserOp.
 *   AUTO_DEPOSIT_ETH       If set (e.g. "0.05"), and the multisig's EntryPoint
 *                          balance is below this amount, the bundler will call
 *                          EntryPoint.depositTo(multisig, value=this) to
 *                          mitigate AA21 (same mechanism as the portal's
 *                          useDepositToEntryPoint hook).
 *   ENTRYPOINT_ADDRESS     Override EntryPoint (default v0.8 canonical).
 *   VERIFICATION_GAS_LIMIT, CALL_GAS_LIMIT, PRE_VERIFICATION_GAS
 *   ACCESS_MANAGER_ADDRESS, RWA_ADDRESS, ASSETS_REGISTRY_ADDRESS,
 *   FORCED_TRANSFER_MANAGER_ADDRESS, SBT_ADDRESS, MULTISIG_ADDRESS  Address
 *                          overrides (otherwise read from the Ignition
 *                          deployment for the connected chain).
 *
 * Usage:
 *   APPROVER_ADDRESS=0x... MULTISIG_SIGNER_KEYS=0xkey1,0xkey2 \
 *     [AUTO_DEPOSIT_ETH=0.05] \
 *     npx hardhat run scripts/post-deploy-wiring.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { Interface, formatEther, parseEther } from "ethers";
import { ethers } from "hardhat";

import { ROLE_MINTER } from "../utils/constants";
import {
  buildPackedUserOp,
  DEFAULT_ENTRYPOINT_V08,
  encodeBatchExecuteCallData,
  ensureMultisigPrefund,
  readMultisigThreshold,
  signUserOpEnvelope,
  submitHandleOps,
} from "./lib/multisig-userop";

const ACCESS_MANAGER_ABI = [
  "function configureAccessControlForAllContracts(address rwaToken, address assetsRegistry, address forcedTransferManager, address sbt)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
];

function requireAddressEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} environment variable is required.`);
  if (!/^0x[a-fA-F0-9]{40}$/.test(v)) {
    throw new Error(`${name}="${v}" is not a valid Ethereum address.`);
  }
  return v;
}

function resolveAddress(envName: string, ignitionKey: string, deployed: Record<string, string>): string {
  const fromEnv = process.env[envName];
  if (fromEnv) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(fromEnv)) {
      throw new Error(`${envName}="${fromEnv}" is not a valid address.`);
    }
    return fromEnv;
  }
  const fromFile = deployed[ignitionKey];
  if (!fromFile) {
    throw new Error(
      `Could not resolve ${ignitionKey}. Set ${envName}, or run deploy-all.ts first.`,
    );
  }
  return fromFile;
}

async function main() {
  const approver = requireAddressEnv("APPROVER_ADDRESS");
  const entryPointAddress = process.env.ENTRYPOINT_ADDRESS || DEFAULT_ENTRYPOINT_V08;
  const autoDepositEth = process.env.AUTO_DEPOSIT_ETH;
  const depositAmount = autoDepositEth ? parseEther(autoDepositEth) : 0n;

  const signerKeysRaw = process.env.MULTISIG_SIGNER_KEYS;
  if (!signerKeysRaw) throw new Error("MULTISIG_SIGNER_KEYS environment variable is required.");
  const signerKeys = signerKeysRaw.split(",").map((k) => k.trim()).filter(Boolean);

  const provider = ethers.provider;
  const net = await provider.getNetwork();
  const chainId = net.chainId;

  // --- Resolve deployed addresses --------------------------------------------
  const deploymentsFile = path.resolve(
    __dirname, "..", "ignition", "deployments", `chain-${chainId}`, "deployed_addresses.json",
  );
  const deployed: Record<string, string> = fs.existsSync(deploymentsFile)
    ? JSON.parse(fs.readFileSync(deploymentsFile, "utf8"))
    : {};

  const multisigAddress = resolveAddress("MULTISIG_ADDRESS", "AroMediaIncMultiSigModule#AroMediaIncMultiSig", deployed);
  const accessManagerAddr = resolveAddress("ACCESS_MANAGER_ADDRESS", "AroMediaAccessManagerModule#AroMediaAccessManager", deployed);
  const rwaAddr = resolveAddress("RWA_ADDRESS", "AroMediaRWAModule#AroMediaRWA", deployed);
  const registryAddr = resolveAddress("ASSETS_REGISTRY_ADDRESS", "AroMediaAssetsRegistryModule#AroMediaAssetsRegistry", deployed);
  const ftmAddr = resolveAddress("FORCED_TRANSFER_MANAGER_ADDRESS", "ForcedTransferManagerModule#ForcedTransferManager", deployed);
  const sbtAddr = resolveAddress("SBT_ADDRESS", "AroSBTModule#AroSBT", deployed);

  // --- Build the two inner AccessManager calls -------------------------------
  const amIface = new Interface(ACCESS_MANAGER_ABI);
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

  // --- Build, sign, and prepare the UserOp -----------------------------------
  const callData = encodeBatchExecuteCallData(calls);
  const userOp = await buildPackedUserOp({
    provider,
    multisigAddress,
    entryPointAddress,
    callData,
    gas: {
      verificationGasLimit: process.env.VERIFICATION_GAS_LIMIT ? BigInt(process.env.VERIFICATION_GAS_LIMIT) : undefined,
      callGasLimit: process.env.CALL_GAS_LIMIT ? BigInt(process.env.CALL_GAS_LIMIT) : undefined,
      preVerificationGas: process.env.PRE_VERIFICATION_GAS ? BigInt(process.env.PRE_VERIFICATION_GAS) : undefined,
    },
  });

  const threshold = await readMultisigThreshold(provider, multisigAddress);
  userOp.signature = await signUserOpEnvelope({
    userOp,
    chainId,
    entryPointAddress,
    signerKeys,
    threshold: Number(threshold),
    provider,
  });

  // --- Report ----------------------------------------------------------------
  const [bundler] = await ethers.getSigners();
  console.log(`Chain                : ${chainId}`);
  console.log(`EntryPoint           : ${entryPointAddress}`);
  console.log(`Multisig (sender)    : ${multisigAddress}`);
  console.log(`AccessManager        : ${accessManagerAddr}`);
  console.log(`Approver (ROLE_MINTER): ${approver}`);
  console.log(`Threshold / supplied : ${threshold} / ${signerKeys.length}`);
  console.log(`Bundler              : ${bundler.address}`);
  console.log(`Nonce                : ${userOp.nonce}`);

  // --- Mitigate AA21 (admin-portal-style) ------------------------------------
  const prefund = await ensureMultisigPrefund({
    bundler,
    multisigAddress,
    entryPointAddress,
    options: {
      minBalance: depositAmount, // top up if below the configured deposit amount
      depositAmount,
    },
  });
  console.log(
    `EP deposit           : before=${formatEther(prefund.balanceBefore)} ` +
      `deposited=${formatEther(prefund.deposited)} after=${formatEther(prefund.balanceAfter)} ETH`,
  );
  if (prefund.balanceAfter === 0n) {
    console.log(
      "WARNING: multisig has no EntryPoint deposit. handleOps will revert " +
        "(AA21 didn't pay prefund). Set AUTO_DEPOSIT_ETH=<amount> to auto-fund.",
    );
  }

  if (process.env.DRY_RUN === "1") {
    console.log("\nDRY_RUN=1 -- not submitting. UserOp:");
    console.log(JSON.stringify(userOp, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
    return;
  }

  console.log("\nSubmitting via EntryPoint.handleOps...");
  const receipt = await submitHandleOps({
    bundler,
    entryPointAddress,
    signedUserOp: userOp,
    beneficiary: bundler.address,
  });
  console.log(`  mined in block ${receipt?.blockNumber}. Status: ${receipt?.status === 1 ? "success" : "failed"}`);
  console.log("\nNext: run scripts/wire-confidential-rail.ts (same multisig flow) for the cAROUSD rail, if deployed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
