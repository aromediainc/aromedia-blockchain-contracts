/**
 * @file scripts/wire-confidential-rail.ts
 *
 * @deprecated Superseded by the Deployment Setup section on the admin
 * portal's /access-control page (aromedia-admin-portal). The portal
 * escalates the same 10-call rail wiring batch (5 setTargetFunctionRole
 * + 5 grantRole on AccessManager covering cAROUSD and
 * AroLiquidityCommitment) as one multisig transaction through the
 * standard UserOperation pipeline. Prefer the portal for new
 * deployments.
 *
 * This script remains runnable as a fallback for one release cycle.
 * Planned removal in the next contracts release once the portal feature
 * is in use.
 *
 * @description Post-deployment role wiring for the Aro Confidential Payment rail
 *              (briefs/04-CONFIDENTIAL-PAYROLL.md), executed THROUGH the
 *              multisig via the shared scripts/lib/multisig-userop helper.
 *
 * Run AFTER ignition/modules/AroLiquidityCommitment.ts has deployed both
 * cAROUSD and AroLiquidityCommitment.
 *
 * All ten inner calls are batched into a single ERC-7579 execute and submitted
 * as one ERC-4337 PackedUserOperation:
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
 * Required environment variables:
 *   AROUSD_ADDRESS                  Deployed cAROUSD address
 *   COMMITMENT_ADDRESS              Deployed AroLiquidityCommitment address
 *   ACCESS_MANAGER_ADDRESS          Deployed AroMediaAccessManager address
 *   MULTISIG_ADDRESS                Deployed AroMediaIncMultiSig (the
 *                                   AccessManager owner). Optional if the
 *                                   ignition deployment file is present.
 *   MULTISIG_SIGNER_KEYS            Comma-separated private keys; at least
 *                                   `threshold` of them. WALLET_KEY submits
 *                                   handleOps as the bundler.
 *   TREASURY_MULTISIG               Address that receives ROLE_TREASURY_CONTROLLER
 *                                   and ROLE_BURNER
 *   FINANCE_OPERATOR                Address that receives ROLE_OPERATOR
 *   PAUSER                          Address that receives ROLE_PAUSER
 *
 * Optional environment variables:
 *   DRY_RUN=1                       Build and sign but do not submit; print UserOp.
 *   AUTO_DEPOSIT_ETH                If set, top up multisig's EntryPoint deposit
 *                                   to this amount (e.g. "0.05") before handleOps,
 *                                   mitigating AA21 the same way the admin
 *                                   portal's useDepositToEntryPoint hook does.
 *   ENTRYPOINT_ADDRESS              Override EntryPoint (default v0.8 canonical).
 *   VERIFICATION_GAS_LIMIT, CALL_GAS_LIMIT, PRE_VERIFICATION_GAS  Gas overrides.
 *
 * Usage:
 *   AROUSD_ADDRESS=0x... COMMITMENT_ADDRESS=0x... ACCESS_MANAGER_ADDRESS=0x... \
 *   TREASURY_MULTISIG=0x... FINANCE_OPERATOR=0x... PAUSER=0x... \
 *   MULTISIG_SIGNER_KEYS=0xkey1,0xkey2 [AUTO_DEPOSIT_ETH=0.05] \
 *     npx hardhat run scripts/wire-confidential-rail.ts --network sepolia
 */

import * as fs from "fs";
import * as path from "path";

import { Interface, formatEther, parseEther } from "ethers";
import { ethers } from "hardhat";

