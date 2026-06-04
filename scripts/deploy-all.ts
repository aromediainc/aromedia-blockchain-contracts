/**
 * @file deploy-all.ts
 * @description Deploys all AroMedia contracts in the correct order using Hardhat Ignition.
 *
 * Deployment Order:
 * 1. AroMediaIncMultiSig - Smart Contract Wallet (requires MULTISIG_SIGNERS and MULTISIG_THRESHOLD env vars).
 *                          Used as the RWA treasury and as the eventual authority handoff target.
 * 2. AroMediaAccessManager - Access control. Deployed with the DEPLOYER as initial authority
 *                            (ADMIN_ROLE + Ownable owner) so setup runs as plain EOA txns;
 *                            authority is handed to the MultiSig afterwards (handoff-authority.ts).
 * 3. AroMediaRWA - Security Token (uses AccessManager)
 * 4. AroMediaAssetsRegistry - Asset Registry (uses AccessManager)
 *
 * Usage:
 *   npx hardhat run scripts/deploy-all.ts --network <network>
 *
 * Required Environment Variables:
 *   - WALLET_KEY: Deployer private key
 *   - MULTISIG_SIGNERS: Comma-separated list of signer addresses
 *   - MULTISIG_THRESHOLD: Number of required signatures
 */

import * as path from "path";

import { execSync } from "child_process";

interface DeploymentModule {
  name: string;
  modulePath: string;
  description: string;
  envCheck?: () => void;
}

// Deployment order - dependencies must be deployed first
const DEPLOYMENT_ORDER: DeploymentModule[] = [
  {
    name: "AroMediaIncMultiSig",
    modulePath: "ignition/modules/AroMediaIncMultiSig.ts",
    description: "Multi-Signature Smart Contract Wallet",
    envCheck: () => {
      if (!process.env.MULTISIG_SIGNERS) {
        throw new Error(
          "MULTISIG_SIGNERS environment variable is required.\n" +
          "Example: export MULTISIG_SIGNERS=0x1234...,0x5678...,0x9abc..."
        );
      }
      if (!process.env.MULTISIG_THRESHOLD) {
        throw new Error(
          "MULTISIG_THRESHOLD environment variable is required.\n" +
          "Example: export MULTISIG_THRESHOLD=2"
        );
      }
    },
  },
  {
    name: "AroMediaAccessManager",
    modulePath: "ignition/modules/AroMediaAccessManager.ts",
    description: "Access Control Manager",
  },
  {
    name: "AroSBT",
    modulePath: "ignition/modules/AroSBT.ts",
    description: "Soulbound Identity Token (ERC-5192)",
  },
  {
    name: "AroMediaRWA",
    modulePath: "ignition/modules/AroMediaRWA.ts",
    description: "RWA Security Token",
  },
  {
    name: "AroMediaAssetsRegistry",
    modulePath: "ignition/modules/AroMediaAssetsRegistry.ts",
    description: "Assets Registry",
  },
  {
    name: "ForcedTransferManager",
    modulePath: "ignition/modules/ForcedTransferManager.ts",
    description: "Forced Transfer Manager for Regulatory Compliance",
  },
  {
    name: "cAROUSD",
    modulePath: "ignition/modules/cAROUSD.ts",
    description: "Confidential USD (ERC-7984) for Aro Confidential Payment rail",
  },
  {
    name: "AroLiquidityCommitment",
    modulePath: "ignition/modules/AroLiquidityCommitment.ts",
    description: "Mint and redeem venue for cAROUSD against USDC and USDT",
    envCheck: () => {
      if (!process.env.FEE_SINK) {
        throw new Error(
          "FEE_SINK environment variable is required for AroLiquidityCommitment.\n" +
          "Example: export FEE_SINK=0x1234567890abcdef1234567890abcdef12345678\n" +
          "Or pass via ignition parameters file (see ignition/parameters.example.json)."
        );
      }
    },
  },
];

async function main() {
  const network = process.env.HARDHAT_NETWORK || "hardhat";

  console.log("\n" + "=".repeat(60));
  console.log("AroMedia Blockchain Contracts - Full Deployment");
  console.log("=".repeat(60));
  console.log(`Network: ${network}`);
  console.log(`Timestamp: ${new Date().toISOString()}`);
  console.log("=".repeat(60) + "\n");

  // Pre-deployment environment checks
  console.log("🔍 Running pre-deployment checks...\n");
  for (const module of DEPLOYMENT_ORDER) {
    if (module.envCheck) {
      try {
        module.envCheck();
        console.log(`  ✓ ${module.name}: Environment variables OK`);
      } catch (error: any) {
        console.error(`  ✗ ${module.name}: ${error.message}`);
        process.exit(1);
      }
    }
  }
  console.log("\n");

  // Deploy each module in order
  const deployedContracts: Record<string, string> = {};

  for (let i = 0; i < DEPLOYMENT_ORDER.length; i++) {
    const module = DEPLOYMENT_ORDER[i];
    const step = i + 1;
    const total = DEPLOYMENT_ORDER.length;

    console.log("-".repeat(60));
    console.log(`[${step}/${total}] Deploying ${module.name}`);
    console.log(`Description: ${module.description}`);
    console.log("-".repeat(60) + "\n");

    try {
      const command = `npx hardhat ignition deploy ${module.modulePath} --network ${network}`;
      console.log(`$ ${command}\n`);

      execSync(command, {
        stdio: "inherit",
        cwd: path.resolve(__dirname, ".."),
      });

      console.log(`\n✅ ${module.name} deployed successfully!\n`);
    } catch (error: any) {
      console.error(`\n❌ Failed to deploy ${module.name}`);
      console.error(error.message);
      process.exit(1);
    }
  }

  // Summary
  console.log("\n" + "=".repeat(60));
  console.log("Deployment Complete!");
  console.log("=".repeat(60));
  console.log("\nNext Steps (authority rests with the DEPLOYER until step 4):");
  console.log("  1. Verify: npx hardhat run scripts/verify-all.ts --network " + network);
  console.log("  2. Wire access control (deployer EOA): APPROVER_ADDRESS=0x... npx hardhat run scripts/wire-access-control.ts --network " + network);
  console.log("  3. Wire the confidential rail as the deployer (if cAROUSD deployed).");
  console.log("  4. Hand off to the multisig: npx hardhat run scripts/handoff-authority.ts --network " + network);
  console.log("");
  console.log("  Note: post-deploy-wiring.ts / wire-confidential-rail.ts and the admin portal");
  console.log("  Deployment Setup run THROUGH the multisig, so they apply only AFTER handoff (step 4),");
  console.log("  i.e. as ongoing governance -- not for the initial bootstrap above.");
  console.log("=".repeat(60) + "\n");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
