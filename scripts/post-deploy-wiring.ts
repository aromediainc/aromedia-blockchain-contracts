/**
 * @file scripts/post-deploy-wiring.ts
 * @description Post-deployment access-control wiring for the core Aro Media
 *              contract set. Run AFTER scripts/deploy-all.ts has deployed the
 *              full set to a network.
 *
 * Performs the two operations that pair with a fresh deploy:
 *   1. AccessManager.configureAccessControlForAllContracts(rwa, registry, ftm, sbt)
 *      -- binds every managed contract's restricted selectors to their roles.
 *   2. AccessManager.grantRole(ROLE_MINTER, APPROVER_ADDRESS, 0)
 *      -- grants the admin-backend approver key minting authority. ROLE_MINTER
 *         doubles as APPROVER_ROLE on AroSBT, so this is also the key whose
 *         EIP-712 signature AroSBT.mintWithApproval accepts.
 *
 * The confidential payment rail (cAROUSD + AroLiquidityCommitment) is wired
 * separately by scripts/wire-confidential-rail.ts -- run that too if the rail
 * was deployed.
 *
 * OWNERSHIP NOTE: configureAccessControlForAllContracts is onlyOwner and
 * grantRole requires ADMIN_ROLE (role 0). Both belong to the AccessManager
 * owner, which is the AroMediaIncMultiSig. If the signer running this script is
 * not the owner, the script does NOT broadcast; it prints the target address
 * and ABI-encoded calldata for each call so they can be submitted through the
 * multisig. If the signer IS the owner, it executes them directly.
 *
 * Required environment variables:
 *   APPROVER_ADDRESS         Admin-backend EIP-712 voucher signer (gets ROLE_MINTER)
 *
 * Optional environment variables (override the on-disk Ignition addresses):
 *   ACCESS_MANAGER_ADDRESS, RWA_ADDRESS, ASSETS_REGISTRY_ADDRESS,
 *   FORCED_TRANSFER_MANAGER_ADDRESS, SBT_ADDRESS
 *
 * Usage:
 *   APPROVER_ADDRESS=0x... npx hardhat run scripts/post-deploy-wiring.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { ethers } from "hardhat";

import { ROLE_MINTER } from "../utils/constants";

function requireAddressEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`${name} environment variable is required.`);
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(v)) {
    throw new Error(`${name}="${v}" is not a valid Ethereum address.`);
  }
  return v;
}

/**
 * Resolve a deployed address: prefer the explicit env override, otherwise read
 * it from the Ignition deployment file for the connected chain.
 */
function resolveAddress(
  envName: string,
  ignitionKey: string,
  deployed: Record<string, string>,
): string {
  const fromEnv = process.env[envName];
  if (fromEnv) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(fromEnv)) {
      throw new Error(`${envName}="${fromEnv}" is not a valid Ethereum address.`);
    }
    return fromEnv;
  }
  const fromFile = deployed[ignitionKey];
  if (!fromFile) {
    throw new Error(
      `Could not resolve ${ignitionKey}. Set ${envName} explicitly, or run ` +
        `scripts/deploy-all.ts first so it appears in deployed_addresses.json.`,
    );
  }
  return fromFile;
}

async function main() {
  const approver = requireAddressEnv("APPROVER_ADDRESS");

  const chainId = (await ethers.provider.getNetwork()).chainId;
  const deploymentsFile = path.resolve(
    __dirname,
    "..",
    "ignition",
    "deployments",
    `chain-${chainId}`,
    "deployed_addresses.json",
  );

  let deployed: Record<string, string> = {};
  if (fs.existsSync(deploymentsFile)) {
    deployed = JSON.parse(fs.readFileSync(deploymentsFile, "utf8"));
  } else if (
    !process.env.ACCESS_MANAGER_ADDRESS ||
    !process.env.RWA_ADDRESS ||
    !process.env.ASSETS_REGISTRY_ADDRESS ||
    !process.env.FORCED_TRANSFER_MANAGER_ADDRESS ||
    !process.env.SBT_ADDRESS
  ) {
    throw new Error(
      `No deployment file at ${deploymentsFile} and not all address env vars are set. ` +
        `Deploy first, or provide ACCESS_MANAGER_ADDRESS / RWA_ADDRESS / ` +
        `ASSETS_REGISTRY_ADDRESS / FORCED_TRANSFER_MANAGER_ADDRESS / SBT_ADDRESS.`,
    );
  }

  const accessManagerAddr = resolveAddress(
    "ACCESS_MANAGER_ADDRESS",
    "AroMediaAccessManagerModule#AroMediaAccessManager",
    deployed,
  );
  const rwaAddr = resolveAddress("RWA_ADDRESS", "AroMediaRWAModule#AroMediaRWA", deployed);
  const registryAddr = resolveAddress(
    "ASSETS_REGISTRY_ADDRESS",
    "AroMediaAssetsRegistryModule#AroMediaAssetsRegistry",
    deployed,
  );
  const ftmAddr = resolveAddress(
    "FORCED_TRANSFER_MANAGER_ADDRESS",
    "ForcedTransferManagerModule#ForcedTransferManager",
    deployed,
  );
  const sbtAddr = resolveAddress("SBT_ADDRESS", "AroSBTModule#AroSBT", deployed);

  const accessManager = await ethers.getContractAt("AroMediaAccessManager", accessManagerAddr);
  const [signer] = await ethers.getSigners();
  const owner: string = await accessManager.owner();

  console.log(`Network chainId      : ${chainId}`);
  console.log(`AccessManager        : ${accessManagerAddr}`);
  console.log(`  RWA token          : ${rwaAddr}`);
  console.log(`  Assets registry    : ${registryAddr}`);
  console.log(`  ForcedTransferMgr  : ${ftmAddr}`);
  console.log(`  SBT                 : ${sbtAddr}`);
  console.log(`Approver (ROLE_MINTER): ${approver}`);
  console.log(`AccessManager owner  : ${owner}`);
  console.log(`Connected signer     : ${signer.address}`);

  // Build the two operations.
  const ops: { label: string; data: string }[] = [
    {
      label: "configureAccessControlForAllContracts(rwa, registry, ftm, sbt)",
      data: accessManager.interface.encodeFunctionData("configureAccessControlForAllContracts", [
        rwaAddr,
        registryAddr,
        ftmAddr,
        sbtAddr,
      ]),
    },
    {
      label: `grantRole(ROLE_MINTER=${ROLE_MINTER}, approver, 0)`,
      data: accessManager.interface.encodeFunctionData("grantRole", [ROLE_MINTER, approver, 0]),
    },
  ];

  const signerIsOwner = signer.address.toLowerCase() === owner.toLowerCase();

  if (!signerIsOwner) {
    console.log(
      "\nConnected signer is NOT the AccessManager owner (the multisig). " +
        "Not broadcasting. Submit each call below through the multisig:\n",
    );
    for (const op of ops) {
      console.log(`  ${op.label}`);
      console.log(`    to   : ${accessManagerAddr}`);
      console.log(`    data : ${op.data}\n`);
    }
    console.log(
      "After these land, run scripts/wire-confidential-rail.ts (also via the " +
        "multisig) to wire the cAROUSD rail, if deployed.",
    );
    return;
  }

  console.log("\nSigner is the owner. Executing...\n");
  for (const op of ops) {
    console.log(`  -> ${op.label}`);
    const tx = await signer.sendTransaction({ to: accessManagerAddr, data: op.data });
    await tx.wait();
    console.log(`     ok (${tx.hash})`);
  }

  console.log(
    "\nDone. Next: run scripts/wire-confidential-rail.ts to wire the cAROUSD rail, if deployed.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
