/**
 * @file scripts/handoff-authority.ts
 *
 * @description Transfers AroMediaAccessManager authority from the deployer EOA
 *              to the Company MultiSig, as the final deploy-time step.
 *
 * The AccessManager has TWO authorities that must move together:
 *   - AccessManager ADMIN_ROLE (role 0 / ORG_ADMIN) -> gates grantRole,
 *     setTargetFunctionRole, etc.
 *   - Ownable owner                                  -> gates the
 *     configureAccessControlFor* helpers.
 *
 * Order matters. We grant before we renounce so the manager is never left
 * without an admin:
 *   1. grantRole(ROLE_ORG_ADMIN, multisig, 0)   -- multisig becomes admin
 *   2. transferOwnership(multisig)              -- multisig becomes owner
 *   3. renounceRole(ROLE_ORG_ADMIN, deployer)  -- deployer drops admin LAST
 *
 * Run AFTER scripts/wire-access-control.ts (and the confidential-rail wiring).
 * Once this completes, all further governance goes through the multisig
 * (admin portal Deployment Setup / UserOp scripts).
 *
 * Optional environment variables:
 *   DRY_RUN=1          Print the planned calls and exit without sending.
 *   MULTISIG_ADDRESS, ACCESS_MANAGER_ADDRESS   Address overrides (otherwise
 *                      read from the Ignition deployment for the connected chain).
 *   ALLOW_EOA_TARGET=1 Bypass the "multisig has no code" safety check. Only set
 *                      this if you intentionally hand off to an EOA/Safe that is
 *                      not yet deployed at this address (NOT recommended).
 *
 * Usage:
 *   npx hardhat run scripts/handoff-authority.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { ethers } from "hardhat";

const ACCESS_MANAGER_ABI = [
  "function owner() view returns (address)",
  "function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
  "function renounceRole(uint64 roleId, address callerConfirmation)",
  "function transferOwnership(address newOwner)",
];

const ROLE_ORG_ADMIN = 0n; // AccessManager ADMIN_ROLE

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
  const dryRun = process.env.DRY_RUN === "1";
  const allowEoaTarget = process.env.ALLOW_EOA_TARGET === "1";

  const provider = ethers.provider;
  const { chainId } = await provider.getNetwork();

  const deploymentsFile = path.resolve(
    __dirname, "..", "ignition", "deployments", `chain-${chainId}`, "deployed_addresses.json",
  );
  const deployed: Record<string, string> = fs.existsSync(deploymentsFile)
    ? JSON.parse(fs.readFileSync(deploymentsFile, "utf8"))
    : {};

  const accessManagerAddr = resolveAddress("ACCESS_MANAGER_ADDRESS", "AroMediaAccessManagerModule#AroMediaAccessManager", deployed);
  const multisigAddr = resolveAddress("MULTISIG_ADDRESS", "AroMediaIncMultiSigModule#AroMediaIncMultiSig", deployed);

  const [deployer] = await ethers.getSigners();
  const am = new ethers.Contract(accessManagerAddr, ACCESS_MANAGER_ABI, deployer);

  console.log(`Chain             : ${chainId}`);
  console.log(`Deployer (caller) : ${deployer.address}`);
  console.log(`AccessManager     : ${accessManagerAddr}`);
  console.log(`MultiSig (target) : ${multisigAddr}`);

  // --- Preconditions ---------------------------------------------------------
  if (multisigAddr.toLowerCase() === deployer.address.toLowerCase()) {
    throw new Error("Handoff target equals the deployer; nothing to hand off.");
  }

  const currentOwner: string = await am.owner();
  const [deployerIsAdmin] = await am.hasRole(ROLE_ORG_ADMIN, deployer.address);
  if (currentOwner.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(`Owner is ${currentOwner}, not the deployer ${deployer.address}; cannot transferOwnership. Handoff may already be done.`);
  }
  if (!deployerIsAdmin) {
    throw new Error(`Deployer ${deployer.address} does not hold ORG_ADMIN (role 0); cannot grant it to the multisig.`);
  }

  const code = await provider.getCode(multisigAddr);
  if (code === "0x" && !allowEoaTarget) {
    throw new Error(
      `Handoff target ${multisigAddr} has no contract code. If the multisig is not yet ` +
        `deployed (or its deploy is broken), handing authority to it would brick the manager. ` +
        `Set ALLOW_EOA_TARGET=1 only if you are intentionally targeting an EOA/Safe.`,
    );
  }

  if (dryRun) {
    console.log("\nDRY_RUN=1 -- planned calls (not sent):");
    console.log(`  1. grantRole(0 /* ORG_ADMIN */, ${multisigAddr}, 0)`);
    console.log(`  2. transferOwnership(${multisigAddr})`);
    console.log(`  3. renounceRole(0 /* ORG_ADMIN */, ${deployer.address})`);
    return;
  }

  // --- 1. Grant ADMIN_ROLE to the multisig -----------------------------------
  console.log("\n[1/2] grantRole(ORG_ADMIN, multisig, 0) ...");
  const r1 = await (await am.grantRole(ROLE_ORG_ADMIN, multisigAddr, 0)).wait();
  console.log(`      mined in block ${r1?.blockNumber} (${r1?.status === 1 ? "success" : "FAILED"})`);

  // Confirm the multisig actually holds ADMIN_ROLE before the deployer drops it.
  const [multisigIsAdmin] = await am.hasRole(ROLE_ORG_ADMIN, multisigAddr);
  if (!multisigIsAdmin) {
    throw new Error("Multisig does not hold ORG_ADMIN after grantRole; aborting before renounce to avoid bricking the manager.");
  }

  // --- 2. Transfer Ownable ownership -----------------------------------------
  console.log("[2/2] transferOwnership(multisig) ...");
  const r2 = await (await am.transferOwnership(multisigAddr)).wait();
  console.log(`      mined in block ${r2?.blockNumber} (${r2?.status === 1 ? "success" : "FAILED"})`);

  // --- Verify final state ----------------------------------------------------
  const finalOwner: string = await am.owner();
  const [deployerStillAdmin] = await am.hasRole(ROLE_ORG_ADMIN, deployer.address);
  console.log("\nHandoff complete.");
  console.log(`  owner            : ${finalOwner}`);
  console.log(`  deployer is admin: ${deployerStillAdmin}`);
  if (finalOwner.toLowerCase() !== multisigAddr.toLowerCase() || deployerStillAdmin) {
    throw new Error("Post-handoff state is not as expected. Inspect the AccessManager before relying on it.");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
