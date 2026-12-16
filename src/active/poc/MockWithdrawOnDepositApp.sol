// SPDX-License-Identifier: MIT
pragma solidity 0.8.22;

import "../account/interfaces/IFundingAccount.sol";
import "../account/interfaces/IUAssetReceiver.sol";
import "../account/interfaces/IZipperEndpoint.sol";

/// @dev Local PoC app: on a routed deposit, tries to start a chain withdrawal for the same
///      account inside the credit callback. Used to check one withdrawal cannot debit twice.
contract MockWithdrawOnDepositApp is IUAssetReceiver {
  IFundingAccount public immutable fundingAccount;
  IZipperEndpoint.WithdrawRequest private pending;
  bool public armed;
  bool public lastWithdrawSucceeded;

  constructor(address fundingAccount_) {
    fundingAccount = IFundingAccount(fundingAccount_);
  }

  function arm(IZipperEndpoint.WithdrawRequest calldata request) external {
    pending = request;
    armed = true;
  }

  function depositForRequest(uint256, address account, bytes32, uint256) external returns (address) {
    if (armed) {
      try fundingAccount.appWithdrawToChain(account, pending) {
        lastWithdrawSucceeded = true;
      } catch {
        lastWithdrawSucceeded = false;
      }
    }
    return address(this);
  }

  function withdrawToChain(address account, IZipperEndpoint.WithdrawRequest calldata request) external returns (uint256) {
    return fundingAccount.appWithdrawToChain(account, request);
  }
}
