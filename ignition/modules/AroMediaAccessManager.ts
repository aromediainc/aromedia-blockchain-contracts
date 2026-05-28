import AroMediaIncMultiSigModule from "./AroMediaIncMultiSig";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroMediaAccessManagerModule", (m) => {
  // One-pass deploy: the AccessManager owner is the multisig deployed in the
  // same Ignition run. This replaces the previous AUTHORITY env var, which
  // forced a manual two-pass (deploy multisig, copy address into AUTHORITY,
  // then deploy the rest). Sourcing the owner via useModule lets the whole
  // graph deploy in a single `deploy-all` invocation.
  const { aroMediaIncMultiSig } = m.useModule(AroMediaIncMultiSigModule);
  const accessManager = m.contract("AroMediaAccessManager", [aroMediaIncMultiSig]);

  return { accessManager, aroMediaIncMultiSig };
});
