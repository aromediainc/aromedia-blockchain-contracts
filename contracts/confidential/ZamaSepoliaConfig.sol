// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {CoprocessorConfig} from "@fhevm/solidity/lib/Impl.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   AroTestnetCoprocessorConfig.
 * @notice  FHE coprocessor configuration for Aro's confidential rail, dispatched
 *          by `block.chainid` so the same contract works under the Hardhat mock
 *          AND on real Sepolia.
 *
 *          Why this exists: the fhevm-hardhat-plugin v0.4.x deploys its mocks at
 *          a mixed set of addresses (ACL and Coprocessor at the "local" 31337
 *          addresses, KMSVerifier at the Sepolia address). A pure all-local or
 *          all-Sepolia config never matches the plugin's mocks, so for local
 *          tests we hardcode the mock mix.
 *
 *          IMPORTANT: the previous version hardcoded ONLY the mock mix, with no
 *          chainid dispatch. Deploying that to Sepolia configured the token with
 *          the mock ACL/Coprocessor (0x50157C.../0xe3a910...), which are not the
 *          live Sepolia FHEVM hosts, so every FHE op (asEuint64/mint) reverted
 *          with empty data. The Sepolia branch below uses the real hosts from
 *          @fhevm/solidity's ZamaConfig (verified against docs.zama.org).
 *
 *          For Ethereum mainnet, add an `block.chainid == 1` branch or swap for
 *          {ZamaEthereumConfig}.
 */
abstract contract ZamaSepoliaConfig {
    constructor() {
        if (block.chainid == 11155111) {
            // Live Sepolia FHEVM hosts.
            FHE.setCoprocessor(
                CoprocessorConfig({
                    ACLAddress: 0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D,
                    CoprocessorAddress: 0x92C920834Ec8941d2C77D188936E1f7A6f49c127,
                    KMSVerifierAddress: 0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A
                })
            );
        } else {
            // Hardhat fhevm-plugin mock mix (local chainid 31337).
            FHE.setCoprocessor(
                CoprocessorConfig({
                    ACLAddress: 0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D,
                    CoprocessorAddress: 0xe3a9105a3a932253A70F126eb1E3b589C643dD24,
                    KMSVerifierAddress: 0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A
                })
            );
        }
    }
}
