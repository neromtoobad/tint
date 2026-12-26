// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice An ordinary ERC-4626 vault with 18-decimal shares over 6-decimal cash,
/// like the Steakhouse USDG vault. Minting cash into it is interest.
contract MockVault is ERC4626 {
    constructor(IERC20 cash) ERC20("Savings", "sUSD") ERC4626(cash) {}

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }
}

/// @notice A vault that takes less cash than it was told to.
contract ShortVault is MockVault {
    constructor(IERC20 cash) MockVault(cash) {}

    function deposit(uint256 assets, address receiver) public override returns (uint256) {
        return super.deposit(assets - 1, receiver);
    }
}
