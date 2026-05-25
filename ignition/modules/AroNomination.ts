import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

const ACCESS_MANAGER = "0x3BA2b821354921dBD9509583d5B319105c70eD03";
const ARO_SBT = "0xc1562aD0232271Bb3F5D0E555F43AD645C3A5dAf";

export default buildModule("AroNominationModule", (m) => {
  const threshold = m.getParameter("threshold", 3);
  const aroNomination = m.contract("AroNomination", [ACCESS_MANAGER, ARO_SBT, threshold]);
  return { aroNomination };
});
