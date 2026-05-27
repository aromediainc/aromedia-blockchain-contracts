// SPDX-License-Identifier: BUSL-1.1
// Compatible with OpenZeppelin Contracts ^5.5.0
pragma solidity ^0.8.27;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {AroSBT} from "./AroSBT.sol";

/// @custom:security-contact security@aro.media
/// @custom:deprecated The on-chain nomination and vouching flow is being migrated off-chain. See notice below.
/**
 * @author  Aro Media Dev Lab.
 * @title   ARO Nomination and Vouching System.
 * @dev     Report Any Vulnerabilities to security@aro.media.
 * @notice  Manages the nomination and vouching process for prospective ARO ecosystem members.
 *          Existing SBT holders nominate candidates, other holders vouch for them,
 *          and once the configurable threshold is reached the candidate becomes eligible
 *          for admin review and SBT minting.
 *
 * @dev     DEPRECATED (2026-05-25 Engineering Sync): The nomination and vouching workflow is
 *          being moved to the admin backend (aromedia-admin-portal). An on-chain record of
 *          nominators and vouchers exposes the social graph of prospective members publicly,
 *          and anyone can mine that graph to identify or target candidates and vouchers. The
 *          AroSBT membership token remains on-chain because the membership outcome is what
 *          needs to be publicly verifiable; the *process* should not be.
 *
 *          New flow (off-chain):
 *            user submits details
 *              -> KYC via DIDit
 *              -> admin review in backend
 *              -> community vouching at app level (yes/no/abstain)
 *              -> threshold check
 *              -> mint AroSBT
 *
 *          Do not add features here. New consumers must use the admin backend API. This
 *          contract will be removed once the dapp and SDK consumers have migrated.
 */
