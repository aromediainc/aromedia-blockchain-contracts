import AroMediaIncMultiSigModule from "./AroMediaIncMultiSig";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroMediaAccessManagerModule", (m) => {
  // The AccessManager's initial authority (ADMIN_ROLE + Ownable owner) is the
  // DEPLOYER, not the multisig. This lets deploy-time wiring run as plain EOA
  // transactions (see scripts/wire-access-control.ts) instead of being forced
  // through the multisig's ERC-4337 + ERC-7913 UserOp pipeline just to
  // bootstrap. Authority is handed to the multisig afterwards via
  // scripts/handoff-authority.ts. Decoupling setup from the multisig means a
  // broken or not-yet-ready signer set cannot block the deployment.
  const deployer = m.getAccount(0);
  const accessManager = m.contract("AroMediaAccessManager", [deployer]);

  // The multisig is still deployed in the same run because AroMediaRWA uses it
  // as the treasury (recipient of the initial 10M ARO supply) and it is the
  // eventual handoff target. It is no longer the AccessManager's constructor arg.
  const { aroMediaIncMultiSig } = m.useModule(AroMediaIncMultiSigModule);

  return { accessManager, aroMediaIncMultiSig };
});
