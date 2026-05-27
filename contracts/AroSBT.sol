// SPDX-License-Identifier: BUSL-1.1
// Compatible with OpenZeppelin Contracts ^5.5.0
pragma solidity ^0.8.27;

import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IAccessManager} from "@openzeppelin/contracts/access/manager/IAccessManager.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";
import {ERC721Pausable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Pausable.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC5192} from "./interfaces/IERC5192.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   ARO Soul Bound Token (SBT) Identity Layer.
 * @dev     Report Any Vulnerabilities to security@aro.media.
 * @notice  Non-transferable identity token gating access to the ARO ecosystem.
 *          Implements ERC-5192 (Minimal Soulbound) on top of ERC-721.
 *          Each address may hold at most one SBT. The token acts as a digital
 *          passport for the private club (Reg 506b) membership.
 */
contract AroSBT is ERC721, ERC721Enumerable, ERC721URIStorage, ERC721Pausable, AccessManaged, EIP712, IERC5192 {

    // =========================================================================
    // TYPES
    // =========================================================================

    /// @notice A mint-approval voucher issued by an off-chain approver.
    /// @dev Signed by an account holding APPROVER_ROLE in the AccessManager.
    ///      The candidate submits it to {mintWithApproval} to mint their own
    ///      SBT. `metadataURI` is part of the signed payload so the approver
    ///      controls the profile metadata. `nonce` makes each voucher unique;
    ///      the EIP-712 digest is recorded in {usedApprovals} to block replay.
    struct MintApproval {
        address candidate;
        uint256 tier;
        bytes32 kycHash;
        bytes32 nominationId;
        string metadataURI;
        uint64 deadline;
        bytes32 nonce;
    }

    /// @notice On-chain member data stored per SBT
    /// @dev `tier` is an opaque identifier whose meaning is defined off-chain
    ///      in the admin backend, not an on-chain enum. No on-chain logic
    ///      branches on tier, so tiers can be created, renamed, reordered, or
    ///      retired entirely off-chain with no contract redeployment. Tier 0
    ///      is the conventional default ("standard").
    struct MemberData {
        uint256 memberId;
        uint256 issuanceDate;
        uint256 tier;
        bytes32 kycHash;
    }

    // =========================================================================
    // STATE
    // =========================================================================

    /// @notice Auto-incrementing member ID counter
    uint256 private _nextMemberId;

    /// @notice Token ID counter
    uint256 private _nextTokenId;

    /// @notice Mapping from token ID to member data
    mapping(uint256 => MemberData) private _memberData;

    /// @notice Mapping from address to token ID (for one-per-address lookup)
    mapping(address => uint256) private _addressToTokenId;

    /// @notice Mapping to track which addresses hold an SBT
    mapping(address => bool) private _hasSBT;

    /// @notice AccessManager role permitted to sign mint-approval vouchers.
    /// @dev MUST match AroMediaAccessManager.ROLE_MINTER (role id 4). Whoever
    ///      can mint directly can also authorize a candidate-triggered mint.
    uint64 public constant APPROVER_ROLE = 4;

    /// @notice EIP-712 typehash for a {MintApproval} voucher.
    bytes32 private constant MINT_APPROVAL_TYPEHASH = keccak256(
        "MintApproval(address candidate,uint256 tier,bytes32 kycHash,bytes32 nominationId,string metadataURI,uint64 deadline,bytes32 nonce)"
    );

    /// @notice Consumed approval voucher digests, keyed by EIP-712 digest.
    mapping(bytes32 => bool) public usedApprovals;

    // =========================================================================
    // EVENTS
    // =========================================================================

    /// @notice Emitted when a new member is admitted to the ecosystem
    event MemberAdmitted(
        address indexed member,
        uint256 indexed tokenId,
        uint256 memberId,
        uint256 tier,
        bytes32 kycHash
    );

    /// @notice Emitted when a member's SBT is revoked
    event MemberRevoked(
        address indexed member,
        uint256 indexed tokenId,
        uint256 memberId
    );

    /// @notice Emitted when a member's tier is updated
    event TierUpdated(
        address indexed member,
        uint256 indexed tokenId,
        uint256 oldTier,
        uint256 newTier
    );

    /// @notice Emitted when a candidate consumes an approval voucher to mint
    event MintApprovalConsumed(
        address indexed candidate,
        bytes32 indexed approvalDigest,
        address indexed approver,
        bytes32 nominationId
    );

    // =========================================================================
    // ERRORS
    // =========================================================================

    /// @notice Thrown when attempting to mint a second SBT to an address
    error AlreadyHasSBT(address account);

    /// @notice Thrown when attempting to transfer a soulbound token
    error SoulboundTransferBlocked();

    /// @notice Thrown when querying member data for an address without an SBT
    error NoSBT(address account);

    /// @notice Thrown when an approval voucher is past its deadline
    error ApprovalExpired(uint64 deadline);

    /// @notice Thrown when the voucher candidate does not match the caller
    error ApprovalCandidateMismatch(address expected, address caller);

    /// @notice Thrown when an approval voucher has already been consumed
    error ApprovalAlreadyUsed(bytes32 approvalDigest);

    /// @notice Thrown when the voucher signer does not hold APPROVER_ROLE
    error ApprovalSignerNotApprover(address signer);

    // =========================================================================
    // CONSTRUCTOR
    // =========================================================================

    constructor(address initialAuthority)
        ERC721("AroSBT", "AROSBT")
        AccessManaged(initialAuthority)
        EIP712("AroSBT", "1")
    {}

    // =========================================================================
    // MINTING
    // =========================================================================

    /**
     * @notice Mint an SBT to a new ecosystem member
     * @param to The address receiving the SBT
     * @param kycHash Hash of the member's KYC/KYB documentation
     * @param metadataURI IPFS URI for off-chain profile metadata
     * @param tier Initial membership tier (opaque, off-chain-defined)
     * @return tokenId The minted token ID
     * @dev Only callable by ROLE_MINTER via AccessManager.
     *      Each address may hold at most one SBT.
     */
    function mint(
        address to,
        bytes32 kycHash,
        string memory metadataURI,
        uint256 tier
    ) public restricted returns (uint256) {
        return _mintSBT(to, kycHash, metadataURI, tier);
    }

    /**
     * @notice Convenience mint with default tier 0
     * @param to The address receiving the SBT
     * @param kycHash Hash of KYC/KYB documentation
     * @param metadataURI IPFS URI for profile metadata
     * @return tokenId The minted token ID
     */
    function mint(
        address to,
        bytes32 kycHash,
        string memory metadataURI
    ) public restricted returns (uint256) {
        return _mintSBT(to, kycHash, metadataURI, 0);
    }

    /**
     * @dev Internal mint implementation shared by both public overloads
     */
    function _mintSBT(
        address to,
        bytes32 kycHash,
        string memory metadataURI,
        uint256 tier
    ) internal returns (uint256) {
        if (_hasSBT[to]) revert AlreadyHasSBT(to);

        uint256 tokenId = _nextTokenId++;
        uint256 memberId = _nextMemberId++;

        _memberData[tokenId] = MemberData({
            memberId: memberId,
            issuanceDate: block.timestamp,
            tier: tier,
            kycHash: kycHash
        });

        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);

        _hasSBT[to] = true;
        _addressToTokenId[to] = tokenId;

        emit MemberAdmitted(to, tokenId, memberId, tier, kycHash);
        emit Locked(tokenId);

        return tokenId;
    }

    /**
     * @notice Mint your own SBT using an approval voucher signed by an approver.
     * @param approval The EIP-712 mint-approval voucher.
     * @param signature The approver's signature over `approval`.
     * @return tokenId The minted token ID.
     * @dev Candidate-triggered: `msg.sender` is the candidate (pays gas, proves
     *      address control), and the gate is the voucher signature rather than
     *      an AccessManager `restricted` check on the caller. The voucher signer
     *      must hold APPROVER_ROLE in the AccessManager. The voucher is
     *      single-use: its EIP-712 digest is recorded in {usedApprovals}.
     *      `_mintSBT` still enforces one-SBT-per-address.
     */
    function mintWithApproval(MintApproval calldata approval, bytes calldata signature)
        external
        returns (uint256)
    {
        if (block.timestamp > approval.deadline) revert ApprovalExpired(approval.deadline);
        if (approval.candidate != msg.sender) {
            revert ApprovalCandidateMismatch(approval.candidate, msg.sender);
        }

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    MINT_APPROVAL_TYPEHASH,
                    approval.candidate,
                    approval.tier,
                    approval.kycHash,
                    approval.nominationId,
                    keccak256(bytes(approval.metadataURI)),
                    approval.deadline,
                    approval.nonce
                )
            )
        );

        if (usedApprovals[digest]) revert ApprovalAlreadyUsed(digest);

        address signer = ECDSA.recover(digest, signature);
        (bool isApprover, ) = IAccessManager(authority()).hasRole(APPROVER_ROLE, signer);
        if (!isApprover) revert ApprovalSignerNotApprover(signer);

        usedApprovals[digest] = true;
        emit MintApprovalConsumed(msg.sender, digest, signer, approval.nominationId);

        return _mintSBT(msg.sender, approval.kycHash, approval.metadataURI, approval.tier);
    }

    // =========================================================================
    // REVOCATION
    // =========================================================================

    /**
     * @notice Revoke a member's SBT, removing them from the ecosystem
     * @param tokenId The SBT token ID to revoke
     * @dev Only callable by authorized roles via AccessManager.
     *      Burns the token and clears member tracking state.
     */
    function revoke(uint256 tokenId) public restricted {
        address member = ownerOf(tokenId);
        uint256 memberId = _memberData[tokenId].memberId;

        _hasSBT[member] = false;
        delete _addressToTokenId[member];
        delete _memberData[tokenId];

        _burn(tokenId);

        emit MemberRevoked(member, tokenId, memberId);
    }

    // =========================================================================
    // TIER MANAGEMENT
    // =========================================================================

    /**
     * @notice Update a member's tier
     * @param tokenId The SBT token ID
     * @param newTier The new tier to assign (opaque, off-chain-defined)
     */
    function setTier(uint256 tokenId, uint256 newTier) public restricted {
        _requireOwned(tokenId);
        uint256 oldTier = _memberData[tokenId].tier;
        _memberData[tokenId].tier = newTier;
        emit TierUpdated(ownerOf(tokenId), tokenId, oldTier, newTier);
    }

    /**
     * @notice Update a member's KYC hash (e.g., after re-verification)
     * @param tokenId The SBT token ID
     * @param newKycHash The new KYC documentation hash
     */
    function updateKycHash(uint256 tokenId, bytes32 newKycHash) public restricted {
        _requireOwned(tokenId);
        _memberData[tokenId].kycHash = newKycHash;
    }

    // =========================================================================
    // PAUSABLE
    // =========================================================================

    function pause() public restricted {
        _pause();
    }

    function unpause() public restricted {
        _unpause();
    }

    // =========================================================================
    // VIEWS
    // =========================================================================

    /**
     * @notice Check if an address holds a valid SBT
     * @param account The address to check
     * @return True if the address has an SBT
     */
    function hasSBT(address account) public view returns (bool) {
        return _hasSBT[account];
    }

    /**
     * @notice Get the token ID for an address
     * @param account The member address
     * @return The token ID held by the address
     */
    function tokenOfMember(address account) public view returns (uint256) {
        if (!_hasSBT[account]) revert NoSBT(account);
        return _addressToTokenId[account];
    }

    /**
     * @notice Get on-chain member data for an address
     * @param account The member address
     * @return data The member's on-chain data
     */
    function getMemberData(address account) public view returns (MemberData memory data) {
        if (!_hasSBT[account]) revert NoSBT(account);
        return _memberData[_addressToTokenId[account]];
    }

    /**
     * @notice Get on-chain member data by token ID
     * @param tokenId The SBT token ID
     * @return data The member's on-chain data
     */
    function getMemberDataByToken(uint256 tokenId) public view returns (MemberData memory data) {
        _requireOwned(tokenId);
        return _memberData[tokenId];
    }

    /**
     * @notice Get total number of members ever admitted (including revoked)
     * @return The total member count
     */
    function totalMembersAdmitted() public view returns (uint256) {
        return _nextMemberId;
    }

    // =========================================================================
    // ERC-5192 SOULBOUND
    // =========================================================================

    /**
     * @notice Returns the locking status of a token. Always true for SBTs.
     * @param tokenId The token ID to query
     * @return True (all tokens are permanently locked)
     */
    function locked(uint256 tokenId) external view override returns (bool) {
        _requireOwned(tokenId);
        return true;
    }

    // =========================================================================
    // TRANSFER BLOCKING (SOULBOUND ENFORCEMENT)
    // =========================================================================

    /**
     * @dev Override _update to block all transfers. Only mint (from=0) and
     *      burn (to=0) are permitted.
     */
    function _update(address to, uint256 tokenId, address auth)
        internal
        override(ERC721, ERC721Enumerable, ERC721Pausable)
        returns (address)
    {
        address from = _ownerOf(tokenId);

        // Allow mint (from == 0) and burn (to == 0), block transfers
        if (from != address(0) && to != address(0)) {
            revert SoulboundTransferBlocked();
        }

        return super._update(to, tokenId, auth);
    }

    // =========================================================================
    // OVERRIDES REQUIRED BY SOLIDITY
    // =========================================================================

    function _increaseBalance(address account, uint128 value)
        internal
        override(ERC721, ERC721Enumerable)
    {
        super._increaseBalance(account, value);
    }

    function tokenURI(uint256 tokenId)
        public
        view
        override(ERC721, ERC721URIStorage)
        returns (string memory)
    {
        return super.tokenURI(tokenId);
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC721, ERC721Enumerable, ERC721URIStorage)
        returns (bool)
    {
        return interfaceId == type(IERC5192).interfaceId || super.supportsInterface(interfaceId);
    }
}
