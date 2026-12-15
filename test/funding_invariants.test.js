// yarn test test/funding_invariants.test.js
//
// Local invariant checks for FundingAccount + GuardRegistry.
// These assert intended security properties (unauthorized paths should fail).
// If a check fails because the contracts accept something they should refuse,
// that failing assertion is your finding lead — then build a Med+/High PoC from it.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  SEMANTIC,
  emptyApproval,
  signGuardApproval,
  initGuardSigner,
  deployAllowedApp,
  encodeAddressText,
  encodeAddressAbi,
} = require('./helpers/funding');

const expectRevert = async (promise) => {
  let reverted = false;
  try {
    await promise;
  } catch {
    reverted = true;
  }
  assert.equal(reverted, true, 'expected transaction to revert');
};

describe('FundingAccount invariants (local)', () => {
  let env;
  let deployer;
  let user;
  let destination;
  let fundingAccount;
  let guardRegistry;
  let zToken;
  let uAssetId;
  let chainId;
  let baseFee;

  beforeEach(async () => {
    env = await deployLocal();
    await runDeposit(env);

    ({ deployer, user, destination } = env.accounts);
    ({ fundingAccount, guardRegistry } = env.contracts);
    ({ zToken, uAssetId, chainId, baseFee } = env);
  });

  it('credits user + pool after deposit', async () => {
    const credited = await fundingAccount.accountUBalances(user.address, uAssetId);
    const poolZ = await fundingAccount.poolZBalances(zToken.target);
    assert.ok(credited > 0n);
    assert.equal(credited, poolZ);
    assert.equal(credited, ethers.parseUnits('100', 18) - baseFee);
  });

  it('rejects appFreeze for a uAsset the app is not allowed to use', async () => {
    const app = await deployAllowedApp({
      deployer,
      fundingAccount,
      uAssetId,
    });

    const otherUAsset = ethers.id('other-uasset');
    const amount = ethers.parseUnits('1', 18);

    // App is allowed for uUSD only — freezing a different uAssetId must fail.
    await expectRevert(app.freeze(user.address, user.address, otherUAsset, amount));

    // Available balance unchanged.
    const credited = await fundingAccount.accountUBalances(user.address, uAssetId);
    assert.equal(await fundingAccount.appUBalances(app.target, user.address, uAssetId), 0n);
    assert.equal(await fundingAccount.accountUBalances(user.address, uAssetId), credited);
  });

  it('allows appFreeze for the allowed uAsset and separates frozen vs available', async () => {
    const app = await deployAllowedApp({ deployer, fundingAccount, uAssetId });
    const amount = ethers.parseUnits('5', 18);
    const before = await fundingAccount.accountUBalances(user.address, uAssetId);

    await send(app.freeze(user.address, user.address, uAssetId, amount));

    assert.equal(await fundingAccount.accountUBalances(user.address, uAssetId), before - amount);
    assert.equal(await fundingAccount.appUBalances(app.target, user.address, uAssetId), amount);
  });

  it('rejects turning external allowlist OFF without a valid guard approval', async () => {
    // Turning ON does not need a guard (asymmetric by design).
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
    assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), true);

    // Turning OFF without a real approval must fail.
    await expectRevert(
      fundingAccount.connect(user).setExternalDestinationAllowlistRequired(false, emptyApproval()),
    );
  });

  it('turns external allowlist OFF with a valid guard approval', async () => {
    const guardSigner = env.accounts.validators[0];
    await initGuardSigner(guardRegistry, user, guardSigner);
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));

    const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bool'], [false]));
    const approval = await signGuardApproval({
      signer: guardSigner,
      account: user.address,
      fundingAccount,
      guardRegistry,
      selector: SEMANTIC.setExternalDestinationAllowlistRequired,
      paramsHash,
    });

    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(false, approval));
    assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), false);
  });

  it('rejects withdrawToChain destination that does not match allowlisted encoding', async () => {
    const guardSigner = env.accounts.validators[0];
    await initGuardSigner(guardRegistry, user, guardSigner);
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));

    // Allowlist the UTF-8 text encoding used by the bridge scripts.
    const textDest = encodeAddressText(destination.address);
    const addParamsHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [textDest]]),
    );
    const addApproval = await signGuardApproval({
      signer: guardSigner,
      account: user.address,
      fundingAccount,
      guardRegistry,
      selector: SEMANTIC.addAllowedExternalDestinations,
      paramsHash: addParamsHash,
    });
    await send(
      fundingAccount.connect(user).addAllowedExternalDestinations(chainId, [textDest], addApproval),
    );

    // Same address, but ABI-encoded 32 bytes — should not match keccak of text bytes.
    const abiDest = encodeAddressAbi(destination.address);
    const zAmount = ethers.parseUnits('10', 18);
    const request = {
      chainId,
      zToken: zToken.target,
      withdrawDestination: abiDest,
      zAmount,
      maxFee: baseFee,
    };

    await expectRevert(fundingAccount.connect(user).withdrawToChain(request));
  });

  it('rejects local withdraw while externalDestinationAllowlistRequired is true', async () => {
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
    const zAmount = ethers.parseUnits('1', 18);
    await expectRevert(fundingAccount.connect(user).withdraw(zToken.target, zAmount));
  });
});
