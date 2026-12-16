// yarn test test/route_receiver_freeze.test.js
// White-hat local only: buggy endpoint route receiver that accepts without pulling.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { approveBySignature, toZAmount, EXECUTION_DISTRIBUTED } = require('./helpers/endpoint');

describe('ZipperFactoryToken route receiver freeze (local white-hat)', function () {
  it('R1: accept-without-pull route receiver leaves minted zTokens stuck on the factory', async function () {
    const env = await deployLocal();
    const { deployer, relayer, executor, user, sender, depositWallet, validators } = env.accounts;
    const { factoryToken, factoryKey, depositBatchRouter, endpoint, fundingAccount } = env.contracts;
    const { sToken, zToken, chainId, baseFee, uAssetId } = env;

    const bad = await ethers.deployContract('MockBadRouteReceiver');
    await bad.waitForDeployment();

    // Legitimate editor config: allow and set as endpoint route receiver (replacing FundingAccount).
    await send(factoryToken.connect(deployer).setAllowedRouteReceiver(bad.target, true));
    await send(factoryToken.connect(deployer).setEndpointRouteReceiver(endpoint.target, bad.target));

    try {
      await send(factoryKey.createDepositAddress(chainId, user.address, encodeText(depositWallet.address)));
    } catch {
      // already exists from other tests' patterns / deploy
    }

    const amount = ethers.parseUnits('40', await sToken.decimals());
    await send(sToken.transfer(sender.address, amount));
    const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, amount));

    const requestId = await endpoint.totalRequests();
    const zAmount = toZAmount('40');
    await send(
      depositBatchRouter.connect(relayer).reqDepositZTokens(
        [
          {
            chainId,
            zToken: zToken.target,
            sourceAddress: encodeText(sender.address),
            depositAddress: encodeText(depositWallet.address),
            zAmount,
            sourceHashTx: encodeText(hash),
            sourceHashIndex: 0,
          },
        ],
        true,
      ),
    );

    await approveBySignature(env.contracts, validators, user, requestId);

    const factoryBalBefore = await zToken.balanceOf(factoryToken.target);
    const userUBefore = await fundingAccount.accountUBalances(user.address, uAssetId);
    const userWalletBefore = await zToken.balanceOf(user.address);

    await send(endpoint.connect(executor).executeRequests([requestId], true));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);

    const net = zAmount - baseFee;
    const factoryBalAfter = await zToken.balanceOf(factoryToken.target);
    const userUAfter = await fundingAccount.accountUBalances(user.address, uAssetId);
    const userWalletAfter = await zToken.balanceOf(user.address);

    // Net deposit minted to factory and never pulled — stuck on factory.
    assert.equal(factoryBalAfter - factoryBalBefore, net, 'net zTokens stuck on ZipperFactoryToken');
    // User was not credited in FundingAccount and did not receive wallet mint fallback.
    assert.equal(userUAfter, userUBefore, 'no FA credit');
    assert.equal(userWalletAfter, userWalletBefore, 'no wallet fallback mint');

    // Request is DISTRIBUTED: refund/fail deposit paths are unavailable (approved+executed).
    // No factory sweep exists for stranded zTokens → permanent freeze under local roles.
  });
});
