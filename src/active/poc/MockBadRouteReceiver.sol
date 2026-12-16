// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import "../bridge/interfaces/IProgramReceiver.sol";

/// @dev Local PoC only: accepts onTokensMinted without pulling zTokens (buggy route receiver).
contract MockBadRouteReceiver is IProgramReceiver {
  function onTokensMinted(
    uint256,
    uint16,
    address,
    address,
    uint256
  ) external view override returns (bool accepted, address finalRouteReceiver) {
    // Intentionally does not transferFrom the factory — returns success anyway.
    return (true, address(this));
  }
}
