/**
 * @file scripts/wire-confidential-rail.ts
 * @description Post-deployment role wiring for the Aro Confidential Payment rail
 *              (briefs/04-CONFIDENTIAL-PAYROLL.md).
 *
 * Run AFTER `ignition/modules/AroLiquidityCommitment.ts` has deployed both cAROUSD and
 * AroLiquidityCommitment. This script binds each restricted function selector to its
 * intended AccessManager role, then grants the roles to the addresses configured below.
 *
 * Must be run by the AccessManager admin (the multisig owner set at AccessManager
 * construction). Other signers will revert at setTargetFunctionRole / grantRole.
 *
 * Required environment variables:
 *   AROUSD_ADDRESS                  Deployed cAROUSD address
 *   COMMITMENT_ADDRESS              Deployed AroLiquidityCommitment address
 *   ACCESS_MANAGER_ADDRESS          Deployed AroMediaAccessManager address
 *   TREASURY_MULTISIG               Address that receives ROLE_TREASURY_CONTROLLER and ROLE_BURNER
 *   FINANCE_OPERATOR                Address that receives ROLE_OPERATOR (settles finalizeRedeem)
 *   PAUSER                          Address that receives ROLE_PAUSER
 *
 * Usage:
 *   npx hardhat run scripts/wire-confidential-rail.ts --network <network>
 */

import { ethers } from "hardhat";

import {
  ROLE_BURNER,
  ROLE_MINTER,
  ROLE_OPERATOR,
  ROLE_PAUSER,
  ROLE_TREASURY_CONTROLLER,
} from "../utils/constants";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`${name} environment variable is required.`);
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(v)) {
    throw new Error(`${name}="${v}" is not a valid Ethereum address.`);
  }
  return v;
}

async function main() {
  const arousdAddr = requireEnv("AROUSD_ADDRESS");
  const commitmentAddr = requireEnv("COMMITMENT_ADDRESS");
  const accessManagerAddr = requireEnv("ACCESS_MANAGER_ADDRESS");
  const treasuryMultisig = requireEnv("TREASURY_MULTISIG");
  const financeOperator = requireEnv("FINANCE_OPERATOR");
  const pauser = requireEnv("PAUSER");

  const [signer] = await ethers.getSigners();
  console.log(`Wiring confidential rail from signer: ${signer.address}`);
  console.log(`  cAROUSD             : ${arousdAddr}`);
  console.log(`  Commitment          : ${commitmentAddr}`);
  console.log(`  AccessManager       : ${accessManagerAddr}`);
  console.log(`  Treasury multisig   : ${treasuryMultisig}`);
  console.log(`  Finance operator    : ${financeOperator}`);
  console.log(`  Pauser              : ${pauser}`);

  const accessManager = await ethers.getContractAt("AroMediaAccessManager", accessManagerAddr);
  const cAROUSD = await ethers.getContractAt("cAROUSD", arousdAddr);
  const commitment = await ethers.getContractAt("AroLiquidityCommitment", commitmentAddr);

  // cAROUSD selectors
  const sMint = cAROUSD.interface.getFunction("confidentialMint")!.selector;
  const sMintTrivial = cAROUSD.interface.getFunction("confidentialMintTrivial")!.selector;
  const sAdminBurn = cAROUSD.interface.getFunction("confidentialAdminBurn")!.selector;
  const sPause = cAROUSD.interface.getFunction("pause")!.selector;
  const sUnpause = cAROUSD.interface.getFunction("unpause")!.selector;

  // Commitment selectors
  const sSetStableAllowed = commitment.interface.getFunction("setStableAllowed")!.selector;
  const sSetDepositFee = commitment.interface.getFunction("setDepositFeeBps")!.selector;
  const sSetRedeemFee = commitment.interface.getFunction("setRedeemFeeBps")!.selector;
  const sSetFeeSink = commitment.interface.getFunction("setFeeSink")!.selector;
  const sSweep = commitment.interface.getFunction("sweep")!.selector;
  const sFinalizeRedeem = commitment.interface.getFunction("finalizeRedeem")!.selector;

  console.log("\nBinding selectors to roles...");

  // cAROUSD: mint and trivial-mint -> ROLE_MINTER
  await (await accessManager.connect(signer).setTargetFunctionRole(arousdAddr, [sMint, sMintTrivial], ROLE_MINTER)).wait();
  console.log("  cAROUSD.confidentialMint/Trivial      -> ROLE_MINTER (4)");

  // cAROUSD: admin burn -> ROLE_BURNER
  await (await accessManager.connect(signer).setTargetFunctionRole(arousdAddr, [sAdminBurn], ROLE_BURNER)).wait();
  console.log("  cAROUSD.confidentialAdminBurn         -> ROLE_BURNER (5)");

  // cAROUSD: pause / unpause -> ROLE_PAUSER
  await (await accessManager.connect(signer).setTargetFunctionRole(arousdAddr, [sPause, sUnpause], ROLE_PAUSER)).wait();
  console.log("  cAROUSD.pause/unpause                 -> ROLE_PAUSER (6)");

  // Commitment: fee / allowlist / sweep -> ROLE_TREASURY_CONTROLLER
  await (await accessManager.connect(signer).setTargetFunctionRole(
    commitmentAddr,
    [sSetStableAllowed, sSetDepositFee, sSetRedeemFee, sSetFeeSink, sSweep],
    ROLE_TREASURY_CONTROLLER
  )).wait();
  console.log("  Commitment.{config,sweep}             -> ROLE_TREASURY_CONTROLLER (2)");

  // Commitment: finalize -> ROLE_OPERATOR
  await (await accessManager.connect(signer).setTargetFunctionRole(commitmentAddr, [sFinalizeRedeem], ROLE_OPERATOR)).wait();
  console.log("  Commitment.finalizeRedeem             -> ROLE_OPERATOR (7)");

  console.log("\nGranting roles to addresses...");

  // Commitment needs ROLE_MINTER so commitDeposit can call cAROUSD.confidentialMintTrivial.
  await (await accessManager.connect(signer).grantRole(ROLE_MINTER, commitmentAddr, 0)).wait();
  console.log(`  ROLE_MINTER (4)              -> Commitment (${commitmentAddr})`);

  await (await accessManager.connect(signer).grantRole(ROLE_BURNER, treasuryMultisig, 0)).wait();
  console.log(`  ROLE_BURNER (5)              -> Treasury (${treasuryMultisig})`);

  await (await accessManager.connect(signer).grantRole(ROLE_PAUSER, pauser, 0)).wait();
  console.log(`  ROLE_PAUSER (6)              -> Pauser (${pauser})`);

  await (await accessManager.connect(signer).grantRole(ROLE_TREASURY_CONTROLLER, treasuryMultisig, 0)).wait();
  console.log(`  ROLE_TREASURY_CONTROLLER (2) -> Treasury (${treasuryMultisig})`);

  await (await accessManager.connect(signer).grantRole(ROLE_OPERATOR, financeOperator, 0)).wait();
  console.log(`  ROLE_OPERATOR (7)            -> Finance Operator (${financeOperator})`);

  console.log("\nDone. Next steps:");
  console.log("  1. Call commitment.setStableAllowed(USDC, true) and (USDT, true) from Treasury.");
  console.log("  2. Confirm fees with commitment.setDepositFeeBps / setRedeemFeeBps (default 0).");
  console.log("  3. Top up cAROUSD operational float (Treasury mints via the commitment deposit path).");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
