import AroMediaAccessManagerModule from "./AroMediaAccessManager";
import AroSBTModule from "./AroSBT";
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("AroNominationModule", (m) => {
  // Bind to the AccessManager and AroSBT deployed in this run rather than
  // hardcoded addresses. The previous hardcoded values pointed at an old
  // Sepolia deployment (and would be dead addresses on any other chain),
  // leaving a fresh AroNomination governed by a dead authority. Sourcing
  // them via useModule keeps the whole set coherent on every network.
  const { accessManager } = m.useModule(AroMediaAccessManagerModule);
  const { aroSBT } = m.useModule(AroSBTModule);
  const threshold = m.getParameter("threshold", 3);
  const aroNomination = m.contract("AroNomination", [accessManager, aroSBT, threshold]);
  return { aroNomination };
});
