// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TestUSDG} from "./TestUSDG.sol";

/// @title TestVault
/// @notice Testnet only. Robinhood Chain testnet has no USDG savings vault, so
/// Tint's testnet deployment uses this stand-in: an ERC-4626 vault with
/// 18-decimal shares like Steakhouse USDG, that pays a fixed 4% a year by
/// minting test cash from the open TestUSDG faucet. It lends to nobody and has
/// no value and no owner.
contract TestVault is ERC4626 {
    uint256 public constant RATE_BPS = 400; // a year
    /// @dev TestUSDG.faucet's cap, so interest never needs a second call.
    uint256 internal constant MAX_INTEREST = 1_000e6;

    uint256 public accruedAt = block.timestamp;

    constructor(TestUSDG cash) ERC20("Tint Test Savings", "tSAVE") ERC4626(IERC20(address(cash))) {}

    /// @notice Interest since the last deposit or redeem, not minted yet.
    function pendingInterest() public view returns (uint256) {
        uint256 held = IERC20(asset()).balanceOf(address(this));
        return Math.min(held * RATE_BPS * (block.timestamp - accruedAt) / (10_000 * 365 days), MAX_INTEREST);
    }

    function totalAssets() public view override returns (uint256) {
        return IERC20(asset()).balanceOf(address(this)) + pendingInterest();
    }

    /// @notice Mints the interest owed. Runs before every deposit and redeem; anyone may call it.
    function accrue() public {
        uint256 interest = pendingInterest();
        accruedAt = block.timestamp;
        if (interest > 0) TestUSDG(asset()).faucet(interest);
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        accrue();
        super._deposit(caller, receiver, assets, shares);
    }

    function _withdraw(address caller, address receiver, address owner, uint256 assets, uint256 shares) internal override {
        accrue();
        super._withdraw(caller, receiver, owner, assets, shares);
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }
}
