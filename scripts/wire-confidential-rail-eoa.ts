/**
 * @file scripts/wire-confidential-rail-eoa.ts
 *
 * @description Deploy-time role wiring for the Aro Confidential Payment rail
 *              (briefs/04-CONFIDENTIAL-PAYROLL.md), executed as plain
 *              transactions by the DEPLOYER EOA.
 *
 * This is the bootstrap counterpart to scripts/wire-confidential-rail.ts (which
 * routes the same batch through the multisig via the ERC-4337 + ERC-7913 UserOp
 * pipeline). Because the AccessManager is deployed with the deployer as its
 * initial authority (ADMIN_ROLE + Ownable owner), the one-time wiring is just a
 * sequence of direct setTargetFunctionRole / grantRole calls.
 *
 * Run AFTER ignition/modules/AroLiquidityCommitment.ts has deployed both
 * cAROUSD and AroLiquidityCommitment, alongside scripts/wire-access-control.ts,
 * and BEFORE scripts/handoff-authority.ts.
 *
 * Ten calls are submitted (one transaction each):
 *
 *   setTargetFunctionRole
 *     - cAROUSD: confidentialMint, confidentialMintTrivial   -> ROLE_MINTER
 *     - cAROUSD: confidentialAdminBurn                       -> ROLE_BURNER
 *     - cAROUSD: pause, unpause                              -> ROLE_PAUSER
 *     - Commitment: setStableAllowed, setDepositFeeBps,
 *                   setRedeemFeeBps, setFeeSink, sweep       -> ROLE_TREASURY_CONTROLLER
 *     - Commitment: finalizeRedeem                           -> ROLE_OPERATOR
 *
 *   grantRole
 *     - ROLE_MINTER              -> Commitment
 *     - ROLE_BURNER              -> Treasury multisig
 *     - ROLE_PAUSER              -> Pauser
 *     - ROLE_TREASURY_CONTROLLER -> Treasury multisig
 *     - ROLE_OPERATOR            -> Finance operator
 *
 * The Treasury multisig (ROLE_TREASURY_CONTROLLER + ROLE_BURNER) is resolved
 * from the deployed AroMediaIncMultiSig. The Finance operator and Pauser default
 * to AUTHORITY (the multisig) unless explicitly overridden.
 *
 * Optional environment variables:
 *   FINANCE_OPERATOR    Address that receives ROLE_OPERATOR (default: AUTHORITY).
 *   PAUSER              Address that receives ROLE_PAUSER (default: AUTHORITY).
 *   AUTHORITY           Fallback for FINANCE_OPERATOR / PAUSER when unset.
 *   DRY_RUN=1           Print the planned calls and exit without sending.
 *   MULTISIG_ADDRESS, AROUSD_ADDRESS, COMMITMENT_ADDRESS,
 *   ACCESS_MANAGER_ADDRESS   Address overrides (otherwise read from the Ignition
 *                       deployment for the connected chain).
 *
 * Usage:
 *   [FINANCE_OPERATOR=0x...] \
 *     npx hardhat run scripts/wire-confidential-rail-eoa.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import {
  ROLE_BURNER,
  ROLE_MINTER,
  ROLE_OPERATOR,
  ROLE_ORG_ADMIN,
  ROLE_PAUSER,
  ROLE_TREASURY_CONTROLLER,
} from "../utils/constants";

import { ethers } from "hardhat";

const ACCESS_MANAGER_ABI = [
  "function owner() view returns (address)",
  "function hasRole(uint64 roleId, address account) view returns (bool isMember, uint32 executionDelay)",
  "function setTargetFunctionRole(address target, bytes4[] selectors, uint64 roleId)",
  "function grantRole(uint64 roleId, address account, uint32 executionDelay)",
];

/**
 * Resolve an address from `envName`, falling back to AUTHORITY when unset.
 * Used for roles whose default holder is the org authority (the multisig).
 */
