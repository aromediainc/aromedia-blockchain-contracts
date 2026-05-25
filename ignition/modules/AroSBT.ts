import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

const ACCESS_MANAGER = "0x3BA2b821354921dBD9509583d5B319105c70eD03";

export default buildModule("AroSBTModule", (m) => {
  const aroSBT = m.contract("AroSBT", [ACCESS_MANAGER]);
  return { aroSBT };
});
