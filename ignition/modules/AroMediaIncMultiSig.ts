import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroMediaIncMultiSigModule", (m) => {
  // Parse signers from environment variable (comma-separated list of Ethereum addresses)
  const signersEnv = process.env.MULTISIG_SIGNERS;
  if (!signersEnv) {
    throw new Error(
      'MULTISIG_SIGNERS environment variable is not set. ' +
      'Please provide a comma-separated list of signer addresses. ' +
      'Example: export MULTISIG_SIGNERS=0x1234...,0x5678...,0x9abc...'
    );
  }

  const signers = signersEnv
    .split(',')
    .map((addr) => addr.trim())
    .filter((addr) => addr.length > 0);

  if (signers.length === 0) {
    throw new Error('MULTISIG_SIGNERS must contain at least one address');
  }

  // Validate addresses
  signers.forEach((addr, index) => {
    if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
      throw new Error(`Signer at index ${index} "${addr}" is not a valid Ethereum address`);
    }
  });

  // Parse threshold from environment variable
  const thresholdEnv = process.env.MULTISIG_THRESHOLD;
  if (!thresholdEnv) {
    throw new Error(
      'MULTISIG_THRESHOLD environment variable is not set. ' +
      'Please provide the number of required signatures. ' +
      'Example: export MULTISIG_THRESHOLD=2'
    );
  }

  const threshold = BigInt(thresholdEnv);

  // Validate threshold
  if (threshold <= 0n) {
    throw new Error(`MULTISIG_THRESHOLD must be greater than 0, got ${threshold}`);
  }

  if (threshold > BigInt(signers.length)) {
    throw new Error(
      `MULTISIG_THRESHOLD (${threshold}) cannot be greater than ` +
      `the number of signers (${signers.length})`
    );
  }

  // Pass each signer as the raw 20-byte EOA address per ERC-7913.
  // The bytes[] parameter on MultiSignerERC7913 routes on signer.length:
  // length == 20 → EOA path (ECDSA recover); length > 20 → ERC-7913 verifier
  // path (first 20 bytes = verifier contract). ABI-encoding an address yields
  // 32 bytes of left-padded data, which puts the contract on the verifier
  // path with address(0) as the verifier and breaks signature validation.
  // The hex address strings are already 20 bytes; pass them through directly.
  const aroMediaIncMultiSig = m.contract("AroMediaIncMultiSig", [signers, threshold]);

  return { aroMediaIncMultiSig };
});
