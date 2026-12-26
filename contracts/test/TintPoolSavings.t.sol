// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {console} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {TintPool} from "../src/TintPool.sol";
import {TintPoolBase, TestToken} from "./TintPool.t.sol";
import {MockVault, ShortVault} from "./mocks/MockVault.sol";

/// @notice Private savings: cash into an ERC-4626 vault and back, from inside the
/// private balance. Every proof is real. The real vault is in TintPoolFork.t.sol.
contract TintPoolSavingsTest is TintPoolBase {
    TestToken usdg;
    MockVault vault;

    function setUp() public {
        usdg = new TestToken("USDG", 6);
        vault = new MockVault(usdg);
        _deploy(address(0)); // no Uniswap at all: savings must not need it
        vm.startPrank(owner);
        pool.configureAsset(address(usdg), true, 1_000e6, 10_000e6);
        pool.addSavingsVault(address(vault));
        pool.configureAsset(address(vault), true, 1_000e18, 10_000e18);
        vm.stopPrank();

        usdg.mint(alice, 1_000e6);
        vm.prank(alice);
        usdg.approve(address(pool), type(uint256).max);
        TintPool.ExtData memory ext = _ext(address(0), address(0), 0);
        TintPool.Proof memory dep =
            _prove(uint160(address(usdg)), 100e6, 0, _none(), _outs(Out(100e6, 0, 111)), ext);
        _send(dep, ext, alice); // leaves 0 (100 USDG), 1
    }

    function _save(uint256 amount, uint256 minOut, TintPool.SwapExt memory ext)
        internal
        returns (TintPool.SwapProof memory)
    {
        return _proveSwap(address(usdg), address(vault), amount, minOut, _ins(In(100e6, 111, 0)), 222, 333, ext);
    }

    function test_saveEarnAndTakeBack() public {
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p = _save(60e6, 60e18, ext);
        (uint256 shares, uint256 gasUsed) = _sendSwap(p, ext, relayer); // leaves 2 (40 USDG), 3 (shares)
        console.log("private save gas", gasUsed);
        assertEq(shares, 60e18);
        assertEq(usdg.balanceOf(address(pool)), 40e6);
        assertEq(vault.balanceOf(address(pool)), 60e18);
        assertEq(usdg.allowance(address(pool), address(vault)), 0);

        usdg.mint(address(vault), 6e6); // the vault earns 10%

        TintPool.SwapExt memory ext2 = _swapExt(0);
        TintPool.SwapProof memory back =
            _proveSwap(address(vault), address(usdg), shares, 65.9e6, _ins(In(shares, 333, 3)), 444, 555, ext2);
        (uint256 cash,) = _sendSwap(back, ext2, relayer);
        assertApproxEqAbs(cash, 66e6, 1);
        assertEq(vault.balanceOf(address(pool)), 0);
        assertEq(usdg.balanceOf(address(pool)), 40e6 + cash);
    }

    function test_relayerIsPaidButTintTakesNoFeeOnSavings() public {
        vm.prank(owner);
        pool.setSwapFee(makeAddr("treasury"), 100);
        TintPool.SwapExt memory ext = _swapExt(0);
        ext.relayer = relayer;
        ext.fee = 1e6;
        TintPool.SwapProof memory p = _save(60e6, 59e18, ext);
        (uint256 shares,) = _sendSwap(p, ext, relayer);
        assertEq(shares, 59e18);
        assertEq(usdg.balanceOf(relayer), 1e6);
        assertEq(usdg.balanceOf(makeAddr("treasury")), 0);
    }

    function test_rejectsTooFewShares() public {
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p = _save(60e6, 60e18 + 1, ext);
        vm.expectRevert(abi.encodeWithSelector(TintPool.TooLittleReceived.selector, 60e18, 60e18 + 1));
        pool.swap(p, ext);
    }

    /// The route is part of what the proof signs: nobody can turn savings into a trade.
    function test_rejectsChangedRoute() public {
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p = _save(60e6, 60e18, ext);
        ext.poolFee = 500;
        vm.expectRevert(); // the verifier itself reverts on a proof that doesn't fit
        pool.swap(p, ext);
    }

    function test_rejectsAVaultTheOwnerNeverAdded() public {
        MockVault other = new MockVault(usdg);
        vm.prank(owner);
        pool.configureAsset(address(other), true, 1_000e18, 10_000e18); // listed as a token, not as savings
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p =
            _proveSwap(address(usdg), address(other), 60e6, 1, _ins(In(100e6, 111, 0)), 222, 333, ext);
        vm.expectRevert(TintPool.NotASavingsVault.selector);
        pool.swap(p, ext);
    }

    function test_rejectsAVaultThatTakesTheWrongAmount() public {
        ShortVault short = new ShortVault(usdg);
        vm.startPrank(owner);
        pool.addSavingsVault(address(short));
        pool.configureAsset(address(short), true, 1_000e18, 10_000e18);
        vm.stopPrank();
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p =
            _proveSwap(address(usdg), address(short), 60e6, 1, _ins(In(100e6, 111, 0)), 222, 333, ext);
        vm.expectRevert(TintPool.VaultMismatch.selector);
        pool.swap(p, ext);
    }

    /// Unlisting a vault stops new savings; savings already there still come back.
    function test_unlistedVaultStillPaysBack() public {
        TintPool.SwapExt memory ext = _swapExt(0);
        TintPool.SwapProof memory p = _save(60e6, 60e18, ext);
        (uint256 shares,) = _sendSwap(p, ext, relayer);
        vm.prank(owner);
        pool.configureAsset(address(vault), false, 0, 0);

        TintPool.SwapProof memory more =
            _proveSwap(address(usdg), address(vault), 40e6, 1, _ins(In(40e6, 222, 2)), 4, 5, ext);
        vm.expectRevert(abi.encodeWithSelector(TintPool.AssetNotListed.selector, address(vault)));
        pool.swap(more, ext);

        TintPool.SwapProof memory back =
            _proveSwap(address(vault), address(usdg), shares, 59.9e6, _ins(In(shares, 333, 3)), 6, 7, ext);
        (uint256 cash,) = _sendSwap(back, ext, relayer);
        assertApproxEqAbs(cash, 60e6, 1);
    }

    function test_onlyOwnerAddsVaultsAndOnlyForListedCash() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        pool.addSavingsVault(address(vault));
        TestToken other = new TestToken("OTHER", 6);
        MockVault bad = new MockVault(other);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(TintPool.AssetNotListed.selector, address(other)));
        pool.addSavingsVault(address(bad));
    }
}
