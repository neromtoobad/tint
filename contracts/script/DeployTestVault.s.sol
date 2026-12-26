// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Script, console} from "forge-std/Script.sol";
import {TestUSDG} from "../src/testnet/TestUSDG.sol";
import {TestVault} from "../src/testnet/TestVault.sol";

/// @notice Testnet only: deploys TestVault over the TestUSDG in env USDG and adds
/// its address to deployments/<chainid>-seed.json.
contract DeployTestVault is Script {
    function run() external {
        vm.startBroadcast();
        TestVault vault = new TestVault(TestUSDG(vm.envAddress("USDG")));
        vm.stopBroadcast();
        vm.writeJson(
            string.concat("\"", vm.toString(address(vault)), "\""),
            string.concat("deployments/", vm.toString(block.chainid), "-seed.json"),
            ".vault"
        );
        console.log("vault", address(vault));
    }
}
