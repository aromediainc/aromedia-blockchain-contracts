import AroMediaAccessManagerModule from "./AroMediaAccessManager";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroSBTModule", (m) => {
  // Bind to the AccessManager deployed in this run rather than a hardcoded
  // address. The previous hardcoded value pointed at the old Sepolia
  // AccessManager, which would leave a fresh SBT deployment governed by a
  // dead authority. Sourcing it via useModule keeps the whole set coherent.
  const { accessManager } = m.useModule(AroMediaAccessManagerModule);
  const aroSBT = m.contract("AroSBT", [accessManager]);
  return { aroSBT };
});
