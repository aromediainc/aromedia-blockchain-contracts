// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {CoprocessorConfig} from "@fhevm/solidity/lib/Impl.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   AroTestnetCoprocessorConfig.
 * @notice  Hybrid FHE coprocessor configuration used by Aro confidential-rail tests.
 *          The fhevm-hardhat-plugin v0.4.x deploys its mocks at a mixed set of addresses:
 *          ACL and Coprocessor at the "local" (chainid 31337) addresses, but KMSVerifier
 *          at the Sepolia address. ZamaEthereumConfig dispatches all three by chainid, so
 *          it picks an all-local or all-Sepolia set and the contract can never agree with
 *          the plugin's mocks. This config sidesteps that by hardcoding the actual mock
 *          addresses the plugin uses.
 *
 *          For Ethereum mainnet deployment, swap this for {ZamaEthereumConfig} so the
 *          contract picks the mainnet addresses via block.chainid dispatch. The two
 *          configs are wire-compatible; only the constructor inheritance changes.
 */
abstract contract ZamaSepoliaConfig {
    constructor() {
        FHE.setCoprocessor(
            CoprocessorConfig({
                ACLAddress: 0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D,
                CoprocessorAddress: 0xe3a9105a3a932253A70F126eb1E3b589C643dD24,
                KMSVerifierAddress: 0xbE0E383937d564D7FF0BC3b46c51f0bF8d5C311A
            })
        );
    }
}
