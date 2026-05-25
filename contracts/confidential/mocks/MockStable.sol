// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @custom:security-contact security@aro.media
/**
 * @author  Aro Media Dev Lab.
 * @title   MockStable.
 * @notice  Six-decimal ERC-20 used as USDC / USDT stand-in for tests of the Aro
 *          Confidential Payment rail. Anyone can mint to themselves; not for production.
 */
contract MockStable is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    /// @notice Anyone can mint; test-only.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
