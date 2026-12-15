// yarn test test/endpoint_execute_refund_round3.test.js
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_DISTRIBUTED,
  EXECUTION_PROCESSING,
  EXECUTION_FULFILLING,
  EXECUTION_FAILED,
  createApprovedDeposit,
  createWithdraw,
  expectRevert,
} = require('./helpers/endpoint');

describe('ZipperEndpoint execute/refund round 3', function () {
  let env;
  let deployer;
  let executor;
  let retirer;
  let endpoint;
  let factoryKey;
  let factoryFee;
  let zToken;
  let chainId;
  let baseFee;

  beforeEach(async function () {
    env = await deployLocal();
    ({ deployer, executor, retirer } = env.accounts);
    ({ endpoint, factoryKey, factoryFee } = env.contracts);
    ({ zToken, chainId, baseFee } = env);
  });

  it('H31: retiring withdraw destination after request creation does not block fulfill', async function () {
    // IB21 refuses NEW withdraws to retired addresses; in-flight behavior is unspecified.
    await runDeposit(env);
    const dest = encodeText(env.accounts.destination.address);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '19' });

    // Retire the destination bytes as a deposit address (retirer has RETIRE_KEY_ROLE).
    // Destination was never a deposit address — retire still marks the bytes globally retired.
    await send(factoryKey.connect(retirer).retireDepositAddress(chainId, dest));
    assert.equal(await factoryKey.isDepositAddressRetired(dest), true);

    // New withdraw to same destination must fail.
    await expectRevert(
      env.contracts.fundingAccount.connect(env.accounts.user).withdrawToChain({
        chainId,
        zToken: zToken.target,
        withdrawDestination: dest,
        zAmount: ethers.parseUnits('5', 18),
        maxFee: baseFee,
      }),
      'InvalidWithdrawDestination',
    );

    // In-flight request can still be committed/fulfilled on-chain.
    const destHash = encodeText('0xretire-inflight');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);
  });

  it('H32: executeRequests batch can mix deposit mint + withdraw PROCESSING', async function () {
    // Fund user first, then open a second approved-but-unexecuted deposit + a withdraw.
    await createApprovedDeposit(env, { amount: '80', execute: true });
    const { requestId: depId, zAmount } = await createApprovedDeposit(env, { amount: '55', execute: false });
    const { requestId: wdId } = await createWithdraw(env, { amount: '12', approve: true, execute: false });

    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).executeRequests([depId, wdId], true));

    assert.equal((await endpoint.executionStatuses(depId)).status, EXECUTION_DISTRIBUTED);
    assert.equal((await endpoint.executionStatuses(wdId)).status, EXECUTION_PROCESSING);
    assert.equal(await zToken.totalSupply(), supplyBefore + zAmount);
  });

  it('H33: commitWithdrawTxHashBatch with a deposit request id must revert', async function () {
    const { requestId: depId } = await createApprovedDeposit(env, { execute: true });
    await expectRevert(
      endpoint.connect(executor).commitWithdrawTxHashBatch([depId], encodeText('0xnope')),
      'InvalidRequestType',
    );
  });

  it('H34: after failWithdraw, fee is swept and cannot be settled again as locked fee', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '13' });

    const feeBefore = await zToken.balanceOf(factoryFee.target);
    assert.ok(feeBefore >= baseFee);

    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);

    // Fee left feeFactory via sweepFailedWithdrawFee.
    assert.equal(await zToken.balanceOf(factoryFee.target), feeBefore - baseFee);

    // withdrawFees status should no longer be LOCKED (1). Read via public mapping getter.
    const feeState = await factoryFee.withdrawFees(requestId);
    // FeeState: feeToken, feeZAmount, feeRecipient, status — status 3 = FAILED_SWEEP
    assert.equal(feeState.status, 3n);
  });

  it('H35: executeRequests hard-batch rolls back if withdraw execute follows a failing deposit execute', async function () {
    const { requestId: depId } = await createApprovedDeposit(env, { amount: '20', execute: true });
    const { requestId: wdId } = await createWithdraw(env, { amount: '8', approve: true, execute: false });

    // First id already distributed → hard batch reverts; withdraw must stay pending.
    const wdStatusBefore = (await endpoint.executionStatuses(wdId)).status;
    await expectRevert(endpoint.connect(executor).executeRequests([depId, wdId], true), 'RequestAlreadyExecuted');
    assert.equal((await endpoint.executionStatuses(wdId)).status, wdStatusBefore);
  });
});
