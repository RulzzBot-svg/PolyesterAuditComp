// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import "../account/interfaces/IFundingAccount.sol";
import "../account/interfaces/IUAssetReceiver.sol";
import "../account/interfaces/IZipperEndpoint.sol";

/// @dev Test-only app for local Hardhat invariant / PoC tests. Allowed under Immunefi rules
///      as a new file under src/active/poc/ that only the test deploys.
contract MockApp is IUAssetReceiver {
  IFundingAccount public immutable fundingAccount;

  bool public autoFreezeOnDeposit;
  bool public revertOnDeposit;
  bytes32 public lastDepositUAssetId;
  uint256 public lastDepositAmount;

  constructor(address fundingAccount_) {
    fundingAccount = IFundingAccount(fundingAccount_);
  }

  function setAutoFreezeOnDeposit(bool enabled) external {
    autoFreezeOnDeposit = enabled;
  }

  function setRevertOnDeposit(bool enabled) external {
    revertOnDeposit = enabled;
  }

  function depositForRequest(
    uint256,
    address account,
    bytes32 uAssetId,
    uint256 uAmount
  ) external returns (address finalRouteReceiver) {
    if (revertOnDeposit) revert("MockApp: forced revert");

    lastDepositUAssetId = uAssetId;
    lastDepositAmount = uAmount;

    if (autoFreezeOnDeposit && uAmount > 0) {
      fundingAccount.appFreeze(account, account, uAssetId, uAmount);
    }

    return address(this);
  }

  function freeze(address fromAccount, address toAccount, bytes32 uAssetId, uint256 uAmount) external {
    fundingAccount.appFreeze(fromAccount, toAccount, uAssetId, uAmount);
  }

  function unfreeze(address fromAccount, address toAccount, bytes32 uAssetId, uint256 uAmount) external {
    fundingAccount.appUnfreeze(fromAccount, toAccount, uAssetId, uAmount);
  }

  function withdrawToChain(address account, IZipperEndpoint.WithdrawRequest calldata request) external returns (uint256) {
    return fundingAccount.appWithdrawToChain(account, request);
  }
}
