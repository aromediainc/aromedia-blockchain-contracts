// SPDX-License-Identifier: BUSL-1.1
// Compatible with OpenZeppelin Contracts ^5.5.0,
// OpenZeppelin Confidential Contracts ^0.3.0,
// @fhevm/solidity ^0.7.0 (Zama Protocol).
pragma solidity ^0.8.27;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaSepoliaConfig} from "./ZamaSepoliaConfig.sol";

import {cAROUSD} from "./cAROUSD.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   Aro Liquidity Commitment (mint and redeem venue for cAROUSD).
 * @dev     Report Any Vulnerabilities to security@aro.media.
 * @notice  Mint and redeem venue for {cAROUSD} against liquid USDC and USDT, the canonical
 *          on-ramp and off-ramp of the Aro Confidential Payment rail. Also the source of
 *          the 1:1 reserve commitment that Aro EXC prices against.
 *
 *          Deposit flow (mint cAROUSD):
 *            1. Depositor approves this contract for `amount` of the chosen stable.
 *            2. Depositor calls {commitDeposit}; the stable is transferred in, fee skimmed,
 *               and the net amount is bridged into encrypted form and minted via
 *               {cAROUSD-confidentialMintTrivial} to the recipient's confidential balance.
 *
 *          Redeem flow (burn cAROUSD, pay out stable):
 *            1. Redeemer authorizes this contract via {cAROUSD-setOperator}.
 *            2. Redeemer calls {requestRedeem} with an external encrypted amount + proof.
 *               The contract burns via {cAROUSD-confidentialBurnFrom}, persists the
 *               returned ciphertext handle, requests public decryption via
 *               {cAROUSD-requestDiscloseEncryptedAmount}, and records a pending redemption.
 *            3. Off-chain, the Zama Threshold KMS produces a verified cleartext and a
 *               decryption proof.
 *            4. A {AroMediaAccessManager} ROLE_OPERATOR finalizes via {finalizeRedeem},
 *               which checks the decryption proof on-chain via `FHE.checkSignatures`,
 *               applies the redemption fee, and transfers the stable to the redeemer.
 *
 *          Why two phases on redeem: the FHE coprocessor produces public decryptions
 *          asynchronously, so the stable payout cannot settle in the same transaction as
 *          the burn. Until {finalizeRedeem} runs, the burn is final but the stable still
 *          sits in this contract; the reserve invariant therefore holds at all times.
 *
 *          Reserve invariant: the encrypted total supply of cAROUSD equals the cleartext
 *          sum of supported stable balances held by this contract, less the in-flight
 *          redeem queue. Attested off-chain by Treasury per the memo cadence.
 *
 *          Roles (per {AroMediaAccessManager}):
 *            - setStableAllowed                             -> ROLE_TREASURY_CONTROLLER (2)
 *            - setDepositFeeBps / setRedeemFeeBps           -> ROLE_TREASURY_CONTROLLER (2)
 *            - setFeeSink                                   -> ROLE_TREASURY_CONTROLLER (2)
 *            - finalizeRedeem                               -> ROLE_OPERATOR (7)
 *            - sweep                                        -> ROLE_TREASURY_CONTROLLER (2)
 *
 *          cAROUSD itself must grant this contract ROLE_MINTER so that {commitDeposit} can
 *          call {cAROUSD-confidentialMintTrivial}.
 */
