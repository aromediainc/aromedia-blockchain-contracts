<h1 align="center">Aro Media Blockchain Smart Contracts</h1>

<p align="center">
    <i> A comprehensive smart contract suite for tokenizing, governing, and securing real-world asset-backed securities on the blockchain. </i>
</p>

<h3 align="center">Blockchain Infrastructure for Aro Media's Real-World Assets</h3>

<p align="center">
  <a href="https://spdx.org/licenses/BUSL-1.1.html">
    <img src="https://img.shields.io/badge/License-BUSL--1.1-blue.svg" alt="License: BUSL-1.1">
  </a>
  <a href="https://soliditylang.org/">
    <img src="https://img.shields.io/badge/Solidity-^0.8.27-363636.svg" alt="Solidity">
  </a>
  <a href="https://openzeppelin.com/contracts/">
    <img src="https://img.shields.io/badge/OpenZeppelin-v5.5.0-4E5EE4.svg" alt="OpenZeppelin">
  </a>
  <a href="#testing">
    <img src="https://img.shields.io/badge/Tests-151%20passing-brightgreen.svg" alt="Tests">
  </a>
</p>

<p align="center">
  <a href="#getting-started">Getting Started</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#security">Security</a>
</p>

---

## About

Aro Media is building the infrastructure layer for real-world asset tokenization. Our smart contracts enables the organization to create verifiable on-chain representations of physical and digital assets, govern them through secure multi-signature processes, and trade them as compliant security tokens.

This repository contains the core protocol: five interdependent contracts that work together to provide end-to-end asset management with enterprise-grade security controls.

---

## The Protocol

```
┌────────────────────────────────────────────────────────────────────────────┐
│                                                                            │
│   ┌─────────────────┐         ┌─────────────────────────────────┐          │
│   │                 │         │                                 │          │
│   │   MultiSig      │────────▶│      Access Manager             │          │
│   │   Wallet        │  owns   │   (Central Permission Hub)      │          │
│   │                 │         │                                 │          │
│   └─────────────────┘         └─────────────┬───────────────────┘          │
│                                             │                              │
│                                             │ authorizes                   │
│                      ┌──────────────────────┼──────────────────────┐       │
│                      │                      │                      │       │
│                      ▼                      ▼                      ▼       │
│          ┌───────────────────┐  ┌───────────────────┐  ┌───────────────────┐
│          │                   │  │                   │  │    Forced         │
│          │  Assets Registry  │  │    RWA Token      │  │    Transfer       │
│          │     (ERC721)      │  │     (ERC20)       │  │    Manager        │
│          │                   │  │                   │  │                   │
│          └─────────┬─────────┘  └─────────┬─────────┘  └────────┬──────────┘
│                    │                      │                     │          │
│                    └──────────────────────┴─────────────────────┘          │
│                                    │                                       │
│                          dossier proof + execution                         │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
```

### Access Manager

The central authority for the entire protocol. Every privileged operation flows through here.

- **Role-based permissions** with configurable delays
- **Target function control** — define exactly which addresses can call which functions
- **Emergency controls** — close access to any contract instantly
- **Role labeling** — human-readable names for all roles via `getRoleLabel()`
- Owned by the MultiSig for decentralized governance

#### Roles

The Access Manager defines 10 roles for fine-grained access control:

| Role ID | Name                    | Permissions                                          |
| ------- | ----------------------- | ---------------------------------------------------- |
| 0       | `ORG_ADMIN`           | Full control. Assign/revoke roles, emergency actions |
| 1       | `PROTOCOL_ADMIN`      | Manage protocol parameters, enable/disable features  |
| 2       | `TREASURY_CONTROLLER` | Move/manage protocol funds, handle distributions     |
| 3       | `MARKET_MAKER`        | Manage liquidity, run buyback/sellback logic         |
| 4       | `MINTER`              | Mint ERC-20/721/1155 tokens (scoped to assets)       |
| 5       | `BURNER`              | Burn tokens (separate from Minter for safety)        |
| 6       | `PAUSER`              | Pause/unpause contracts                              |
| 7       | `OPERATOR`            | Routine ops (allowlists, metadata, keys)             |
| 8       | `AUDITOR`             | Read-only compliance access                          |
| 9       | `INTEGRATION_BOT`     | Limited automation and scheduled tasks               |

