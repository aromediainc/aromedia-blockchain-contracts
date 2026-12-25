// SPDX-License-Identifier: BUSL-1.1
// Compatible with OpenZeppelin Contracts ^5.5.0,
// OpenZeppelin Confidential Contracts ^0.3.0,
// @fhevm/solidity ^0.7.0 (Zama Protocol).
//
// Dependency installation (see contracts repo package.json):
//   npm install @fhevm/solidity @openzeppelin/confidential-contracts
//
// Network configuration: this contract inherits the local `ZamaSepoliaConfig` mixin,
// which dispatches on block.chainid to wire the FHE coprocessor hosts for Ethereum
// mainnet (1), Sepolia (11155111), and the Hardhat fhevm-plugin mocks (everything else).
pragma solidity ^0.8.27;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaSepoliaConfig} from "./ZamaSepoliaConfig.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   cAROUSD: Aro Confidential US Dollar.
 * @dev     Report Any Vulnerabilities to security@aro.media.
 * @notice  ERC-7984 confidential fungible token, the value layer of the Aro Confidential
 *          Payment rail (AroPay subsystem). Backed 1:1 by liquid USDC and USDT at
 *          {AroLiquidityCommitment}. Six decimals to match USDC and USDT.
 *
 *          Privacy posture:
 *            - Encrypted balances and transfers via Zama Protocol FHE (`euint64`).
 *            - Time-bounded finance operator windows via {ERC7984-setOperator}.
 *            - Regulator disclosure via {requestDiscloseEncryptedAmount} and
 *              {discloseEncryptedAmount} (inherited).
 *
 *          Authority model: gated by {AroMediaAccessManager}. The restricted entry points
 *          map to roles defined in that contract:
 *            - confidentialMint            -> ROLE_MINTER (4)
 *            - confidentialBurn            -> ROLE_BURNER (5) for treasury sweeps
 *            - pause / unpause             -> ROLE_PAUSER (6)
 *
 *          Holder consent: {confidentialBurnFrom} requires the holder to have set the
 *          caller as an operator (via {ERC7984-setOperator}). This is how
 *          {AroLiquidityCommitment} burns the holder's encrypted balance during redemption
 *          without granting any role broad authority over user funds.
 *
 *          Multisig integration: {AroMediaIncMultiSig} is an ERC-4337 / ERC-7579 modular
 *          account that executes arbitrary calldata, so confidential payroll and Xend
 *          transfers route through it by calling {confidentialTransfer} directly. No
 *          contract-level patch is required on the multisig, which is why the rail can
 *          ride on top of the existing treasury without touching its core.
 */
