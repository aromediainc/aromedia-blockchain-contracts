import AroMediaAccessManagerModule from "./AroMediaAccessManager";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroMediaRWAModule", (m) => {

  const { accessManager, aroMediaIncMultiSig } = m.useModule(AroMediaAccessManagerModule);

  // AroMediaRWA(initialAuthority, treasury): the constructor allowlists the
  // treasury and mints it the initial 10M ARO authorized-share supply. The
  // treasury is the governance multisig (the org's on-chain treasury), so the
  // initial supply lands in the same wallet that owns the AccessManager.
  const aroMediaRWA = m.contract("AroMediaRWA", [accessManager, aroMediaIncMultiSig]);

  return { aroMediaRWA };
});
