/**
 * @file scripts/lib/multisig-userop.ts
 *
 * @deprecated Supporting library for the deprecated post-deploy-wiring.ts
 * and wire-confidential-rail.ts scripts. Both scripts (and this helper)
 * are superseded by the Deployment Setup section on the admin portal's
 * /access-control page. Kept runnable for one release cycle; planned
 * removal alongside the deprecated scripts in the next contracts
 * release.
 *
 * @description Shared helpers for executing transactions through
 *              AroMediaIncMultiSig using the same ERC-4337 v0.8 +
 *              ERC-7913 method the admin portal uses
 *              (src/hooks/useEntryPoint.ts, useMultisig.ts).
 *
 *  inner calls -> ERC-7579 execute(mode, executionData)
 *              -> PackedUserOperation.callData
 *              -> sign as ERC4337 EIP-712 typed data with multisig keys
 *              -> abi.encode(signers, signatures) as the ERC-7913 envelope
 *              -> EntryPoint.handleOps from the bundler EOA
 *
 *  AA21 (didn't pay prefund) is mitigated the same way the admin portal's
 *  useDepositToEntryPoint hook does it: the bundler calls
 *  EntryPoint.depositTo(multisig) with value when the multisig's deposit is
 *  below the configured minimum.
 */

import {
  AbiCoder,
  concat,
  Contract,
  Interface,
  Wallet,
  getAddress,
  keccak256,
  parseUnits,
  toBeHex,
  zeroPadValue,
  type Provider,
  type Signer,
  type TransactionReceipt,
} from "ethers";

// ERC-4337 EntryPoint v0.8 canonical address. Matches CONTRACT_ADDRESSES.entryPoint
// in aromedia-admin-portal/src/constants/contracts.ts.
export const DEFAULT_ENTRYPOINT_V08 = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108";

export const ENTRYPOINT_ABI = [
  "function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops, address beneficiary)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function depositTo(address account) payable",
];

export const MULTISIG_VIEW_ABI = [
  "function threshold() view returns (uint64)",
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
} as const;

export interface InnerCall {
  target: string;
  value: bigint;
  data: string;
}

