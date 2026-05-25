import AroMediaAccessManagerModule from "./AroMediaAccessManager";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

/**
 * Deploys the {cAROUSD} ERC-7984 confidential fungible token, the value layer of the
 * Aro Confidential Payment rail (briefs/04-CONFIDENTIAL-PAYROLL.md).
 *
 * The token is bound to {AroMediaAccessManager}; restricted entry points
 * (confidentialMint, confidentialMintTrivial, confidentialAdminBurn, pause, unpause)
 * are gated by role assignments that {ConfidentialRail} wires up after deployment.
 */
export default buildModule("cAROUSDModule", (m) => {
  const { accessManager } = m.useModule(AroMediaAccessManagerModule);

  // ERC-7984 contractURI; empty string is permitted by the reference implementation.
  // Aro publishes its token metadata off-chain via the admin portal; the on-chain URI
  // stays empty until the metadata pipeline is finalized.
  const contractURI = m.getParameter("contractURI", "");

  const cAROUSD = m.contract("cAROUSD", [accessManager, contractURI]);

  return { cAROUSD, accessManager };
});