#### Role → Function Wiring

During bootstrap the **deployer EOA** (the Access Manager's initial owner) wires roles to contract functions — normally via `scripts/wire-access-control.ts`, which calls the batch function below. After the authority handoff, any re-wiring is a MultiSig governance action. AroNomination is intentionally not wired: the nomination/vouching flow moved off-chain to the admin backend.

```solidity
// Wire all managed contracts in a single transaction (onlyOwner)
accessManager.configureAccessControlForAllContracts(rwaToken, assetsRegistry, forcedTransferManager, sbt);

// Or wire individually (onlyOwner)
accessManager.configureAccessControlForRWAToken(rwaToken);
accessManager.configureAccessControlForForcedTransferManager(forcedTransferManager);
accessManager.configureAccessControlForAssetsRegistry(assetsRegistry);
accessManager.configureAccessControlForSBT(sbt);
```

**AroMediaRWA (ERC-20):**

| Function                         | Required Role           |
| -------------------------------- | ----------------------- |
| `issue`                        | MINTER (4)              |
| `pause` / `unpause`          | PAUSER (6)              |
| `allowUser` / `disallowUser` | OPERATOR (7)            |
| `freeze`                       | TREASURY_CONTROLLER (2) |
| `setForcedTransferManager`     | PROTOCOL_ADMIN (1)      |

> **Note:** the batch call first maps `freeze` to OPERATOR, then remaps it to TREASURY_CONTROLLER later in the same transaction — the last write wins, so TREASURY_CONTROLLER is the effective role. (`forcedTransfer` is gated by the `onlyForcedTransferManager` modifier, not by the Access Manager.)

**ForcedTransferManager:**

| Function                                                | Required Role           |
| ------------------------------------------------------- | ----------------------- |
| `configure` / `setRWAToken` / `setAssetsRegistry` | ORG_ADMIN (0)           |
| `initiate`                                            | TREASURY_CONTROLLER (2) |
| `approveTreasury`                                     | TREASURY_CONTROLLER (2) |
| `approveAuditor`                                      | AUDITOR (8)             |
| `approveOrgAdmin`                                     | ORG_ADMIN (0)           |
| `execute`                                             | TREASURY_CONTROLLER (2) |
| `cancel`                                              | ORG_ADMIN (0)           |

**AroMediaAssetsRegistry (ERC-721):**

| Function                | Required Role |
| ----------------------- | ------------- |
| `safeMint`            | MINTER (4)    |
| `pause` / `unpause` | PAUSER (6)    |

**AroSBT (ERC-5192 Soulbound):**

| Function                                     | Required Role |
| -------------------------------------------- | ------------- |
| `mint` (both overloads)                    | MINTER (4)    |
| `pause` / `unpause`                      | PAUSER (6)    |
| `revoke` / `setTier` / `updateKycHash` | OPERATOR (7)  |

**Confidential rail** — wired by `scripts/wire-confidential-rail-eoa.ts`, not by the batch call:

| Function                                                                                                  | Required Role           |
| --------------------------------------------------------------------------------------------------------- | ----------------------- |
| cAROUSD:`confidentialMint` / `confidentialMintTrivial`                                                | MINTER (4)              |
| cAROUSD:`confidentialAdminBurn`                                                                         | BURNER (5)              |
| cAROUSD:`pause` / `unpause`                                                                           | PAUSER (6)              |
| Commitment:`setStableAllowed` / `setDepositFeeBps` / `setRedeemFeeBps` / `setFeeSink` / `sweep` | TREASURY_CONTROLLER (2) |
| Commitment:`finalizeRedeem`                                                                             | OPERATOR (7)            |

The rail script then grants MINTER to the Commitment itself (so deposits can mint), BURNER and TREASURY_CONTROLLER to the Treasury MultiSig, and PAUSER / OPERATOR to the configured pauser and finance operator (defaulting to `AUTHORITY`).

### Assets Registry

An NFT registry for company assets. Each token represents ownership or provenance of a real-world item.

- Artwork, media files, intellectual property, physical items
- On-chain metadata via URI storage
- Emergency pause for all transfers
- Enumerable for easy discovery and indexing

### RWA Token

The security token powering the ecosystem. Designed for compliance-first token distribution.

- **Strict allowlist** — users must be approved before receiving tokens
- **Token freezing** — lock specific amounts per wallet
- **Governance-ready** — built-in vote delegation
- **Gas-efficient** — permit-based approvals (no approve transaction needed)

### MultiSig Wallet

A next-generation smart contract wallet for organizational governance.

- Configurable M-of-N signing threshold
- ERC-4337 account abstraction (pay gas in tokens, batched transactions)
- Modular extensions via ERC-7579
- Can hold ETH, ERC-20, ERC-721, and ERC-1155 tokens

### Forced Transfer Manager

Regulatory-compliant forced transfer workflow for securities compliance and legal obligations.

- **Three-party approval** — Treasury Controller, Auditor, and Org Admin must all sign off
- **Dossier NFT proof** — Each transfer requires a linked NFT from the Assets Registry as verifiable documentation
- **Separation of duties** — Initiator cannot self-approve
- **Full audit trail** — All actions emit events for compliance tracking
- **ERC-7943 compatible** — Standardized forced transfer interface

---

## Getting Started

### Prerequisites

- Node.js 18 or later
- npm, yarn, or pnpm

### Installation

```bash
# Clone the repository
git clone https://github.com/aromediainc/aromedia-blockchain-contracts 
cd aromedia-blockchain-contracts

# Install dependencies
npm install

# Set up environment
cp .env.example .env
```

Edit `.env` with your configuration. See [Environment Variables](#environment-variables) for details.

### Quick Commands

```bash
# Compile contracts
npm run compile

# Run tests
npm test

# Deploy to local network
npx hardhat ignition deploy ignition/modules/AroMediaAccessManager.ts
```

---

## Architecture

### How It All Connects

The protocol follows a hub-and-spoke model where the **Access Manager** sits at the center:

1. The **MultiSig** wallet owns the Access Manager
2. The Access Manager grants roles to addresses
3. Roles determine who can call restricted functions on managed contracts
4. All restricted operations check back with the Access Manager before executing

This architecture means:

- ✅ Single point of permission management
- ✅ Audit-friendly (one contract to review for access logic)
- ✅ Upgradeable permissions without redeploying tokens
- ✅ Emergency shutoff for any or all contracts

### The Allowlist Model

Unlike typical tokens where anyone can receive transfers, `AroMediaRWA` implements a **strict allowlist**:

```solidity
// ❌ This will fail — user2 is not on the allowlist
token.transfer(user2, 1000);

// ✅ First, an authorized operator must allow the recipient
token.allowUser(user2);

// ✅ Now transfers work
token.transfer(user2, 1000);
```

This is designed for securities compliance where KYC/AML verification must occur before token ownership.

### Token Freezing

Administrators can freeze a specific amount of tokens in any wallet:

```solidity
// User has 1000 tokens
token.freeze(user, 600);

// Now they can only transfer 400 (the unfrozen portion)
token.available(user); // Returns 400
token.frozen(user);    // Returns 600
```

This enables compliance holds, dispute resolution, or staged vesting.

---

## Testing

The test suite covers 244 scenarios across seven suites:

```bash
npm test
```

Tests are organized by contract and use shared fixtures for realistic integration testing. Each test verifies both the happy path and error conditions, including event emissions.

| Suite                     | Tests | Coverage Focus                                                 |
| ------------------------- | ----- | -------------------------------------------------------------- |
| Access Manager            | 18    | Role management, target configuration, integration             |
| Assets Registry           | 31    | Minting, burning, pausing, enumeration                         |
| MultiSig                  | 24    | Signer management, signature validation, token receiving       |
| RWA Token                 | 48    | Allowlist, freezing, voting, permits, forced transfers         |
| Forced Transfer Manager   | 43    | Three-party approval workflow, dossier verification, execution |
| SBT + Nomination          | 54    | Soulbound issuance/locking, nomination and voting flow         |
| Confidential Payment rail | 26    | cAROUSD mint/burn/transfers, deposit/redeem via the Commitment |

---

## Deployment

### Bootstrap Model

The Access Manager deploys with the **deployer EOA as its initial authority** (ADMIN_ROLE + Ownable owner), so all wiring runs as plain EOA transactions. Governance moves to the MultiSig only at the end, via `handoff-authority.ts`. Scripts that route calls *through* the MultiSig (`post-deploy-wiring.ts`, `wire-confidential-rail.ts`, the admin portal's Deployment Setup) are for ongoing governance **after** the handoff — not for the initial bootstrap.

### Recommended Order

1. **Deploy MultiSig** — the treasury and the eventual authority handoff target
2. **Deploy Access Manager** — deployer EOA is the initial authority
3. **Deploy AroSBT, RWA Token, Assets Registry, Forced Transfer Manager** — each binds to the Access Manager
4. **Deploy the confidential rail** — cAROUSD, then AroLiquidityCommitment (requires `FEE_SINK`)
5. **Verify** all contracts on the block explorer
6. **Wire access control** as the deployer EOA — `wire-access-control.ts`
7. **Wire the confidential rail** as the deployer EOA — `wire-confidential-rail-eoa.ts`
8. **Hand off authority** to the MultiSig — `handoff-authority.ts`

### Post-Deployment Wiring (deployer EOA, before handoff)

```bash
# 1. Wire function-role permissions on all core contracts and grant
#    ROLE_MINTER to the EIP-712 voucher approver
APPROVER_ADDRESS=0x... npx hardhat run scripts/wire-access-control.ts --network sepolia

# 2. Wire the confidential rail (function roles + role grants for the
#    Treasury multisig, finance operator, and pauser)
AUTHORITY=0x... npx hardhat run scripts/wire-confidential-rail-eoa.ts --network sepolia

# 3. Hand authority to the MultiSig (grants ORG_ADMIN + transfers ownership;
#    MULTISIG_SIGNERS is required — the signers get allowlisted before handoff)
MULTISIG_SIGNERS=0x...,0x... npx hardhat run scripts/handoff-authority.ts --network sepolia
```

Under the hood, `wire-access-control.ts` calls `configureAccessControlForAllContracts(rwaToken, assetsRegistry, forcedTransferManager, sbt)` — an `onlyOwner` call, which is why it must run **before** the handoff — then grants `ROLE_MINTER` to `APPROVER_ADDRESS`. The rail script sets per-function roles on cAROUSD and the Commitment and grants MINTER / BURNER / PAUSER / TREASURY_CONTROLLER / OPERATOR; the finance operator and pauser default to `AUTHORITY` unless `FINANCE_OPERATOR` / `PAUSER` are set. After wiring, allowlist the network's canonical stablecoins on the Commitment via `setStableAllowed`.

### Using Hardhat Ignition

**Deploy All Contracts (Recommended):**

```bash
# Set environment variables (or put them in .env)
export MULTISIG_SIGNERS="0xAddr1,0xAddr2,0xAddr3"
export MULTISIG_THRESHOLD=2
export FEE_SINK=0xTreasuryFeeRecipient

# Deploy all contracts in correct order
npx hardhat run scripts/deploy-all.ts --network sepolia
```

The `deploy-all.ts` script handles the full deployment in the correct order:

1. MultiSig Wallet
2. Access Manager (deployer EOA as initial authority)
3. AroSBT (uses Access Manager)
4. RWA Token (uses Access Manager)
5. Assets Registry (uses Access Manager)
6. Forced Transfer Manager (uses Access Manager)
7. cAROUSD — confidential USD, ERC-7984 (uses Access Manager)
8. AroLiquidityCommitment — mint/redeem venue (uses Access Manager, requires `FEE_SINK`)

**Deploy Individually:**

```bash
npx hardhat ignition deploy ignition/modules/AroMediaIncMultiSig.ts --network sepolia
npx hardhat ignition deploy ignition/modules/AroMediaAccessManager.ts --network sepolia
npx hardhat ignition deploy ignition/modules/AroSBT.ts --network sepolia
npx hardhat ignition deploy ignition/modules/AroMediaRWA.ts --network sepolia
npx hardhat ignition deploy ignition/modules/AroMediaAssetsRegistry.ts --network sepolia
npx hardhat ignition deploy ignition/modules/ForcedTransferManager.ts --network sepolia
npx hardhat ignition deploy ignition/modules/cAROUSD.ts --network sepolia
npx hardhat ignition deploy ignition/modules/AroLiquidityCommitment.ts --network sepolia

# Optional (not part of deploy-all): nomination/voting module
npx hardhat ignition deploy ignition/modules/AroNomination.ts --network sepolia
```

> **Note:** the confidential rail (cAROUSD / AroLiquidityCommitment) runs on Ethereum Sepolia and Ethereum mainnet only — the FHEVM coprocessor is not available on the Base networks.

### Verification

**Verify All Contracts (Recommended):**

```bash
# Automatically reads deployed addresses and constructor args from Ignition logs
npx hardhat run scripts/verify-all.ts --network sepolia
```

The `verify-all.ts` script:

- Reads deployed addresses from `ignition/deployments/<chain>/deployed_addresses.json`
- Extracts constructor arguments from Ignition's journal
- Runs verification for each contract on the block explorer
- Provides direct explorer links for verified contracts

Verification uses the single `ETHERSCAN_API_KEY` — an etherscan.io **v2** multichain key that covers Ethereum and Base networks alike (the old per-explorer v1 keys are sunset).

**Verify Individually:**

```bash
npx hardhat verify --network sepolia <CONTRACT_ADDRESS> <CONSTRUCTOR_ARGS>
```

Deployed addresses are saved in `ignition/deployments/<network>/deployed_addresses.json`.

### Mainnet Runbook (chainId 1)

Everything below assumes the full flow has already been rehearsed end-to-end on Sepolia.

**Prerequisites — decide and stage these first:**

- [ ] Security audit completed against a tagged commit (see [Audit Status](#audit-status))
- [ ] Production MultiSig signer roster and threshold agreed (3-of-5 recommended — never the `.env.example` placeholders; the MultiSig receives the initial token mint)
- [ ] `FEE_SINK` set to the mainnet treasury address (not a testnet EOA)
- [ ] Fresh `.env` rebuilt from `.env.example` — stale testnet values (keys, signers, sinks) silently carry over otherwise
- [ ] `QUICKNODE_RPC_URL` set to the Ethereum mainnet RPC endpoint
- [ ] Dedicated mainnet deployer key, never used on a testnet; funded for ~8 contract deployments plus wiring
- [ ] Re-verify the mainnet FHEVM host addresses in `contracts/confidential/ZamaSepoliaConfig.sol` against docs.zama.org
- [ ] `ETHERSCAN_API_KEY` is a valid etherscan.io v2 key

**Deploy, verify, wire, hand off:**

```bash
npx hardhat run scripts/deploy-all.ts --network mainnet
npx hardhat run scripts/verify-all.ts --network mainnet
APPROVER_ADDRESS=0x... npx hardhat run scripts/wire-access-control.ts --network mainnet
AUTHORITY=0x... npx hardhat run scripts/wire-confidential-rail-eoa.ts --network mainnet
MULTISIG_SIGNERS=0x...,0x... npx hardhat run scripts/handoff-authority.ts --network mainnet
```

**Post-deploy checklist:**

- [ ] Allowlist the canonical mainnet stablecoins on AroLiquidityCommitment (both 6-decimal — the Commitment assumes 6-decimal stables at 1:1 par; double-check each address on etherscan before calling `setStableAllowed`):
  - USDC: `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48`
  - USDT: `0xdAC17F958D2ee523a2206206994597C13D831ec7`
- [ ] Confirm the MultiSig can execute a governance action end-to-end
- [ ] Renounce the deployer's ORG_ADMIN (`accessManager.renounceRole(0, deployer)`) — `handoff-authority.ts` grants the MultiSig ORG_ADMIN and transfers ownership, but does **not** renounce the deployer's role automatically
- [ ] Confirm all contracts show as verified on etherscan.io

---

## Environment Variables

| Variable               | Required         | Description                                                   |
| ---------------------- | ---------------- | ------------------------------------------------------------- |
| `WALLET_KEY`         | Yes              | Deployer wallet private key (all networks)                    |
| `MULTISIG_SIGNERS`   | Deploy + handoff | Comma-separated signer addresses                              |
| `MULTISIG_THRESHOLD` | For deployment   | Required signatures (e.g.,`2`)                              |
| `FEE_SINK`           | For deployment   | Fee recipient for AroLiquidityCommitment                      |
| `APPROVER_ADDRESS`   | For wiring       | Receives ROLE_MINTER (EIP-712 voucher approver)               |
| `AUTHORITY`          | For wiring       | Fallback holder for finance-operator/pauser role grants       |
| `QUICKNODE_RPC_URL`  | For mainnet      | Ethereum mainnet RPC endpoint                                 |
| `ETHERSCAN_API_KEY`  | For verification | Etherscan**v2** API key (covers all supported networks) |

The Sepolia and Base RPC URLs are currently hardcoded in `hardhat.config.ts`; only the mainnet endpoint comes from the environment. `BASESCAN_API_KEY` is no longer used — verification goes through the single Etherscan v2 key.

See `.env.example` for a complete template.

---

## Documentation

### Contract Reference

<details>
<summary><strong>AroMediaAccessManager</strong></summary>

The permission layer for all protocol contracts.

**Role Management:**

| Function                                             | Who Can Call | What It Does                             |
| ---------------------------------------------------- | ------------ | ---------------------------------------- |
| `grantRole(roleId, account, delay)`                | Admin        | Give an address a role                   |
| `revokeRole(roleId, account)`                      | Admin        | Remove a role from an address            |
| `setTargetFunctionRole(target, selectors, roleId)` | Admin        | Assign a role requirement to functions   |
| `setTargetClosed(target, closed)`                  | Admin        | Emergency: block all calls to a contract |
| `transferOwnership(newOwner)`                      | Owner        | Change the owner (typically MultiSig)    |

**Role Wiring (Owner Only):**

| Function                                                       | What It Does                                  |
| -------------------------------------------------------------- | --------------------------------------------- |
| `wireRWAToken(rwaToken)`                                     | Configure roles for RWA token functions       |
| `wireAssetsRegistry(assetsRegistry)`                         | Configure roles for Assets Registry functions |
| `wireForcedTransferManager(forcedTransferManager)`           | Configure roles for Forced Transfer Manager   |
| `wireAllContracts(rwaToken, assetsRegistry, forcedTransfer)` | Configure all managed contracts in one tx     |

**Role Utilities:**

| Function                 | What It Does                          |
| ------------------------ | ------------------------------------- |
| `getRoleLabel(roleId)` | Get human-readable name for a role ID |
| `getAllRoles()`        | Get all role IDs and their labels     |
| `ROLE_COUNT`           | Total number of defined roles (10)    |

**Role Constants:**

| Constant                     | Value | Description                       |
| ---------------------------- | ----- | --------------------------------- |
| `ROLE_ORG_ADMIN`           | 0     | Full control, admin of all roles  |
| `ROLE_PROTOCOL_ADMIN`      | 1     | Protocol parameter management     |
| `ROLE_TREASURY_CONTROLLER` | 2     | Fund management and distributions |
| `ROLE_MARKET_MAKER`        | 3     | Liquidity operations              |
| `ROLE_MINTER`              | 4     | Token minting                     |
| `ROLE_BURNER`              | 5     | Token burning                     |
| `ROLE_PAUSER`              | 6     | Contract pause/unpause            |
| `ROLE_OPERATOR`            | 7     | Routine operations                |
| `ROLE_AUDITOR`             | 8     | Read-only compliance access       |
| `ROLE_INTEGRATION_BOT`     | 9     | Automation and scheduled tasks    |

</details>

<details>
<summary><strong>AroMediaAssetsRegistry</strong></summary>

ERC-721 NFTs representing real-world assets.

| Function                    | Who Can Call    | What It Does               |
| --------------------------- | --------------- | -------------------------- |
| `safeMint(to, uri)`       | Authorized role | Create a new asset NFT     |
| `burn(tokenId)`           | Token owner     | Destroy an NFT             |
| `pause()` / `unpause()` | Authorized role | Emergency transfer control |
| `tokenURI(tokenId)`       | Anyone          | Get metadata location      |

Base URI: `https://aro.media/asset-registry/`

</details>

<details>
<summary><strong>AroMediaRWA</strong></summary>

ERC-20 security token with compliance features.

| Function                           | Who Can Call            | What It Does                  |
| ---------------------------------- | ----------------------- | ----------------------------- |
| `issue(to, amount)`              | Authorized role         | Create new tokens             |
| `allowUser(user)`                | Authorized role         | Add to transfer allowlist     |
| `disallowUser(user)`             | Authorized role         | Remove from allowlist         |
| `freeze(user, amount)`           | Authorized role         | Lock tokens in a wallet       |
| `setForcedTransferManager(addr)` | PROTOCOL_ADMIN          | Link to ForcedTransferManager |
| `forcedTransfer(from, to, amt)`  | ForcedTransferManager   | Execute regulatory transfer   |
| `delegate(delegatee)`            | Token holder            | Assign voting power           |
| `permit(...)`                    | Anyone (with valid sig) | Gasless approval              |

</details>

<details>
<summary><strong>AroMediaIncMultiSig</strong></summary>

Smart contract wallet for governance.

| Function                        | Who Can Call    | What It Does               |
| ------------------------------- | --------------- | -------------------------- |
| `addSigners(signers)`         | Self/EntryPoint | Add authorized signers     |
| `removeSigners(signers)`      | Self/EntryPoint | Remove signers             |
| `setThreshold(n)`             | Self/EntryPoint | Change required signatures |
| `isValidSignature(hash, sig)` | Anyone          | ERC-1271 signature check   |

Supports receiving ETH, ERC-20, ERC-721, and ERC-1155.

</details>

<details>
<summary><strong>ForcedTransferManager</strong></summary>

Regulatory-compliant forced transfer workflow with three-party approval.

**Workflow:**

1. TREASURY_CONTROLLER initiates with dossier NFT proof
2. Different TREASURY_CONTROLLER approves (separation of duties)
3. AUDITOR reviews and approves
4. ORG_ADMIN gives final approval
5. TREASURY_CONTROLLER executes the transfer

**Configuration:**

| Function                        | Who Can Call | What It Does                     |
| ------------------------------- | ------------ | -------------------------------- |
| `configure(token, registry)`  | ORG_ADMIN    | Set token and registry addresses |
| `setRWAToken(token)`          | ORG_ADMIN    | Update RWA token address         |
| `setAssetsRegistry(registry)` | ORG_ADMIN    | Update Assets Registry address   |

**Initiation & Execution:**

| Function                                        | Who Can Call        | What It Does                       |
| ----------------------------------------------- | ------------------- | ---------------------------------- |
| `initiate(from, to, amount, dossier, reason)` | TREASURY_CONTROLLER | Create new forced transfer request |
| `approveTreasury(requestId)`                  | TREASURY_CONTROLLER | Treasury signoff (not initiator)   |
| `approveAuditor(requestId)`                   | AUDITOR             | Auditor compliance signoff         |
| `approveOrgAdmin(requestId)`                  | ORG_ADMIN           | Final organizational approval      |
| `execute(requestId)`                          | TREASURY_CONTROLLER | Execute fully-approved transfer    |
| `cancel(requestId)`                           | ORG_ADMIN           | Cancel pending/approved request    |

**View Functions:**

| Function                   | What It Does                                  |
| -------------------------- | --------------------------------------------- |
| `getRequest(id)`         | Get full details of a forced transfer request |
| `getRequestCount()`      | Total number of requests created              |
| `isDossierUsed(tokenId)` | Check if a dossier NFT has been used          |
| `isFullyApproved(id)`    | Check if all three approvals are complete     |

</details>

---

## Security

### Reporting Vulnerabilities

**Please do not open public issues for security vulnerabilities.**

Email: **security@aro.media**

We follow responsible disclosure. Valid reports may be eligible for our bug bounty program.

### Audit Status

These contracts have not yet been audited. A professional security audit is planned before mainnet deployment.

### Best Practices

When deploying to production:

1. Use a hardware wallet for the deployer account
2. Set up the MultiSig with geographically distributed signers
3. Start with a conservative threshold (e.g., 3-of-5)
4. Test the full permission flow on testnet first
5. Keep the Access Manager owner key in cold storage

---

## Contributing

We welcome contributions. Please read our contributing guidelines before submitting a PR.

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/improvement`)
3. Write tests for new functionality
4. Ensure all tests pass (`npm test`)
5. Submit a pull request

---

## License

This project is licensed under the **Business Source License 1.1** (BUSL-1.1).

You may use this code for non-production purposes. For commercial/production use, please contact Aro Media Inc. for licensing.

---

<div align="center">