contract cAROUSD is ERC7984, AccessManaged, ZamaSepoliaConfig {
    /// @notice The contract is paused; mint, burn, and transfer paths are temporarily disabled.
    error ContractPaused();

    /// @notice Admin burn request does not exist or was already executed/cancelled.
    error AdminBurnNotPending(uint256 burnId);

    /// @notice Admin burn delay has not elapsed.
    error AdminBurnDelayNotMet(uint256 burnId, uint256 readyAt);

    /// @notice Emitted when the pause state changes.
    event PausedSet(bool paused, address indexed by);

    /// @notice Emitted when an admin burn is requested (starts the delay).
    event AdminBurnRequested(uint256 indexed burnId, address indexed from, address indexed requestedBy);

    /// @notice Emitted when an admin burn is executed after the delay.
    event AdminBurnExecuted(uint256 indexed burnId, address indexed from);

    /// @notice Emitted when an admin burn is cancelled during the delay.
    event AdminBurnCancelled(uint256 indexed burnId, address indexed cancelledBy);

    /// @dev When true, _update reverts. Mint, burn, and transfer all flow through _update,
    ///      so this single guard covers every value-moving path.
    bool private _paused;

    /// @notice Delay before an admin burn can be executed, giving the holder time to react.
    uint256 public constant ADMIN_BURN_DELAY = 48 hours;

    struct PendingAdminBurn {
        address from;
        euint64 burnHandle;
        address requestedBy;
        uint256 requestedAt;
        bool executed;
        bool cancelled;
    }

    uint256 public nextAdminBurnId;
    mapping(uint256 => PendingAdminBurn) public pendingAdminBurns;

    /// @notice Construct cAROUSD bound to an AccessManager authority.
    /// @param initialAuthority Address of the deployed {AroMediaAccessManager}.
    /// @param tokenURI_        Optional contract URI per ERC-7984; "" if none.
    constructor(address initialAuthority, string memory tokenURI_)
        ERC7984("Aro Confidential USD", "cAROUSD", tokenURI_)
        AccessManaged(initialAuthority)
    {}

    // =========================================================================
    // RESTRICTED ISSUANCE (Treasury and AroLiquidityCommitment via roles)
    // =========================================================================

    /**
     * @notice Mint encrypted cAROUSD to `to` from an externally-encrypted amount.
     * @dev    The caller passes a Zama externally-encrypted amount plus an input proof; FHE
     *         decryption never happens on chain. Restricted to ROLE_MINTER (per the
     *         AccessManager); production wiring grants this role to {AroLiquidityCommitment}
     *         and, optionally, the Treasury multisig for the operational float.
     */
    function confidentialMint(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external restricted returns (euint64 transferred) {
        transferred = _mint(to, FHE.fromExternal(encryptedAmount, inputProof));
        FHE.allowTransient(transferred, msg.sender);
    }

    /**
     * @notice Mint encrypted cAROUSD to `to` from a cleartext amount.
     * @dev    Used by {AroLiquidityCommitment.commitDeposit}, where the deposit amount is
     *         already public at the value layer (it arrives as a clear ERC-20 transferFrom)
     *         and the contract encrypts it on the way into the recipient's encrypted
     *         balance. Privacy starts the moment cAROUSD enters that balance and persists
     *         across any subsequent confidential transfer to an ephemeral wallet.
     *         Restricted to ROLE_MINTER.
     */
    function confidentialMintTrivial(address to, uint64 amount)
        external
        restricted
        returns (euint64 transferred)
    {
        euint64 enc = FHE.asEuint64(amount);
        FHE.allowThis(enc);
        transferred = _mint(to, enc);
        FHE.allowTransient(transferred, msg.sender);
    }

    /**
     * @notice Burn encrypted cAROUSD from the caller's own balance.
     * @dev    Self-burn does not require any role; the holder always controls their own
     *         encrypted balance. Used by users who want to retire cAROUSD without going
     *         through the commitment contract (rare, mostly for testing).
     */
    function confidentialBurn(
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        transferred = _burn(msg.sender, FHE.fromExternal(encryptedAmount, inputProof));
        FHE.allowTransient(transferred, msg.sender);
    }

    /**
     * @notice Burn encrypted cAROUSD from a holder who has set the caller as an operator.
     * @dev    Two-key consent: (1) the holder must call {ERC7984-setOperator} to authorize
     *         the caller within a time window; (2) the caller (typically
     *         {AroLiquidityCommitment}) is then permitted to burn. No AccessManager role is
     *         required here because authority is delegated by the holder, not the protocol.
     */
    function confidentialBurnFrom(
        address from,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        if (!isOperator(from, msg.sender)) revert ERC7984UnauthorizedSpender(from, msg.sender);
        transferred = _burn(from, FHE.fromExternal(encryptedAmount, inputProof));
        FHE.allowTransient(transferred, msg.sender);
    }

    /**
     * @notice Request an admin burn against a holder's balance. Restricted to ROLE_BURNER.
     * @dev    Starts a {ADMIN_BURN_DELAY} countdown. The holder (and the public) can see
     *         the pending burn event and react — e.g. by redeeming their balance through
     *         the commitment contract. After the delay, an ORG_ADMIN must call
     *         {executeAdminBurn} to finalize. This two-step process prevents unconsented
     *         confiscation by any single role holder.
     */
    function requestAdminBurn(
        address from,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external restricted returns (uint256 burnId) {
        euint64 handle = FHE.fromExternal(encryptedAmount, inputProof);
        FHE.allowThis(handle);
        burnId = ++nextAdminBurnId;
        pendingAdminBurns[burnId] = PendingAdminBurn({
            from: from,
            burnHandle: handle,
            requestedBy: msg.sender,
            requestedAt: block.timestamp,
            executed: false,
            cancelled: false
        });
        emit AdminBurnRequested(burnId, from, msg.sender);
    }

    /**
     * @notice Execute a pending admin burn after the delay has elapsed. Restricted to
     *         ROLE_ORG_ADMIN (a different role than the ROLE_BURNER who requested it).
     */
    function executeAdminBurn(uint256 burnId) external restricted returns (euint64 transferred) {
        PendingAdminBurn storage pb = pendingAdminBurns[burnId];
        if (pb.requestedBy == address(0) || pb.executed || pb.cancelled) {
            revert AdminBurnNotPending(burnId);
        }
        uint256 readyAt = pb.requestedAt + ADMIN_BURN_DELAY;
        if (block.timestamp < readyAt) {
            revert AdminBurnDelayNotMet(burnId, readyAt);
        }
        pb.executed = true;
        transferred = _burn(pb.from, pb.burnHandle);
        FHE.allowTransient(transferred, msg.sender);
        emit AdminBurnExecuted(burnId, pb.from);
    }

    /**
     * @notice Cancel a pending admin burn. Restricted to ROLE_ORG_ADMIN.
     */
    function cancelAdminBurn(uint256 burnId) external restricted {
        PendingAdminBurn storage pb = pendingAdminBurns[burnId];
        if (pb.requestedBy == address(0) || pb.executed || pb.cancelled) {
            revert AdminBurnNotPending(burnId);
        }
        pb.cancelled = true;
        emit AdminBurnCancelled(burnId, msg.sender);
    }

    // =========================================================================
    // PAUSE (ROLE_PAUSER)
    // =========================================================================

    /// @notice Pause all mint, burn, and transfer paths.
    function pause() external restricted {
        _paused = true;
        emit PausedSet(true, msg.sender);
    }

    /// @notice Resume all paths.
    function unpause() external restricted {
        _paused = false;
        emit PausedSet(false, msg.sender);
    }

    /// @notice Read the current pause state.
    function paused() external view returns (bool) {
        return _paused;
    }

    // =========================================================================
    // INTERNAL OVERRIDES
    // =========================================================================

    /// @dev Single-point pause check; every value-moving path in ERC7984 flows through _update.
    function _update(address from, address to, euint64 amount)
        internal
        virtual
        override
        returns (euint64 transferred)
    {
        if (_paused) revert ContractPaused();
        return super._update(from, to, amount);
    }
}
