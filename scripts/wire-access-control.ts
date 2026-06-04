/**
 * @file scripts/wire-access-control.ts
 *
 * @description Deploy-time access-control wiring for the core Aro Media contract
 *              set, executed as plain transactions by the DEPLOYER EOA.
 *
 * This is the bootstrap counterpart to the now post-handoff-only multisig
 * scripts. Because the AccessManager is deployed with the deployer as its
 * initial authority (ADMIN_ROLE + Ownable owner), the one-time wiring no longer
 * needs the ERC-4337 + ERC-7913 UserOp pipeline -- it is just two direct calls:
 *
 *   1. configureAccessControlForAllContracts(rwa, registry, ftm, sbt)  [onlyOwner]
 *   2. grantRole(ROLE_MINTER, APPROVER_ADDRESS, 0)                     [ADMIN_ROLE]
 *
 * Run AFTER scripts/deploy-all.ts and BEFORE scripts/handoff-authority.ts.
 * The confidential rail (cAROUSD / AroLiquidityCommitment) is wired separately;
 * run that as the deployer too while authority still rests with the deployer.
 *
 * Required environment variables:
 *   APPROVER_ADDRESS   Address that receives ROLE_MINTER (the EIP-712 voucher
 *                      signer for AroSBT mintWithApproval).
 *
 * Optional environment variables:
 *   DRY_RUN=1          Print the planned calls and exit without sending.
 *   ACCESS_MANAGER_ADDRESS, RWA_ADDRESS, ASSETS_REGISTRY_ADDRESS,
 *   FORCED_TRANSFER_MANAGER_ADDRESS, SBT_ADDRESS   Address overrides
 *                      (otherwise read from the Ignition deployment for the
 *                      connected chain).
 *
 * Usage:
 *   APPROVER_ADDRESS=0x... \
 *     npx hardhat run scripts/wire-access-control.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { ethers } from "hardhat";

import { ROLE_MINTER } from "../utils/constants";

const ACCESS_MANAGER_ABI = [
  "function owner() view returns (address)",
  "function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)",
  "function configureAccessControlForAllContracts(address rwaToken, address assetsRegistry, address forcedTransferManager, address sbt)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
];

const ROLE_ORG_ADMIN = 0n; // AccessManager ADMIN_ROLE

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
    throw new Error(`Could not resolve ${ignitionKey}. Set ${envName}, or run deploy-all.ts first.`);
  }
  return fromFile;
}

async function main() {
  const approver = requireAddressEnv("APPROVER_ADDRESS");
  const dryRun = process.env.DRY_RUN === "1";

  const provider = ethers.provider;
  const { chainId } = await provider.getNetwork();

  // --- Resolve deployed addresses --------------------------------------------
  const deploymentsFile = path.resolve(
    __dirname, "..", "ignition", "deployments", `chain-${chainId}`, "deployed_addresses.json",
  );
  const deployed: Record<string, string> = fs.existsSync(deploymentsFile)
    ? JSON.parse(fs.readFileSync(deploymentsFile, "utf8"))
    : {};

  const accessManagerAddr = resolveAddress("ACCESS_MANAGER_ADDRESS", "AroMediaAccessManagerModule#AroMediaAccessManager", deployed);
  const rwaAddr = resolveAddress("RWA_ADDRESS", "AroMediaRWAModule#AroMediaRWA", deployed);
  const registryAddr = resolveAddress("ASSETS_REGISTRY_ADDRESS", "AroMediaAssetsRegistryModule#AroMediaAssetsRegistry", deployed);
  const ftmAddr = resolveAddress("FORCED_TRANSFER_MANAGER_ADDRESS", "ForcedTransferManagerModule#ForcedTransferManager", deployed);
  const sbtAddr = resolveAddress("SBT_ADDRESS", "AroSBTModule#AroSBT", deployed);

  const [deployer] = await ethers.getSigners();
  const am = new ethers.Contract(accessManagerAddr, ACCESS_MANAGER_ABI, deployer);

  console.log(`Chain               : ${chainId}`);
  console.log(`Deployer (caller)   : ${deployer.address}`);
  console.log(`AccessManager       : ${accessManagerAddr}`);
  console.log(`RWA                 : ${rwaAddr}`);
  console.log(`AssetsRegistry      : ${registryAddr}`);
  console.log(`ForcedTransferMgr   : ${ftmAddr}`);
  console.log(`SBT                 : ${sbtAddr}`);
  console.log(`Approver (ROLE_MINTER): ${approver}`);

  // --- Preconditions: deployer must still hold authority ---------------------
  const currentOwner: string = await am.owner();
  const [deployerIsAdmin] = await am.hasRole(ROLE_ORG_ADMIN, deployer.address);
  if (currentOwner.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(
      `Owner is ${currentOwner}, not the deployer ${deployer.address}. ` +
        `configureAccessControlForAllContracts is onlyOwner -- has authority already been handed off?`,
    );
  }
  if (!deployerIsAdmin) {
    throw new Error(`Deployer ${deployer.address} does not hold ORG_ADMIN (role 0); cannot grantRole.`);
  }

  if (dryRun) {
    console.log("\nDRY_RUN=1 -- planned calls (not sent):");
    console.log(`  1. configureAccessControlForAllContracts(${rwaAddr}, ${registryAddr}, ${ftmAddr}, ${sbtAddr})`);
    console.log(`  2. grantRole(${ROLE_MINTER} /* ROLE_MINTER */, ${approver}, 0)`);
    return;
  }

  // --- 1. Wire all target function roles -------------------------------------
  console.log("\n[1/2] configureAccessControlForAllContracts ...");
  const tx1 = await am.configureAccessControlForAllContracts(rwaAddr, registryAddr, ftmAddr, sbtAddr);
  const r1 = await tx1.wait();
  console.log(`      mined in block ${r1?.blockNumber} (${r1?.status === 1 ? "success" : "FAILED"})`);

  // --- 2. Grant the approver ROLE_MINTER (AroSBT mintWithApproval signer) -----
  console.log("[2/2] grantRole(ROLE_MINTER, approver, 0) ...");
  const tx2 = await am.grantRole(ROLE_MINTER, approver, 0);
  const r2 = await tx2.wait();
  console.log(`      mined in block ${r2?.blockNumber} (${r2?.status === 1 ? "success" : "FAILED"})`);

  console.log(
    "\nWiring complete. Next: wire the confidential rail as the deployer if deployed, " +
      "then run scripts/handoff-authority.ts to transfer authority to the multisig.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