contract AroLiquidityCommitment is AccessManaged, ZamaSepoliaConfig {
    using SafeERC20 for IERC20;

    /// @notice The cAROUSD token this venue mints and burns.
    cAROUSD public immutable AROUSD;

    /// @notice Basis-point denominator for fees (10_000 = 100.00%).
    uint256 public constant FEE_BPS_DENOMINATOR = 10_000;

    /// @notice Hard cap on either fee so a misconfigured role cannot levy a punitive spread.
    uint256 public constant MAX_FEE_BPS = 200; // 2.00%

    /// @notice Stable -> allowlisted flag. Only allowlisted stables can be deposited or redeemed.
    mapping(address stable => bool) public stableAllowed;

    /// @notice Stable -> in-flight redeem liability denominated in the stable's cleartext units.
    ///         Lets reserve attestations net the queue out of free reserves.
    mapping(address stable => uint256) public pendingRedeemLiability;

    /// @notice Per-transfer deposit fee in basis points. Default 0.
    uint16 public depositFeeBps;

    /// @notice Per-transfer redeem fee in basis points. Default 0.
    uint16 public redeemFeeBps;

    /// @notice Recipient of collected deposit and redeem fees. Treasury by default.
    address public feeSink;

    /// @notice Maximum time a redeem can remain pending before the redeemer can cancel.
    uint256 public constant REDEEM_DEADLINE = 7 days;

    struct PendingRedeem {
        address redeemer;
        address stable;
        euint64 burnedHandle;
        uint64 maxStableOut;
        uint64 settledAmount;
        uint256 requestedAt;
        bool finalized;
        bool cancelled;
    }

    /// @notice Monotonic redeem id; assigned at request, consumed at finalize.
    uint256 public nextRedeemId;

    /// @notice Pending redeems keyed by id.
    mapping(uint256 id => PendingRedeem) public pendingRedeems;

    // =========================================================================
    // EVENTS
    // =========================================================================

    event StableAllowed(address indexed stable, bool allowed);
    event DepositFeeUpdated(uint16 oldBps, uint16 newBps);
    event RedeemFeeUpdated(uint16 oldBps, uint16 newBps);
    event FeeSinkUpdated(address indexed oldSink, address indexed newSink);

    event DepositCommitted(
        address indexed depositor,
        address indexed recipient,
        address indexed stable,
        uint256 grossAmount,
        uint256 feeAmount,
        uint256 netAmount
    );

    event RedeemRequested(
        uint256 indexed redeemId,
        address indexed redeemer,
        address indexed stable,
        uint64 maxStableOut,
        euint64 burnedHandle
    );

    event RedeemFinalized(
        uint256 indexed redeemId,
        address indexed redeemer,
        address indexed stable,
        uint64 cleartextBurned,
        uint256 feeAmount,
        uint256 netPaid
    );

    event RedeemCancelledByRedeemer(uint256 indexed redeemId, address indexed redeemer, address indexed stable, uint64 maxStableOut);

    event Swept(address indexed stable, address indexed to, uint256 amount);

    // =========================================================================
    // ERRORS
    // =========================================================================

    error StableNotAllowed(address stable);
    error AmountZero();
    error AmountTooLarge();
    error FeeTooHigh(uint16 bps);
    error InvalidFeeSink();
    error InvalidStableAddress();
    error PayoutExceedsMaxStableOut(uint64 cleartext, uint64 cap);
    error RedeemAlreadyFinalized(uint256 redeemId);
    error RedeemUnknown(uint256 redeemId);
    error InsufficientReserves(address stable, uint256 needed, uint256 have);
    error RedeemNotExpired(uint256 redeemId, uint256 expiresAt);
    error RedeemCancelled(uint256 redeemId);

    // =========================================================================
    // CONSTRUCTOR
    // =========================================================================

    /// @param initialAuthority Address of the deployed {AroMediaAccessManager}.
    /// @param arousd          Address of the deployed {cAROUSD}.
    /// @param feeSink_        Initial fee sink (typically Treasury).
    constructor(address initialAuthority, cAROUSD arousd, address feeSink_) AccessManaged(initialAuthority) {
        if (feeSink_ == address(0)) revert InvalidFeeSink();
        AROUSD = arousd;
        feeSink = feeSink_;
        emit FeeSinkUpdated(address(0), feeSink_);
    }

    // =========================================================================
    // ADMIN (ROLE_TREASURY_CONTROLLER)
    // =========================================================================

    /// @notice Allow or disallow a stable for deposit and redeem.
    function setStableAllowed(address stable, bool allowed) external restricted {
        if (stable == address(0)) revert InvalidStableAddress();
        stableAllowed[stable] = allowed;
        emit StableAllowed(stable, allowed);
    }

    /// @notice Set the deposit fee in basis points. Capped at {MAX_FEE_BPS}.
    function setDepositFeeBps(uint16 bps) external restricted {
        if (bps > MAX_FEE_BPS) revert FeeTooHigh(bps);
        emit DepositFeeUpdated(depositFeeBps, bps);
        depositFeeBps = bps;
    }

    /// @notice Set the redeem fee in basis points. Capped at {MAX_FEE_BPS}.
    function setRedeemFeeBps(uint16 bps) external restricted {
        if (bps > MAX_FEE_BPS) revert FeeTooHigh(bps);
        emit RedeemFeeUpdated(redeemFeeBps, bps);
        redeemFeeBps = bps;
    }

    /// @notice Set the recipient of collected fees.
    function setFeeSink(address newSink) external restricted {
        if (newSink == address(0)) revert InvalidFeeSink();
        emit FeeSinkUpdated(feeSink, newSink);
        feeSink = newSink;
    }

    // =========================================================================
    // DEPOSIT (MINT cAROUSD)
    // =========================================================================

    /**
     * @notice Deposit `amount` of `stable` and receive an equivalent encrypted cAROUSD balance.
     * @param recipient Address to receive the encrypted cAROUSD; can be the caller or a
     *                  freshly generated ephemeral wallet per the memo's delivery patterns.
     * @param stable    USDC or USDT (must be allowlisted).
     * @param amount    Cleartext amount of `stable` (6 decimals match cAROUSD 1:1).
     * @return netAmount The net amount minted to the recipient (cleartext), after fee.
     *
     * @dev The stable-to-cAROUSD conversion is 1:1 at par; both sides are 6 decimals. The
     *      deposit amount is necessarily public at the value layer because ERC-20 transfers
     *      are visible on chain. Confidentiality begins the moment cAROUSD enters the
     *      recipient's encrypted balance, including any subsequent transfer to an ephemeral
     *      wallet via the dApp or the multisig.
     *
     * @dev The cleartext-to-encrypted bridge runs inside {cAROUSD-confidentialMintTrivial}
     *      using `FHE.asEuint64`, which is gas-cheap (no input proof required) because the
     *      value is known to the contract and a known value mints to a known recipient.
     *      There is no privacy lost here that wasn't already lost by the public ERC-20 leg.
     */
    function commitDeposit(address recipient, address stable, uint256 amount)
        external
        returns (uint256 netAmount)
    {
        if (!stableAllowed[stable]) revert StableNotAllowed(stable);
        if (amount == 0) revert AmountZero();
        if (amount > type(uint64).max) revert AmountTooLarge();

        uint256 feeAmount = (amount * depositFeeBps) / FEE_BPS_DENOMINATOR;
        netAmount = amount - feeAmount;

        IERC20(stable).safeTransferFrom(msg.sender, address(this), amount);
        if (feeAmount > 0) IERC20(stable).safeTransfer(feeSink, feeAmount);

        // Bridge the cleartext net amount into an encrypted balance on cAROUSD. The mint
        // entrypoint requires ROLE_MINTER on this contract (granted via the
        // AroMediaAccessManager). The deposit amount was already public at the value layer
        // (clear ERC-20 transferFrom); confidentiality begins from the encrypted balance.
        AROUSD.confidentialMintTrivial(recipient, uint64(netAmount));

        emit DepositCommitted(msg.sender, recipient, stable, amount, feeAmount, netAmount);
    }

    // =========================================================================
    // REDEEM (BURN cAROUSD)
    // =========================================================================

    /**
     * @notice Request to burn an encrypted cAROUSD amount and queue a payout in `stable`.
     * @param  stable          Stable to pay out; must be allowlisted.
     * @param  maxStableOut    Cap on the cleartext stable amount the caller will accept,
     *                         denominated in `stable` units. Protects against a finalized
     *                         decryption that exceeds expectations (e.g. arithmetic error
     *                         at the wallet that produced the externally-encrypted amount).
     * @param  encryptedAmount Externally-encrypted cAROUSD amount to burn.
     * @param  inputProof      Proof that binds the caller to the externally-encrypted amount.
     * @return redeemId        Id used to finalize this request once decryption is available.
     *
     * @dev Caller must have authorized this contract as an operator on cAROUSD by calling
     *      {cAROUSD-setOperator} with a `until` window covering the time to finalization.
     */
    function requestRedeem(
        address stable,
        uint64 maxStableOut,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (uint256 redeemId) {
        if (!stableAllowed[stable]) revert StableNotAllowed(stable);
        if (maxStableOut == 0) revert AmountZero();

        euint64 burnedHandle = AROUSD.confidentialBurnFrom(msg.sender, encryptedAmount, inputProof);

        // Persist the burn handle so the decryption proof can be checked at finalize time.
        // `allowThis` makes the handle reusable across transactions for this contract.
        FHE.allowThis(burnedHandle);

        // Trigger public decryption via the canonical ERC-7984 disclosure path.
        AROUSD.requestDiscloseEncryptedAmount(burnedHandle);

        redeemId = ++nextRedeemId;
        pendingRedeems[redeemId] = PendingRedeem({
            redeemer: msg.sender,
            stable: stable,
            burnedHandle: burnedHandle,
            maxStableOut: maxStableOut,
            settledAmount: 0,
            requestedAt: block.timestamp,
            finalized: false,
            cancelled: false
        });

        pendingRedeemLiability[stable] += maxStableOut;
        emit RedeemRequested(redeemId, msg.sender, stable, maxStableOut, burnedHandle);
    }

    /**
     * @notice Finalize a pending redeem by attesting the cleartext burned amount with a KMS
     *         decryption proof, applying the redeem fee, and paying out the stable.
     *
     * @dev Restricted to ROLE_OPERATOR so the off-chain decryption pipeline (Zama relayer +
     *      KMS) has a controlled on-chain settlement caller. `FHE.checkSignatures` verifies
     *      the decryption was produced by the threshold KMS over the stored `burnedHandle`.
     *
     * @param redeemId        Id from {requestRedeem}.
     * @param cleartextBurned Cleartext result of decrypting the stored burn handle.
     * @param decryptionProof KMS signatures bundle over (handle, cleartext).
     */
    function finalizeRedeem(uint256 redeemId, uint64 cleartextBurned, bytes calldata decryptionProof)
        external
        restricted
    {
        PendingRedeem storage pr = pendingRedeems[redeemId];
        if (pr.redeemer == address(0)) revert RedeemUnknown(redeemId);
        if (pr.finalized) revert RedeemAlreadyFinalized(redeemId);
        if (pr.cancelled) revert RedeemCancelled(redeemId);
        if (cleartextBurned > pr.maxStableOut) revert PayoutExceedsMaxStableOut(cleartextBurned, pr.maxStableOut);

        // Verify the KMS decryption attestation over the stored burn handle.
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint64.unwrap(pr.burnedHandle);
        FHE.checkSignatures(handles, abi.encode(cleartextBurned), decryptionProof);

        uint256 feeAmount = (uint256(cleartextBurned) * redeemFeeBps) / FEE_BPS_DENOMINATOR;
        uint256 netPaid = uint256(cleartextBurned) - feeAmount;

        uint256 reserves = IERC20(pr.stable).balanceOf(address(this));
        if (reserves < uint256(cleartextBurned)) revert InsufficientReserves(pr.stable, cleartextBurned, reserves);

        pr.finalized = true;
        pr.settledAmount = cleartextBurned;
        pendingRedeemLiability[pr.stable] -= pr.maxStableOut;

        if (feeAmount > 0) IERC20(pr.stable).safeTransfer(feeSink, feeAmount);
        IERC20(pr.stable).safeTransfer(pr.redeemer, netPaid);

        emit RedeemFinalized(redeemId, pr.redeemer, pr.stable, cleartextBurned, feeAmount, netPaid);
    }

    /**
     * @notice Cancel an expired redeem and release the reserved liability. Only the
     *         original redeemer can cancel, and only after {REDEEM_DEADLINE} has elapsed
     *         without finalization. The cAROUSD was already burned at request time, so
     *         the redeemer loses the burned amount — this is a last resort to unblock
     *         the liability ledger when the KMS pipeline fails to produce a decryption.
     *         In practice the operator should finalize well before the deadline; this
     *         function exists so a stuck redeem cannot lock reserves indefinitely.
     */
    function cancelExpiredRedeem(uint256 redeemId) external {
        PendingRedeem storage pr = pendingRedeems[redeemId];
        if (pr.redeemer == address(0)) revert RedeemUnknown(redeemId);
        if (pr.finalized) revert RedeemAlreadyFinalized(redeemId);
        if (pr.cancelled) revert RedeemCancelled(redeemId);
        if (msg.sender != pr.redeemer) revert StableNotAllowed(pr.stable);
        uint256 expiresAt = pr.requestedAt + REDEEM_DEADLINE;
        if (block.timestamp < expiresAt) revert RedeemNotExpired(redeemId, expiresAt);

        pr.cancelled = true;
        pendingRedeemLiability[pr.stable] -= pr.maxStableOut;
        emit RedeemCancelledByRedeemer(redeemId, pr.redeemer, pr.stable, pr.maxStableOut);
    }

    // =========================================================================
    // RESERVE ATTESTATION HELPERS
    // =========================================================================

    /// @notice Free reserves of `stable` (balance minus in-flight redeem liability).
    function freeReserves(address stable) external view returns (uint256) {
        uint256 bal = IERC20(stable).balanceOf(address(this));
        uint256 pending = pendingRedeemLiability[stable];
        return bal > pending ? bal - pending : 0;
    }

    // =========================================================================
    // SWEEP (ROLE_TREASURY_CONTROLLER)
    // =========================================================================

    /**
     * @notice Recover stuck tokens that are not part of an active reserve or pending
     *         redemption. Restricted to ROLE_TREASURY_CONTROLLER under multisig governance.
     *
     * @dev Refuses to sweep a stable beyond the free reserve (= balance minus pending
     *      redeem liability). Cannot extract anything that is owed to a redeemer.
     */
    function sweep(address stable, address to, uint256 amount) external restricted {
        if (to == address(0)) revert InvalidFeeSink();
        uint256 bal = IERC20(stable).balanceOf(address(this));
        uint256 pending = pendingRedeemLiability[stable];
        uint256 free = bal > pending ? bal - pending : 0;
        if (amount > free) revert InsufficientReserves(stable, amount, free);
        IERC20(stable).safeTransfer(to, amount);
        emit Swept(stable, to, amount);
    }

}