function resolveAddressOrAuthority(envName: string): string {
  const fromEnv = process.env[envName];
  if (fromEnv) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(fromEnv)) {
      throw new Error(`${envName}="${fromEnv}" is not a valid Ethereum address.`);
    }
    return fromEnv;
  }
  const authority = process.env.AUTHORITY;
  if (!authority) {
    throw new Error(`${envName} is unset and AUTHORITY fallback is not set; provide one of them.`);
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(authority)) {
    throw new Error(`AUTHORITY="${authority}" is not a valid Ethereum address.`);
  }
  return authority;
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
  // --- Inputs ----------------------------------------------------------------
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

  const accessManagerAddr = resolveAddress(
    "ACCESS_MANAGER_ADDRESS", "AroMediaAccessManagerModule#AroMediaAccessManager", deployed,
  );
  const arousdAddr = resolveAddress("AROUSD_ADDRESS", "cAROUSDModule#cAROUSD", deployed);
  const commitmentAddr = resolveAddress(
    "COMMITMENT_ADDRESS", "AroLiquidityCommitmentModule#AroLiquidityCommitment", deployed,
  );

  // Treasury multisig is the deployed AroMediaIncMultiSig (override via MULTISIG_ADDRESS).
  const treasuryMultisig = resolveAddress(
    "MULTISIG_ADDRESS", "AroMediaIncMultiSigModule#AroMediaIncMultiSig", deployed,
  );
  // Finance operator and pauser default to AUTHORITY (the multisig) unless overridden.
  const financeOperator = resolveAddressOrAuthority("FINANCE_OPERATOR");
  const pauser = resolveAddressOrAuthority("PAUSER");

  const [deployer] = await ethers.getSigners();
  const am = new ethers.Contract(accessManagerAddr, ACCESS_MANAGER_ABI, deployer);

  // --- Compute selectors via the compiled artifacts (no on-chain calls) ------
  const cAROUSD = await ethers.getContractAt("cAROUSD", arousdAddr);
  const commitment = await ethers.getContractAt("AroLiquidityCommitment", commitmentAddr);

  const sMint = cAROUSD.interface.getFunction("confidentialMint")!.selector;
  const sMintTrivial = cAROUSD.interface.getFunction("confidentialMintTrivial")!.selector;
  const sAdminBurn = cAROUSD.interface.getFunction("confidentialAdminBurn")!.selector;
  const sPause = cAROUSD.interface.getFunction("pause")!.selector;
  const sUnpause = cAROUSD.interface.getFunction("unpause")!.selector;
  const sSetStableAllowed = commitment.interface.getFunction("setStableAllowed")!.selector;
  const sSetDepositFee = commitment.interface.getFunction("setDepositFeeBps")!.selector;
  const sSetRedeemFee = commitment.interface.getFunction("setRedeemFeeBps")!.selector;
  const sSetFeeSink = commitment.interface.getFunction("setFeeSink")!.selector;
  const sSweep = commitment.interface.getFunction("sweep")!.selector;
  const sFinalizeRedeem = commitment.interface.getFunction("finalizeRedeem")!.selector;

  console.log(`Chain                : ${chainId}`);
  console.log(`Deployer (caller)    : ${deployer.address}`);
  console.log(`AccessManager        : ${accessManagerAddr}`);
  console.log(`  cAROUSD            : ${arousdAddr}`);
  console.log(`  Commitment         : ${commitmentAddr}`);
  console.log(`  Treasury multisig  : ${treasuryMultisig}`);
  console.log(`  Finance operator   : ${financeOperator}`);
  console.log(`  Pauser             : ${pauser}`);

  // --- Preconditions: deployer must still hold authority ---------------------
  const currentOwner: string = await am.owner();
  const [deployerIsAdmin] = await am.hasRole(ROLE_ORG_ADMIN, deployer.address);
  if (currentOwner.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(
      `Owner is ${currentOwner}, not the deployer ${deployer.address}. ` +
        `Has authority already been handed off to the multisig? Use ` +
        `scripts/wire-confidential-rail.ts instead.`,
    );
  }
  if (!deployerIsAdmin) {
    throw new Error(`Deployer ${deployer.address} does not hold ORG_ADMIN (role 0); cannot wire roles.`);
  }

  // --- Define the planned calls ----------------------------------------------
  const steps: Array<{ label: string; send: () => Promise<unknown> }> = [
    // setTargetFunctionRole (5 calls)
    {
      label: `setTargetFunctionRole(cAROUSD, [confidentialMint, confidentialMintTrivial], ROLE_MINTER)`,
      send: () => am.setTargetFunctionRole(arousdAddr, [sMint, sMintTrivial], ROLE_MINTER),
    },
    {
      label: `setTargetFunctionRole(cAROUSD, [confidentialAdminBurn], ROLE_BURNER)`,
      send: () => am.setTargetFunctionRole(arousdAddr, [sAdminBurn], ROLE_BURNER),
    },
    {
      label: `setTargetFunctionRole(cAROUSD, [pause, unpause], ROLE_PAUSER)`,
      send: () => am.setTargetFunctionRole(arousdAddr, [sPause, sUnpause], ROLE_PAUSER),
    },
    {
      label: `setTargetFunctionRole(Commitment, [setStableAllowed, setDepositFeeBps, setRedeemFeeBps, setFeeSink, sweep], ROLE_TREASURY_CONTROLLER)`,
      send: () =>
        am.setTargetFunctionRole(
          commitmentAddr,
          [sSetStableAllowed, sSetDepositFee, sSetRedeemFee, sSetFeeSink, sSweep],
          ROLE_TREASURY_CONTROLLER,
        ),
    },
    {
      label: `setTargetFunctionRole(Commitment, [finalizeRedeem], ROLE_OPERATOR)`,
      send: () => am.setTargetFunctionRole(commitmentAddr, [sFinalizeRedeem], ROLE_OPERATOR),
    },
    // grantRole (5 calls)
    {
      label: `grantRole(ROLE_MINTER, Commitment, 0)`,
      send: () => am.grantRole(ROLE_MINTER, commitmentAddr, 0),
    },
    {
      label: `grantRole(ROLE_BURNER, TreasuryMultisig, 0)`,
      send: () => am.grantRole(ROLE_BURNER, treasuryMultisig, 0),
    },
    {
      label: `grantRole(ROLE_PAUSER, Pauser, 0)`,
      send: () => am.grantRole(ROLE_PAUSER, pauser, 0),
    },
    {
      label: `grantRole(ROLE_TREASURY_CONTROLLER, TreasuryMultisig, 0)`,
      send: () => am.grantRole(ROLE_TREASURY_CONTROLLER, treasuryMultisig, 0),
    },
    {
      label: `grantRole(ROLE_OPERATOR, FinanceOperator, 0)`,
      send: () => am.grantRole(ROLE_OPERATOR, financeOperator, 0),
    },
  ];

  if (dryRun) {
    console.log(`\nDRY_RUN=1 -- planned calls (not sent): ${steps.length} (5 setTargetFunctionRole + 5 grantRole)`);
    steps.forEach((s, i) => console.log(`  ${String(i + 1).padStart(2, " ")}. ${s.label}`));
    return;
  }

  // --- Execute the calls in order --------------------------------------------
  console.log(`\nSubmitting ${steps.length} transactions as ${deployer.address} ...`);
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    process.stdout.write(`[${String(i + 1).padStart(2, " ")}/${steps.length}] ${step.label} ... `);
    const tx = (await step.send()) as { wait: () => Promise<{ blockNumber?: number; status?: number } | null> };
    const receipt = await tx.wait();
    console.log(`mined in block ${receipt?.blockNumber} (${receipt?.status === 1 ? "success" : "FAILED"})`);
  }

  console.log("\nDone. Next steps:");
  console.log("  1. Call commitment.setStableAllowed(USDC, true) and (USDT, true) from Treasury.");
  console.log("  2. Confirm fees with commitment.setDepositFeeBps / setRedeemFeeBps (default 0).");
  console.log("  3. Top up cAROUSD operational float (Treasury mints via the commitment deposit path).");
  console.log("  4. Run scripts/handoff-authority.ts to transfer authority to the multisig.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