export interface PackedUserOperation {
  sender: string;
  nonce: bigint;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: bigint;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

export interface GasOptions {
  verificationGasLimit?: bigint;
  callGasLimit?: bigint;
  preVerificationGas?: bigint;
}

// ---------------------------------------------------------------------------
// Encoding helpers (pure)
// ---------------------------------------------------------------------------

// ERC-7579 execution mode: [callType (1 byte)][execType (1 byte)][30 zero bytes].
// Mirrors useMultisig.buildExecutionMode.
export function buildExecutionMode(
  callType: "single" | "batch",
  execType: "default" | "try" = "default",
): string {
  const callByte = callType === "single" ? "00" : "01";
  const execByte = execType === "default" ? "00" : "01";
  return "0x" + callByte + execByte + "0".repeat(60);
}

// Pack two uint128 into one bytes32 (high || low). Used for accountGasLimits
// and gasFees per ERC-4337 v0.8.
export function packUint128(high: bigint, low: bigint): string {
  return concat([
    zeroPadValue(toBeHex(high), 16),
    zeroPadValue(toBeHex(low), 16),
  ]);
}

// Encode a batch of inner calls into multisig.execute(mode, executionData) callData.
// Mirrors useEntryPoint.encodeBatchExecuteCallData.
export function encodeBatchExecuteCallData(calls: InnerCall[]): string {
  if (calls.length === 0) {
    throw new Error("encodeBatchExecuteCallData: calls must be non-empty.");
  }
  const coder = AbiCoder.defaultAbiCoder();
  const executionData = coder.encode(
    ["(address,uint256,bytes)[]"],
    [calls.map((c) => [c.target, c.value, c.data])],
  );
  const ms = new Interface([
    "function execute(bytes32 mode, bytes executionCalldata) payable",
  ]);
  return ms.encodeFunctionData("execute", [buildExecutionMode("batch"), executionData]);
}

// ---------------------------------------------------------------------------
// UserOp build + sign + submit
// ---------------------------------------------------------------------------

export interface BuildUserOpParams {
  provider: Provider;
  multisigAddress: string;
  entryPointAddress?: string;
  callData: string;
  gas?: GasOptions;
}

export async function buildPackedUserOp(
  params: BuildUserOpParams,
): Promise<PackedUserOperation> {
  const entryPointAddress = params.entryPointAddress ?? DEFAULT_ENTRYPOINT_V08;
  const entryPoint = new Contract(entryPointAddress, ENTRYPOINT_ABI, params.provider);
  const nonce: bigint = await entryPoint.getNonce(params.multisigAddress, 0n);

  const fee = await params.provider.getFeeData();
  const maxFeePerGas = fee.maxFeePerGas ?? parseUnits("1", "gwei");
  const maxPriorityFeePerGas = fee.maxPriorityFeePerGas ?? parseUnits("0.1", "gwei");

  return {
    sender: params.multisigAddress,
    nonce,
    initCode: "0x",
    callData: params.callData,
    accountGasLimits: packUint128(
      params.gas?.verificationGasLimit ?? 500_000n,
      params.gas?.callGasLimit ?? 3_000_000n,
    ),
    preVerificationGas: params.gas?.preVerificationGas ?? 100_000n,
    gasFees: packUint128(maxPriorityFeePerGas, maxFeePerGas),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

export interface SignUserOpParams {
  userOp: PackedUserOperation;
  chainId: bigint;
  entryPointAddress?: string;
  signerKeys: string[];
  threshold: number;
  provider: Provider;
}

/**
 * Sign a PackedUserOperation as ERC4337 EIP-712 typed data with `threshold`
 * multisig keys, then combine into the ERC-7913 abi.encode(signers, signatures)
 * envelope. Signers are emitted as raw 20-byte EOA addresses (required since
 * the multisig encoding fix), sorted by keccak256(signer) per OZ
 * MultiSignerERC7913's dedup convention. Returns the envelope to set as
 * userOp.signature.
 */
export async function signUserOpEnvelope(
  params: SignUserOpParams,
): Promise<string> {
  const entryPointAddress = params.entryPointAddress ?? DEFAULT_ENTRYPOINT_V08;
  const wallets = params.signerKeys.map((k) => new Wallet(k, params.provider));
  if (wallets.length < params.threshold) {
    throw new Error(
      `Need at least ${params.threshold} signer keys to meet threshold, got ${wallets.length}.`,
    );
  }
  const signing = wallets.slice(0, params.threshold);

  const domain = {
    name: "ERC4337",
    version: "1",
    chainId: params.chainId,
    verifyingContract: entryPointAddress,
  };
  const message = {
    sender: params.userOp.sender,
    nonce: params.userOp.nonce,
    initCode: params.userOp.initCode,
    callData: params.userOp.callData,
    accountGasLimits: params.userOp.accountGasLimits,
    preVerificationGas: params.userOp.preVerificationGas,
    gasFees: params.userOp.gasFees,
    paymasterAndData: params.userOp.paymasterAndData,
  };

  const signed = await Promise.all(
    signing.map(async (w) => ({
      signer: getAddress(w.address),
      signature: await w.signTypedData(domain, USEROP_TYPES as unknown as Record<string, { name: string; type: string }[]>, message),
    })),
  );

  // Sort by keccak256(signer) ascending so the on-chain dedup check is efficient.
  signed.sort((a, b) => (keccak256(a.signer) < keccak256(b.signer) ? -1 : 1));

  const coder = AbiCoder.defaultAbiCoder();
  return coder.encode(
    ["bytes[]", "bytes[]"],
    [signed.map((s) => s.signer), signed.map((s) => s.signature)],
  );
}

export interface SubmitHandleOpsParams {
  bundler: Signer;
  entryPointAddress?: string;
  signedUserOp: PackedUserOperation;
  beneficiary?: string;
}

export async function submitHandleOps(
  params: SubmitHandleOpsParams,
): Promise<TransactionReceipt | null> {
  const entryPointAddress = params.entryPointAddress ?? DEFAULT_ENTRYPOINT_V08;
  const entryPoint = new Contract(entryPointAddress, ENTRYPOINT_ABI, params.bundler);
  const beneficiary = params.beneficiary ?? (await params.bundler.getAddress());
  const tx = await entryPoint.handleOps([params.signedUserOp], beneficiary);
  return tx.wait();
}

// ---------------------------------------------------------------------------
// AA21 prefund mitigation
// ---------------------------------------------------------------------------

export interface PrefundOptions {
  /** Minimum desired EntryPoint balance for the multisig (wei). */
  minBalance: bigint;
  /** Amount to deposit if balance < minBalance (wei). 0 disables auto-deposit. */
  depositAmount: bigint;
}

export interface PrefundResult {
  balanceBefore: bigint;
  deposited: bigint;
  balanceAfter: bigint;
}

/**
 * Mitigate ERC-4337 AA21 ("didn't pay prefund") the same way the admin
 * portal's useDepositToEntryPoint hook does: the bundler EOA calls
 * EntryPoint.depositTo(multisig) with value, topping up the multisig's
 * EntryPoint deposit. No-op if the deposit already meets minBalance or
 * depositAmount is 0.
 */
export async function ensureMultisigPrefund(params: {
  bundler: Signer;
  multisigAddress: string;
  entryPointAddress?: string;
  options: PrefundOptions;
}): Promise<PrefundResult> {
  const entryPointAddress = params.entryPointAddress ?? DEFAULT_ENTRYPOINT_V08;
  const entryPoint = new Contract(entryPointAddress, ENTRYPOINT_ABI, params.bundler);
  const balanceBefore: bigint = await entryPoint.balanceOf(params.multisigAddress);

  if (params.options.depositAmount === 0n || balanceBefore >= params.options.minBalance) {
    return { balanceBefore, deposited: 0n, balanceAfter: balanceBefore };
  }

  const tx = await entryPoint.depositTo(params.multisigAddress, {
    value: params.options.depositAmount,
  });
  await tx.wait();
  const balanceAfter: bigint = await entryPoint.balanceOf(params.multisigAddress);
  return { balanceBefore, deposited: params.options.depositAmount, balanceAfter };
}

// ---------------------------------------------------------------------------
// Convenience: read multisig threshold
// ---------------------------------------------------------------------------

export async function readMultisigThreshold(
  provider: Provider,
  multisigAddress: string,
): Promise<bigint> {
  const ms = new Contract(multisigAddress, MULTISIG_VIEW_ABI, provider);
  return ms.threshold();
}
