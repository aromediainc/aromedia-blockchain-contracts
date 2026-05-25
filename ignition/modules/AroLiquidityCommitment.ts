import cAROUSDModule from "./cAROUSD";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

/**
 * Deploys the {AroLiquidityCommitment} mint and redeem venue for cAROUSD.
 *
 * Required environment variables:
 *   - FEE_SINK: address that receives deposit and redeem fees (typically the Treasury
 *     multisig). Required at construction; cannot be the zero address.
 *
 * Post-deployment wiring (run scripts/wire-confidential-rail.ts):
 *   - allowlist USDC and USDT via {setStableAllowed}
 *   - set the deposit and redeem fee basis points
 *   - grant ROLE_MINTER (4) to this contract on the AccessManager so commitDeposit can call
 *     cAROUSD.confidentialMintTrivial
 *   - grant ROLE_OPERATOR (7) to the finance settlement signer for finalizeRedeem
 *   - grant ROLE_TREASURY_CONTROLLER (2) to the Treasury multisig for sweep and fee config
 */
function getFeeSinkAddress(): string {
  const feeSink = process.env.FEE_SINK;
  if (!feeSink) {
    throw new Error(
      "FEE_SINK environment variable is not set. " +
      "Please set FEE_SINK to the address that should receive deposit and redeem fees " +
      "before deploying AroLiquidityCommitment. Typically the Treasury multisig.\n" +
      "Example: export FEE_SINK=0x1234567890abcdef1234567890abcdef12345678"
    );
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(feeSink)) {
    throw new Error(
      `FEE_SINK environment variable "${feeSink}" is not a valid Ethereum address.`
    );
  }
  return feeSink;
}

export default buildModule("AroLiquidityCommitmentModule", (m) => {
  const { cAROUSD, accessManager } = m.useModule(cAROUSDModule);

  const feeSink = getFeeSinkAddress();
  const commitment = m.contract("AroLiquidityCommitment", [accessManager, cAROUSD, feeSink]);

  return { commitment, cAROUSD, accessManager };
});
