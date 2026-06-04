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
 * Before the handoff, while the deployer still holds authority, the multisig
 * signer EOAs are added to the AroMediaRWA allowlist so they can hold/receive
 * RWA shares directly. allowUser(address) is gated by ROLE_OPERATOR, so the
 * deployer (ORG_ADMIN, i.e. admin of every role) temporarily self-grants
 * ROLE_OPERATOR, allowlists the signers, then renounces ROLE_OPERATOR -- all
 * before authority leaves the deployer. Already-allowlisted signers are skipped.
 *
 * Order matters. We grant before we renounce so the manager is never left
 * without an admin:
 *   0. allowlist multisig signers on the RWA (see above)
 *   1. grantRole(ROLE_ORG_ADMIN, multisig, 0)   -- multisig becomes admin
 *   2. transferOwnership(multisig)              -- multisig becomes owner
 *
 * Run AFTER scripts/wire-access-control.ts (and the confidential-rail wiring).
 * Once this completes, all further governance goes through the multisig
 * (admin portal Deployment Setup / UserOp scripts).
 *
 * Required environment variables:
 *   MULTISIG_SIGNERS   Comma-separated signer EOA addresses (same value used at
 *                      deploy time) to add to the RWA allowlist.
 *
 * Optional environment variables:
 *   DRY_RUN=1          Print the planned calls and exit without sending.
 *   MULTISIG_ADDRESS, ACCESS_MANAGER_ADDRESS, RWA_ADDRESS   Address overrides
 *                      (otherwise read from the Ignition deployment for the
 *                      connected chain).
 *   ALLOW_EOA_TARGET=1 Bypass the "multisig has no code" safety check. Only set
 *                      this if you intentionally hand off to an EOA/Safe that is
 *                      not yet deployed at this address (NOT recommended).
 *
 * Usage:
 *   MULTISIG_SIGNERS=0x...,0x... \
 *     npx hardhat run scripts/handoff-authority.ts --network sepolia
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

const RWA_ABI = [
  "function isUserAllowed(address user) view returns (bool)",
  "function allowUser(address user)",
];

const ROLE_ORG_ADMIN = 0n; // AccessManager ADMIN_ROLE
const ROLE_OPERATOR = 7n; // AroMediaAccessManager.ROLE_OPERATOR (gates allowUser)

/**
 * Parse the comma-separated MULTISIG_SIGNERS env var into checksummed addresses.
 * Mirrors the parsing in ignition/modules/AroMediaIncMultiSig.ts so the same
 * value used at deploy time can be reused here.
 */
function parseSigners(): string[] {
  const raw = process.env.MULTISIG_SIGNERS;
  if (!raw) {
    throw new Error(
      "MULTISIG_SIGNERS environment variable is required to allowlist the multisig " +
        "signers on the RWA. Provide the same comma-separated address list used at deploy time.",
    );
  }
  const signers = raw
    .split(",")
    .map((addr) => addr.trim())
    .filter((addr) => addr.length > 0);
  if (signers.length === 0) {
    throw new Error("MULTISIG_SIGNERS must contain at least one address.");
  }
  signers.forEach((addr, index) => {
    if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
      throw new Error(`MULTISIG_SIGNERS[${index}] "${addr}" is not a valid Ethereum address.`);
    }
  });
  return signers;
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
  const rwaAddr = resolveAddress("RWA_ADDRESS", "AroMediaRWAModule#AroMediaRWA", deployed);
  const signers = parseSigners();

  const [deployer] = await ethers.getSigners();
  const am = new ethers.Contract(accessManagerAddr, ACCESS_MANAGER_ABI, deployer);
  const rwa = new ethers.Contract(rwaAddr, RWA_ABI, deployer);

  console.log(`Chain             : ${chainId}`);
  console.log(`Deployer (caller) : ${deployer.address}`);
  console.log(`AccessManager     : ${accessManagerAddr}`);
  console.log(`RWA               : ${rwaAddr}`);
  console.log(`MultiSig (target) : ${multisigAddr}`);
  console.log(`Signers           : ${signers.length} (${signers.join(", ")})`);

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

  // --- Determine which signers still need allowlisting -----------------------
  const signersToAllow: string[] = [];
  for (const signer of signers) {
    const allowed: boolean = await rwa.isUserAllowed(signer);
    if (!allowed) signersToAllow.push(signer);
  }
  const [deployerIsOperator] = await am.hasRole(ROLE_OPERATOR, deployer.address);
  const needsOperatorGrant = signersToAllow.length > 0 && !deployerIsOperator;

  if (dryRun) {
    console.log("\nDRY_RUN=1 -- planned calls (not sent):");
    if (signersToAllow.length > 0) {
      if (needsOperatorGrant) console.log(`  A. grantRole(${ROLE_OPERATOR} /* ROLE_OPERATOR */, ${deployer.address}, 0)`);
      signersToAllow.forEach((s) => console.log(`  A. rwa.allowUser(${s})`));
      if (needsOperatorGrant) console.log(`  A. renounceRole(${ROLE_OPERATOR} /* ROLE_OPERATOR */, ${deployer.address})`);
    } else {
      console.log("  A. (all signers already allowlisted -- nothing to do)");
    }
    console.log(`  1. grantRole(0 /* ORG_ADMIN */, ${multisigAddr}, 0)`);
    console.log(`  2. transferOwnership(${multisigAddr})`);
    console.log(`  3. renounceRole(0 /* ORG_ADMIN */, ${deployer.address})`);
    return;
  }

  // --- 0. Allowlist multisig signers on the RWA (deployer still has authority) -
  if (signersToAllow.length > 0) {
    if (needsOperatorGrant) {
      console.log(`\n[0/3] grantRole(ROLE_OPERATOR, deployer, 0) ...`);
      const rg = await (await am.grantRole(ROLE_OPERATOR, deployer.address, 0)).wait();
      console.log(`      mined in block ${rg?.blockNumber} (${rg?.status === 1 ? "success" : "FAILED"})`);
    }
    for (const signer of signersToAllow) {
      console.log(`[0/3] rwa.allowUser(${signer}) ...`);
      const ra = await (await rwa.allowUser(signer)).wait();
      console.log(`      mined in block ${ra?.blockNumber} (${ra?.status === 1 ? "success" : "FAILED"})`);
    }
    if (needsOperatorGrant) {
      console.log(`[0/3] renounceRole(ROLE_OPERATOR, deployer) ...`);
      const rr = await (await am.renounceRole(ROLE_OPERATOR, deployer.address)).wait();
      console.log(`      mined in block ${rr?.blockNumber} (${rr?.status === 1 ? "success" : "FAILED"})`);
    }
  } else {
    console.log("\n[0/3] All multisig signers already allowlisted on the RWA -- skipping.");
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
  const [deployerStillOperator] = await am.hasRole(ROLE_OPERATOR, deployer.address);
  console.log("\nHandoff complete.");
  console.log(`  owner            : ${finalOwner}`);
  console.log(`  deployer is operator: ${deployerStillOperator}`);
  if (finalOwner.toLowerCase() !== multisigAddr.toLowerCase() || deployerStillOperator) {
    throw new Error("Post-handoff state is not as expected. Inspect the AccessManager before relying on it.");
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
