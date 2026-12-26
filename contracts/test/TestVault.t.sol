// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestUSDG} from "../src/testnet/TestUSDG.sol";
import {TestVault} from "../src/testnet/TestVault.sol";

contract TestVaultTest is Test {
    TestUSDG cash;
    TestVault vault;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        cash = new TestUSDG();
        vault = new TestVault(cash);
        for (uint256 i; i < 2; i++) {
            address who = i == 0 ? alice : bob;
            cash.faucetTo(who, 10);
            vm.prank(who);
            cash.approve(address(vault), type(uint256).max);
        }
    }

    function _put(address who, uint256 amount) internal returns (uint256) {
        vm.prank(who);
        return vault.deposit(amount, who);
    }

    function _take(address who, uint256 shares) internal returns (uint256) {
        vm.prank(who);
        return vault.redeem(shares, who, who);
    }

    function test_sharesHave18DecimalsAndStartAtOneDollar() public {
        assertEq(vault.decimals(), 18);
        assertEq(_put(alice, 100e6), 100e18);
    }

    function test_paysFourPercentAYear() public {
        uint256 shares = _put(alice, 1_000e6);
        skip(365 days);
        assertApproxEqAbs(vault.convertToAssets(shares), 1_040e6, 2);
        assertApproxEqAbs(_take(alice, shares), 1_040e6, 2);
    }

    function test_laterSaverDoesNotShareEarlierInterest() public {
        uint256 a = _put(alice, 1_000e6);
        skip(365 days);
        uint256 b = _put(bob, 1_000e6);
        assertApproxEqAbs(_take(bob, b), 1_000e6, 2);
        assertApproxEqAbs(_take(alice, a), 1_040e6, 2);
    }

    /// Interest above the faucet's cap is not owed, so a long gap can't lock savings in.
    function test_longGapNeverBlocksRedeem() public {
        uint256 shares = _put(alice, 10_000e6);
        skip(100 * 365 days);
        assertApproxEqAbs(_take(alice, shares), 11_000e6, 2);
    }

    function testFuzz_nobodyTakesMoreThanTheyPutInTheSameBlock(uint96 first, uint96 amount) public {
        _put(alice, bound(first, 1, 10_000e6));
        skip(30 days);
        uint256 paid = bound(amount, 1, 10_000e6);
        assertLe(_take(bob, _put(bob, paid)), paid);
    }
}
