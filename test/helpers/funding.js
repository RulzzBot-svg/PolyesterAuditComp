// Shared helpers for FundingAccount / GuardRegistry local tests.
// Keep CommonJS — this repo pins Hardhat 2.x and does not use "type": "module".
const { ethers } = require('hardhat');
const { send } = require('../../scripts/deploy_local');

const GUARD_TYPES = {
  Approval: [
    { name: 'account', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selector', type: 'bytes4' },
    { name: 'paramsHash', type: 'bytes32' },
    { name: 'nonceSpace', type: 'uint192' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

/** Semantic selectors used by FundingAccount (not the full Solidity selectors with Approval). */
const SEMANTIC = {
  setExternalDestinationAllowlistRequired: ethers.id('setExternalDestinationAllowlistRequired(bool)').slice(0, 10),
  setInternalAccountAllowlistRequired: ethers.id('setInternalAccountAllowlistRequired(bool)').slice(0, 10),
  addAllowedExternalDestinations: ethers.id('addAllowedExternalDestinations(uint16,bytes[])').slice(0, 10),
  removeAllowedExternalDestinations: ethers.id('removeAllowedExternalDestinations(uint16,bytes[])').slice(0, 10),
  addAllowedInternalAccounts: ethers.id('addAllowedInternalAccounts(address[])').slice(0, 10),
  removeAllowedInternalAccounts: ethers.id('removeAllowedInternalAccounts(address[])').slice(0, 10),
};

const emptyApproval = () => ({
  nonceSpace: 0,
  deadline: 0,
  signature: '0x',
});

const guardDomain = async (guardRegistry) => {
  const { chainId } = await ethers.provider.getNetwork();
  return {
    name: 'GuardRegistry',
    version: '1',
    chainId,
    verifyingContract: guardRegistry.target,
  };
};

/**
 * Sign a GuardRegistry Approval for FundingAccount-protected actions.
 * `selector` must be the semantic selector FundingAccount passes to consumeApproval.
 */
const signGuardApproval = async ({
  signer,
  account,
  fundingAccount,
  guardRegistry,
  selector,
  paramsHash,
  nonceSpace = 0n,
  deadlineSeconds = 3600,
}) => {
  const nonce = await guardRegistry.nonceOf(account, nonceSpace);
  const { timestamp } = await ethers.provider.getBlock('latest');
  const deadline = BigInt(timestamp) + BigInt(deadlineSeconds);
  const value = {
    account,
    target: fundingAccount.target,
    selector,
    paramsHash,
    nonceSpace,
    nonce,
    deadline,
  };
  const signature = await signer.signTypedData(await guardDomain(guardRegistry), GUARD_TYPES, value);
  return { nonceSpace, deadline, signature };
};

const initGuardSigner = async (guardRegistry, accountSigner, guardSigner) => {
  await send(guardRegistry.connect(accountSigner).initializeSigner(guardSigner.address));
};

/**
 * Deploy MockApp, allow it for one uAsset, optionally set as user's route receiver.
 */
const deployAllowedApp = async ({ deployer, fundingAccount, uAssetId, user = null, asRouteReceiver = false }) => {
  const app = await ethers.deployContract('MockApp', [fundingAccount.target]);
  await app.waitForDeployment();

  await send(fundingAccount.connect(deployer).setAllowedApp(app.target, true));
  await send(fundingAccount.connect(deployer).setAppAllowedUAssets(app.target, [uAssetId], true));

  if (asRouteReceiver && user) {
    await send(fundingAccount.connect(user).setUAssetReceiver(app.target));
  }

  return app;
};

/** Encode an EVM address the same way flow_local / deploy_local do (UTF-8 lowercase hex text). */
const encodeAddressText = (address) => ethers.hexlify(ethers.toUtf8Bytes(address.toLowerCase()));

/** ABI-encode address as 32 bytes — useful when comparing allowlist encoding mismatches. */
const encodeAddressAbi = (address) => ethers.AbiCoder.defaultAbiCoder().encode(['address'], [address]);

module.exports = {
  SEMANTIC,
  emptyApproval,
  signGuardApproval,
  initGuardSigner,
  deployAllowedApp,
  encodeAddressText,
  encodeAddressAbi,
};