import {
  ROLE_BURNER,
  ROLE_MINTER,
  ROLE_OPERATOR,
  ROLE_PAUSER,
  ROLE_TREASURY_CONTROLLER,
} from "../utils/constants";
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
  "function setTargetFunctionRole(address target, bytes4[] selectors, uint64 roleId)",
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
  // --- Inputs ----------------------------------------------------------------
  const arousdAddr = requireAddressEnv("AROUSD_ADDRESS");
  const commitmentAddr = requireAddressEnv("COMMITMENT_ADDRESS");
  const accessManagerAddr = requireAddressEnv("ACCESS_MANAGER_ADDRESS");
  const treasuryMultisig = requireAddressEnv("TREASURY_MULTISIG");
  const financeOperator = requireAddressEnv("FINANCE_OPERATOR");
  const pauser = requireAddressEnv("PAUSER");

  const signerKeysRaw = process.env.MULTISIG_SIGNER_KEYS;
  if (!signerKeysRaw) throw new Error("MULTISIG_SIGNER_KEYS environment variable is required.");
  const signerKeys = signerKeysRaw.split(",").map((k) => k.trim()).filter(Boolean);

  const entryPointAddress = process.env.ENTRYPOINT_ADDRESS || DEFAULT_ENTRYPOINT_V08;
  const autoDepositEth = process.env.AUTO_DEPOSIT_ETH;
  const depositAmount = autoDepositEth ? parseEther(autoDepositEth) : 0n;

  const provider = ethers.provider;
  const net = await provider.getNetwork();
  const chainId = net.chainId;

  // Resolve the multisig: env override, otherwise the Ignition deployment file.
  const deploymentsFile = path.resolve(
    __dirname, "..", "ignition", "deployments", `chain-${chainId}`, "deployed_addresses.json",
  );
  const deployed: Record<string, string> = fs.existsSync(deploymentsFile)
    ? JSON.parse(fs.readFileSync(deploymentsFile, "utf8"))
    : {};
  const multisigAddress = resolveAddress(
    "MULTISIG_ADDRESS", "AroMediaIncMultiSigModule#AroMediaIncMultiSig", deployed,
  );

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

  // --- Build the batch of AccessManager calls --------------------------------
  const am = new Interface(ACCESS_MANAGER_ABI);
  const call = (fn: string, args: unknown[]) => ({
    target: accessManagerAddr,
    value: 0n,
    data: am.encodeFunctionData(fn, args),
  });

  const calls = [
    // setTargetFunctionRole (5 calls)
    call("setTargetFunctionRole", [arousdAddr, [sMint, sMintTrivial], ROLE_MINTER]),
    call("setTargetFunctionRole", [arousdAddr, [sAdminBurn], ROLE_BURNER]),
    call("setTargetFunctionRole", [arousdAddr, [sPause, sUnpause], ROLE_PAUSER]),
    call("setTargetFunctionRole", [
      commitmentAddr,
      [sSetStableAllowed, sSetDepositFee, sSetRedeemFee, sSetFeeSink, sSweep],
      ROLE_TREASURY_CONTROLLER,
    ]),
    call("setTargetFunctionRole", [commitmentAddr, [sFinalizeRedeem], ROLE_OPERATOR]),
    // grantRole (5 calls)
    call("grantRole", [ROLE_MINTER, commitmentAddr, 0]),
    call("grantRole", [ROLE_BURNER, treasuryMultisig, 0]),
    call("grantRole", [ROLE_PAUSER, pauser, 0]),
    call("grantRole", [ROLE_TREASURY_CONTROLLER, treasuryMultisig, 0]),
    call("grantRole", [ROLE_OPERATOR, financeOperator, 0]),
  ];

  // --- Build, sign, and submit the UserOp ------------------------------------
  const callData = encodeBatchExecuteCallData(calls);
  const userOp = await buildPackedUserOp({
    provider,
    multisigAddress,
    entryPointAddress,
    callData,
    gas: {
      verificationGasLimit: process.env.VERIFICATION_GAS_LIMIT ? BigInt(process.env.VERIFICATION_GAS_LIMIT) : undefined,
      // Rail wiring is heavier than the core wiring (10 inner calls); bump default callGasLimit.
      callGasLimit: process.env.CALL_GAS_LIMIT ? BigInt(process.env.CALL_GAS_LIMIT) : 5_000_000n,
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
  console.log(`  cAROUSD            : ${arousdAddr}`);
  console.log(`  Commitment         : ${commitmentAddr}`);
  console.log(`  Treasury multisig  : ${treasuryMultisig}`);
  console.log(`  Finance operator   : ${financeOperator}`);
  console.log(`  Pauser             : ${pauser}`);
  console.log(`Threshold / supplied : ${threshold} / ${signerKeys.length}`);
  console.log(`Bundler              : ${bundler.address}`);
  console.log(`Nonce                : ${userOp.nonce}`);
  console.log(`Inner calls          : ${calls.length} (5 setTargetFunctionRole + 5 grantRole)`);

  // --- Mitigate AA21 (admin-portal-style) ------------------------------------
  const prefund = await ensureMultisigPrefund({
    bundler,
    multisigAddress,
    entryPointAddress,
    options: { minBalance: depositAmount, depositAmount },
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

  console.log("\nDone. Next steps:");
  console.log("  1. Call commitment.setStableAllowed(USDC, true) and (USDT, true) from Treasury (also via multisig).");
  console.log("  2. Confirm fees with commitment.setDepositFeeBps / setRedeemFeeBps (default 0).");
  console.log("  3. Top up cAROUSD operational float (Treasury mints via the commitment deposit path).");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