contract AroNomination is AccessManaged {

    // =========================================================================
    // TYPES
    // =========================================================================

    /// @notice Status of a nomination
    enum NominationStatus {
        NONE,       // 0 - Not nominated
        PENDING,    // 1 - Nominated, awaiting vouches
        APPROVED,   // 2 - Reached threshold, eligible for admin review
        CLEARED     // 3 - Admin cleared/rejected the nomination
    }

    /// @notice Full nomination record for a candidate
    struct Nomination {
        address nominator;
        address[] vouchers;
        uint256 nominatedAt;
        NominationStatus status;
    }

    // =========================================================================
    // STATE
    // =========================================================================

    /// @notice Reference to the AroSBT contract for membership checks
    AroSBT public sbtContract;

    /// @notice Number of vouches required for a nomination to reach approval
    uint256 public threshold;

    /// @notice Mapping from candidate address to their nomination record
    mapping(address => Nomination) private _nominations;

    /// @notice Mapping to track if an address has already vouched for a candidate
    mapping(address => mapping(address => bool)) private _hasVouched;

    // =========================================================================
    // EVENTS
    // =========================================================================

    /// @notice Emitted when a candidate is nominated by an existing member
    event CandidateNominated(
        address indexed candidate,
        address indexed nominator,
        uint256 timestamp
    );

    /// @notice Emitted when an existing member vouches for a candidate
    event CandidateVouched(
        address indexed candidate,
        address indexed voucher,
        uint256 currentVouches,
        uint256 threshold
    );

    /// @notice Emitted when a candidate reaches the vouch threshold
    event CandidateApproved(
        address indexed candidate,
        uint256 totalVouches,
        uint256 timestamp
    );

    /// @notice Emitted when an admin clears a nomination
    event NominationCleared(
        address indexed candidate,
        address indexed clearedBy
    );

    /// @notice Emitted when the vouch threshold is updated
    event ThresholdUpdated(uint256 oldThreshold, uint256 newThreshold);

    /// @notice Emitted when the SBT contract reference is updated
    event SBTContractUpdated(address oldContract, address newContract);

    // =========================================================================
    // ERRORS
    // =========================================================================

    /// @notice Thrown when a non-SBT holder tries to nominate or vouch
    error CallerHasNoSBT();

    /// @notice Thrown when nominating someone who is already nominated
    error AlreadyNominated(address candidate);

    /// @notice Thrown when nominating someone who already has an SBT
    error CandidateAlreadyMember(address candidate);

    /// @notice Thrown when vouching for a non-nominated candidate
    error NotNominated(address candidate);

    /// @notice Thrown when an address tries to vouch twice for the same candidate
    error AlreadyVouched(address voucher, address candidate);

    /// @notice Thrown when the nominator tries to vouch for their own nominee
    error NominatorCannotVouch();

    /// @notice Thrown when setting threshold to zero
    error ThresholdCannotBeZero();

    /// @notice Thrown when nomination is not in PENDING status
    error NominationNotPending(address candidate);

    // =========================================================================
    // CONSTRUCTOR
    // =========================================================================

    /**
     * @param initialAuthority The AccessManager controlling this contract
     * @param _sbtContract The AroSBT contract address
     * @param _threshold Initial vouch threshold (e.g., 3)
     */
    constructor(
        address initialAuthority,
        address _sbtContract,
        uint256 _threshold
    ) AccessManaged(initialAuthority) {
        if (_threshold == 0) revert ThresholdCannotBeZero();
        sbtContract = AroSBT(_sbtContract);
        threshold = _threshold;
    }

    // =========================================================================
    // NOMINATION
    // =========================================================================

    /**
     * @notice Nominate a candidate for ARO ecosystem membership
     * @param candidate The address being nominated
     * @dev Caller must hold a valid SBT. Candidate must not already be
     *      nominated or hold an SBT. The nominator's vouch counts as the
     *      first vouch automatically.
     */
    function nominate(address candidate) external {
        if (!sbtContract.hasSBT(msg.sender)) revert CallerHasNoSBT();
        if (sbtContract.hasSBT(candidate)) revert CandidateAlreadyMember(candidate);
        if (_nominations[candidate].status == NominationStatus.PENDING ||
            _nominations[candidate].status == NominationStatus.APPROVED) {
            revert AlreadyNominated(candidate);
        }

        Nomination storage nom = _nominations[candidate];
        nom.nominator = msg.sender;
        nom.nominatedAt = block.timestamp;
        nom.status = NominationStatus.PENDING;
        delete nom.vouchers;

        // Nominator's vouch counts as the first vouch
        nom.vouchers.push(msg.sender);
        _hasVouched[msg.sender][candidate] = true;

        emit CandidateNominated(candidate, msg.sender, block.timestamp);
        emit CandidateVouched(candidate, msg.sender, 1, threshold);

        // Check if threshold == 1 (single vouch sufficient)
        if (threshold <= 1) {
            nom.status = NominationStatus.APPROVED;
            emit CandidateApproved(candidate, 1, block.timestamp);
        }
    }

    /**
     * @notice Vouch for a nominated candidate
     * @param candidate The nominated candidate address
     * @dev Caller must hold a valid SBT, must not be the original nominator,
     *      and must not have already vouched for this candidate.
     */
    function vouch(address candidate) external {
        if (!sbtContract.hasSBT(msg.sender)) revert CallerHasNoSBT();

        Nomination storage nom = _nominations[candidate];
        if (nom.status != NominationStatus.PENDING) revert NominationNotPending(candidate);
        if (msg.sender == nom.nominator) revert NominatorCannotVouch();
        if (_hasVouched[msg.sender][candidate]) revert AlreadyVouched(msg.sender, candidate);

        nom.vouchers.push(msg.sender);
        _hasVouched[msg.sender][candidate] = true;

        uint256 currentVouches = nom.vouchers.length;
        emit CandidateVouched(candidate, msg.sender, currentVouches, threshold);

        if (currentVouches >= threshold) {
            nom.status = NominationStatus.APPROVED;
            emit CandidateApproved(candidate, currentVouches, block.timestamp);
        }
    }

    // =========================================================================
    // ADMIN FUNCTIONS
    // =========================================================================

    /**
     * @notice Clear a nomination (admin reject or cleanup)
     * @param candidate The candidate whose nomination to clear
     * @dev Only callable by authorized roles via AccessManager.
     */
    function clearNomination(address candidate) public restricted {
        Nomination storage nom = _nominations[candidate];

        // Clear vouch tracking for all vouchers
        for (uint256 i = 0; i < nom.vouchers.length; i++) {
            _hasVouched[nom.vouchers[i]][candidate] = false;
        }

        nom.status = NominationStatus.CLEARED;
        delete nom.vouchers;

        emit NominationCleared(candidate, msg.sender);
    }

    /**
     * @notice Update the vouch threshold
     * @param newThreshold The new number of vouches required
     */
    function setThreshold(uint256 newThreshold) public restricted {
        if (newThreshold == 0) revert ThresholdCannotBeZero();
        uint256 oldThreshold = threshold;
        threshold = newThreshold;
        emit ThresholdUpdated(oldThreshold, newThreshold);
    }

    /**
     * @notice Update the SBT contract reference
     * @param newSBTContract The new AroSBT contract address
     */
    function setSBTContract(address newSBTContract) public restricted {
        address oldContract = address(sbtContract);
        sbtContract = AroSBT(newSBTContract);
        emit SBTContractUpdated(oldContract, newSBTContract);
    }

    // =========================================================================
    // VIEWS
    // =========================================================================

    /**
     * @notice Get the nomination status for a candidate
     * @param candidate The candidate address
     * @return The nomination status
     */
    function getNominationStatus(address candidate) public view returns (NominationStatus) {
        return _nominations[candidate].status;
    }

    /**
     * @notice Check if an address has been nominated (PENDING or APPROVED)
     * @param candidate The candidate address
     * @return True if the candidate has an active nomination
     */
    function isNominated(address candidate) public view returns (bool) {
        NominationStatus status = _nominations[candidate].status;
        return status == NominationStatus.PENDING || status == NominationStatus.APPROVED;
    }

    /**
     * @notice Get the number of vouches a candidate has received
     * @param candidate The candidate address
     * @return The number of vouches
     */
    function getNominationCount(address candidate) public view returns (uint256) {
        return _nominations[candidate].vouchers.length;
    }

    /**
     * @notice Get the list of vouchers for a candidate
     * @param candidate The candidate address
     * @return Array of voucher addresses
     */
    function getVouchers(address candidate) public view returns (address[] memory) {
        return _nominations[candidate].vouchers;
    }

    /**
     * @notice Get the nominator for a candidate
     * @param candidate The candidate address
     * @return The nominator's address
     */
    function getNominator(address candidate) public view returns (address) {
        return _nominations[candidate].nominator;
    }

    /**
     * @notice Get the full nomination record for a candidate
     * @param candidate The candidate address
     * @return nominator The nominator's address
     * @return vouchers Array of voucher addresses
     * @return nominatedAt Timestamp of nomination
     * @return status Current nomination status
     */
    function getNomination(address candidate)
        public
        view
        returns (
            address nominator,
            address[] memory vouchers,
            uint256 nominatedAt,
            NominationStatus status
        )
    {
        Nomination storage nom = _nominations[candidate];
        return (nom.nominator, nom.vouchers, nom.nominatedAt, nom.status);
    }

    /**
     * @notice Check if an address has vouched for a candidate
     * @param voucher The voucher address
     * @param candidate The candidate address
     * @return True if the voucher has vouched for the candidate
     */
    function hasVouched(address voucher, address candidate) public view returns (bool) {
        return _hasVouched[voucher][candidate];
    }
}
