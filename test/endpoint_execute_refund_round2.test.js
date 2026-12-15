// yarn test test/endpoint_execute_refund_round2.test.js
//
// Priority-1 round 2: fee snapshots, batch commit/fulfill, fail-after-commit,
// pause gating, same-id double execute in one batch.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_DISTRIBUTED,
  EXECUTION_PROCESSING,
  EXECUTION_FULFILLING,
  EXECUTION_FAILED,
  EXECUTION_REFUNDED,
  createApprovedDeposit,
  createWithdraw,
  expectRevert,
  toZAmount,
} = require('./helpers/endpoint');

const PAUSE_EXECUTION = 4;
const role = (name) => ethers.id(name);
// encodeText already imported from deploy_local

describe('ZipperEndpoint execute/refund round 2', function () {
  let env;
  let deployer;
  let executor;
  let endpoint;
  let factoryFee;
  let fundingAccount;
  let zToken;
  let user;
  let chainId;
  let baseFee;

  beforeEach(async function () {
    env = await deployLocal();
    ({ deployer, executor, user } = env.accounts);
    ({ endpoint, factoryFee, fundingAccount } = env.contracts);
    ({ zToken, chainId, baseFee } = env);
  });

  it('H15: locked deposit fee is used even if base fee rises before execute', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '100', execute: false });

    const higherFee = baseFee * 5n;
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [higherFee]));
    assert.equal(await factoryFee.getFee(chainId, zToken.target), higherFee);

    const feeRecipient = env.accounts.feeRecipient;
    const userBefore = await fundingAccount.accountUBalances(user.address, env.uAssetId);
    const feeBefore = await zToken.balanceOf(feeRecipient.address);

    await send(endpoint.connect(executor).executeRequests([requestId], true));

    // Mint split must still use the locked baseFee, not the new higher fee.
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(
      await fundingAccount.accountUBalances(user.address, env.uAssetId),
      userBefore + (zAmount - baseFee),
    );
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
  });

  it('H16: locked deposit fee is used even if base fee is set to zero before execute', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '50', execute: false });
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [0]));

    const feeRecipient = env.accounts.feeRecipient;
    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);

    await send(endpoint.connect(executor).executeRequests([requestId], true));

    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + (zAmount - baseFee));
  });

  it('H17: executeRequests with the same deposit id twice in one hard batch remints nothing', async function () {
    const { requestId } = await createApprovedDeposit(env, { execute: false });
    const supplyBefore = await zToken.totalSupply();

    // requireSuccess=true: second item reverts → whole tx rolls back → zero mints.
    await expectRevert(endpoint.connect(executor).executeRequests([requestId, requestId], true), 'RequestAlreadyExecuted');
    assert.equal(await zToken.totalSupply(), supplyBefore);
    assert.equal((await endpoint.executionStatuses(requestId)).status, 0n); // still PENDING
  });

  it('H18: soft batch with duplicate deposit id mints exactly once', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { execute: false });
    const supplyBefore = await zToken.totalSupply();

    await send(endpoint.connect(executor).executeRequests([requestId, requestId], false));
    assert.equal(await zToken.totalSupply(), supplyBefore + zAmount);
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
  });

  it('H19: batch commit + batch fulfill two withdraws with shared destination hash', async function () {
    await runDeposit(env);
    // Need enough balance for two withdraws of 20 (+ fees deducted from uAsset each time)
    const w1 = await createWithdraw(env, { amount: '20' });
    const w2 = await createWithdraw(env, { amount: '20' });
    const destHash = encodeText('0xshared-payout-tx');

    await send(endpoint.connect(executor).commitWithdrawTxHashBatch([w1.requestId, w2.requestId], destHash));
    assert.equal((await endpoint.executionStatuses(w1.requestId)).status, EXECUTION_FULFILLING);
    assert.equal((await endpoint.executionStatuses(w2.requestId)).status, EXECUTION_FULFILLING);

    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequestBatch([w1.requestId, w2.requestId], destHash));

    assert.equal((await endpoint.executionStatuses(w1.requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal((await endpoint.executionStatuses(w2.requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.totalSupply(), supplyBefore - w1.netZAmount - w2.netZAmount);
  });

  it('H20: batch fulfill must revert entirely if one id is already distributed', async function () {
    await runDeposit(env);
    const w1 = await createWithdraw(env, { amount: '15' });
    const w2 = await createWithdraw(env, { amount: '15' });
    const destHash = encodeText('0xbatch-partial');

    await send(endpoint.connect(executor).commitWithdrawTxHashBatch([w1.requestId, w2.requestId], destHash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(w1.requestId, destHash));

    const supplyBefore = await zToken.totalSupply();
    await expectRevert(
      endpoint.connect(executor).fulfillWithdrawRequestBatch([w1.requestId, w2.requestId], destHash),
      'RequestAlreadyExecuted',
    );
    // Whole batch reverted: w2 still fulfilling, supply unchanged.
    assert.equal((await endpoint.executionStatuses(w2.requestId)).status, EXECUTION_FULFILLING);
    assert.equal(await zToken.totalSupply(), supplyBefore);
  });

  it('H21: failWithdraw after commit then fulfill must revert; principal goes to recovery', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '25' });
    const destHash = encodeText('0xfail-after-commit');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));

    const recovery = await endpoint.failedWithdrawRecovery();
    const endpointBefore = await zToken.balanceOf(endpoint.target);
    const feeFactoryBefore = await zToken.balanceOf(factoryFee.target);
    const recoveryBefore = await zToken.balanceOf(recovery);

    assert.ok(endpointBefore >= netZAmount);
    assert.ok(feeFactoryBefore >= baseFee);

    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 99));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);

    // Principal leaves endpoint; fee is swept from feeFactory. In deployLocal both recovery
    // addresses are the deployer, so recovery gains net + fee.
    assert.equal(await zToken.balanceOf(endpoint.target), endpointBefore - netZAmount);
    assert.equal(await zToken.balanceOf(factoryFee.target), feeFactoryBefore - baseFee);
    assert.equal(await zToken.balanceOf(recovery), recoveryBefore + netZAmount + baseFee);

    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    await expectRevert(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
  });

  it('H22: double failWithdrawRequest must revert', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '10' });
    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 1));
    await expectRevert(endpoint.connect(executor).failWithdrawRequest(requestId, 1), 'RequestAlreadyExecuted');
  });

  it('H23: pause execution blocks fulfill after commit; unpause allows fulfill', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '16' });
    const destHash = encodeText('0xpause-gate');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));

    await send(endpoint.connect(deployer).pause(PAUSE_EXECUTION, true));
    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash), 'ExecutionPaused');

    await send(endpoint.connect(deployer).pause(PAUSE_EXECUTION, false));
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);
  });

  it('H24: cannot fulfill from PROCESSING without commit (must be FULFILLING)', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '11' });
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_PROCESSING);
    await expectRevert(
      endpoint.connect(executor).fulfillWithdrawRequest(requestId, encodeText('0xno-commit')),
      'RequestAlreadyExecuted',
    );
  });

  it('H25: withdraw maxFee below current fee reverts at request; in-flight uses locked fee', async function () {
    await runDeposit(env);
    // In-flight with original fee
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '30' });

    // Raise fee so new withdrawals fail maxFee check if maxFee stays at old baseFee
    const higherFee = baseFee * 3n;
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [higherFee]));

    await expectRevert(
      fundingAccount.connect(user).withdrawToChain({
        chainId,
        zToken: zToken.target,
        withdrawDestination: encodeText(env.accounts.destination.address),
        zAmount: toZAmount('10'),
        maxFee: baseFee, // too low for new fee
      }),
      'FeeExceedsMax',
    );

    // Original in-flight withdraw still fulfills with original locked net/fee.
    const destHash = encodeText('0xin-flight-fee');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);
  });

  it('H26: refundDeposit then failDepositRefund must revert (already refunded)', async function () {
    const { accounts, contracts, sToken, zToken: zt, chainId: cid } = env;
    const { relayer, executor: ex, user: u, depositWallet, sender, validators } = accounts;
    const { factoryKey, depositBatchRouter, endpoint: ep } = contracts;

    const sAmount = ethers.parseUnits('8', await sToken.decimals());
    await send(factoryKey.createDepositAddress(cid, u.address, encodeText(depositWallet.address)));
    await send(sToken.transfer(sender.address, sAmount));
    const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, sAmount));

    const rid = await ep.totalRequests();
    await send(
      depositBatchRouter.connect(relayer).reqDepositZTokens(
        [
          {
            chainId: cid,
            zToken: zt.target,
            sourceAddress: encodeText(sender.address),
            depositAddress: encodeText(depositWallet.address),
            zAmount: ethers.parseUnits('8', 18),
            sourceHashTx: encodeText(hash),
            sourceHashIndex: 0,
          },
        ],
        true,
      ),
    );

    // 2 rejecting votes
    for (const v of validators.slice(0, 2)) {
      await send(ep.connect(v).validateRequest(rid, false, 1));
    }

    await send(ep.connect(ex).refundDepositRequest(rid, encodeText(hash)));
    assert.equal((await ep.executionStatuses(rid)).status, EXECUTION_REFUNDED);
    await expectRevert(ep.connect(ex).failDepositRefundRequest(rid, 1), 'RequestAlreadyExecuted');
  });

  it('H27: reject before execute (PENDING) then refund returns net to user wallet', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, {
      amount: '14',
      approve: true,
      execute: false,
    });
    // Approved but not executed → EXECUTION_PENDING
    assert.equal((await endpoint.executionStatuses(requestId)).status, 0n);

    const userZBefore = await zToken.balanceOf(user.address);
    await send(endpoint.connect(executor).rejectApprovedRequest(requestId, 7));
    await send(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
    assert.equal(await zToken.balanceOf(user.address), userZBefore + netZAmount);
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);
  });

  it('H28: factory deposit-disable after request creation must not block execute (IB13)', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '40', execute: false });

    // Pause deposits on the factory after the request exists.
    const TOKEN_STATUS_ROLE = role('TOKEN_STATUS_ROLE');
    if (!(await env.contracts.factoryToken.hasRole(TOKEN_STATUS_ROLE, deployer.address))) {
      await send(env.contracts.factoryToken.connect(deployer).grantRole(TOKEN_STATUS_ROLE, deployer.address));
    }
    await send(env.contracts.factoryToken.connect(deployer).setZTokenPauseFlags(chainId, zToken.target, 1)); // DEPOSIT_DISABLED

    // New deposits should fail...
    await expectRevert(
      (async () => {
        const { accounts, contracts, sToken } = env;
        const sAmount = ethers.parseUnits('1', await sToken.decimals());
        await send(sToken.transfer(accounts.sender.address, sAmount));
        const { hash } = await send(sToken.connect(accounts.sender).transfer(accounts.depositWallet.address, sAmount));
        await contracts.depositBatchRouter.connect(accounts.relayer).reqDepositZTokens(
          [
            {
              chainId,
              zToken: zToken.target,
              sourceAddress: encodeText(accounts.sender.address),
              depositAddress: encodeText(accounts.depositWallet.address),
              zAmount: ethers.parseUnits('1', 18),
              sourceHashTx: encodeText(hash),
              sourceHashIndex: 99,
            },
          ],
          true,
        );
      })(),
      'ZTokenDisabled',
    );

    // ...but the in-flight approved request must still execute and mint.
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).executeRequests([requestId], true));
    assert.equal(await zToken.totalSupply(), supplyBefore + zAmount);
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
  });

  it('H29: FundingAccount deposit pause sends in-flight mint to user wallet (IB10/13)', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '35', execute: false });
    await send(fundingAccount.connect(deployer).setDepositPause(true));

    const userZBefore = await zToken.balanceOf(user.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);

    await send(endpoint.connect(executor).executeRequests([requestId], true));

    // Route to FundingAccount fails → factory falls back to minting directly to account wallet.
    assert.equal(await zToken.balanceOf(user.address), userZBefore + (zAmount - baseFee));
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore);
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
  });

  it('H30: zero-fee withdraw locks full amount on endpoint and fulfills/burns all of it', async function () {
    await runDeposit(env);
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [0]));

    const zAmount = toZAmount('17');
    const requestId = await endpoint.totalRequests();
    await send(
      fundingAccount.connect(user).withdrawToChain({
        chainId,
        zToken: zToken.target,
        withdrawDestination: encodeText(env.accounts.destination.address),
        zAmount,
        maxFee: 0,
      }),
    );

    assert.equal(await zToken.balanceOf(endpoint.target), zAmount);
    assert.equal(await zToken.balanceOf(factoryFee.target), 0n);

    // approve + execute
    for (const v of env.accounts.validators.slice(0, 3)) {
      await send(endpoint.connect(v).validateRequest(requestId, true, 0));
    }
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    const destHash = encodeText('0xzero-fee');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal(await zToken.totalSupply(), supplyBefore - zAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });
});
