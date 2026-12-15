// yarn test test/endpoint_execute_refund.test.js
//
// Priority-1 hunt: ZipperEndpoint execute / refund / fulfill.
// These are hypothesis tests for Critical impacts (double mint, refund+mint,
// withdraw paid twice / paid+refunded). A passing "must revert" test closes a lead.
// A FAILING test (call succeeds when it should not) is a bounty lead — keep that case.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_DISTRIBUTED,
  EXECUTION_PROCESSING,
  EXECUTION_FULFILLING,
  EXECUTION_REFUNDED,
  EXECUTION_REJECTED,
  EXECUTION_FAILED,
  createApprovedDeposit,
  createWithdraw,
  approveDirect,
  rejectDirect,
  expectRevert,
} = require('./helpers/endpoint');

describe('ZipperEndpoint execute/refund hypotheses', function () {
  let env;
  let executor;
  let endpoint;
  let fundingAccount;
  let zToken;
  let user;
  let baseFee;

  beforeEach(async function () {
    env = await deployLocal();
    ({ executor, user } = env.accounts);
    ({ endpoint, fundingAccount } = env.contracts);
    ({ zToken, baseFee } = env);
  });

  // ---------- DEPOSIT: double mint / refund+mint ----------

  it('H1: second execute on same approved deposit must revert (no double mint)', async function () {
    const { requestId } = await createApprovedDeposit(env, { execute: true });
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);

    const supplyBefore = await zToken.totalSupply();
    await expectRevert(endpoint.connect(executor).executeRequests([requestId], true), 'RequestAlreadyExecuted');
    assert.equal(await zToken.totalSupply(), supplyBefore);
  });

  it('H2: soft batch execute must not mint twice when first item already distributed', async function () {
    const { requestId } = await createApprovedDeposit(env, { execute: true });
    const supplyBefore = await zToken.totalSupply();

    // requireSuccess=false: batch should not revert the tx, but must not remint.
    await send(endpoint.connect(executor).executeRequests([requestId], false));
    assert.equal(await zToken.totalSupply(), supplyBefore);
  });

  it('H3: refundDeposit on validation-rejected deposit then execute must be impossible', async function () {
    const { accounts, contracts, sToken, zToken: zt, chainId } = env;
    const { relayer, executor: ex, user: u, depositWallet, sender, validators } = accounts;
    const { factoryKey, depositBatchRouter, endpoint: ep } = contracts;

    const sAmount = ethers.parseUnits('10', await sToken.decimals());
    await send(factoryKey.createDepositAddress(chainId, u.address, encodeText(depositWallet.address)));
    await send(sToken.transfer(sender.address, sAmount));
    const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, sAmount));

    const rid = await ep.totalRequests();
    await send(
      depositBatchRouter.connect(relayer).reqDepositZTokens(
        [
          {
            chainId,
            zToken: zt.target,
            sourceAddress: encodeText(sender.address),
            depositAddress: encodeText(depositWallet.address),
            zAmount: ethers.parseUnits('10', 18),
            sourceHashTx: encodeText(hash),
            sourceHashIndex: 0,
          },
        ],
        true,
      ),
    );
    await rejectDirect(contracts, validators, rid);

    const supplyBefore = await zt.totalSupply();
    await send(ep.connect(ex).refundDepositRequest(rid, encodeText(hash)));
    assert.equal((await ep.executionStatuses(rid)).status, EXECUTION_REFUNDED);

    // Cannot execute a rejected/refunded deposit — would be refund+mint.
    await expectRevert(ep.connect(ex).executeRequests([rid], true));
    assert.equal(await zt.totalSupply(), supplyBefore);
  });

  it('H4: identical deposit request (same hash) must revert RequestAlreadyAdded', async function () {
    const { request } = await createApprovedDeposit(env, { execute: false });
    const { relayer } = env.accounts;
    const { depositBatchRouter } = env.contracts;

    await expectRevert(
      depositBatchRouter.connect(relayer).reqDepositZTokens([request], true),
      'RequestAlreadyAdded',
    );
  });

  // ---------- WITHDRAW: pay twice / pay+refund ----------

  it('H5: double fulfill must revert (no double burn / double payout record)', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '40' });

    const destHash = encodeText('0xdeadbeef');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FULFILLING);

    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);

    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash), 'RequestAlreadyExecuted');
  });

  it('H6: fulfill then refundRejected must revert', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '30' });
    const destHash = encodeText('0xabc123');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));

    await expectRevert(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
  });

  it('H7: reject+refund then fulfill must revert', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '25' });

    const userZBefore = await zToken.balanceOf(user.address);
    await send(endpoint.connect(executor).rejectApprovedRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REJECTED);

    await send(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);
    assert.equal(await zToken.balanceOf(user.address), userZBefore + netZAmount);

    const destHash = encodeText('0xfff');
    await expectRevert(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
  });

  it('H8: failWithdraw then fulfill must revert', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '20' });

    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);

    const destHash = encodeText('0xfail');
    await expectRevert(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
  });

  it('H9: cannot reject after destination hash committed (FULFILLING)', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '15' });
    const destHash = encodeText('0xcommit');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FULFILLING);

    await expectRevert(endpoint.connect(executor).rejectApprovedRequest(requestId, 1), 'RequestAlreadyExecuted');
  });

  it('H10: validation-rejected withdraw refund then execute must revert', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '12', approve: false, execute: false });
    await rejectDirect(env.contracts, env.accounts.validators, requestId);

    const userZBefore = await zToken.balanceOf(user.address);
    await send(endpoint.connect(executor).refundWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);
    assert.equal(await zToken.balanceOf(user.address), userZBefore + netZAmount);

    await expectRevert(endpoint.connect(executor).executeRequests([requestId], true));
  });

  it('H11: double refundRejectedWithdrawRequest must revert', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '18' });
    await send(endpoint.connect(executor).rejectApprovedRequest(requestId, 1));
    await send(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));

    await expectRevert(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
  });

  it('H12: fulfill with mismatched destination hash must revert', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '22' });
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, encodeText('0xhash1')));
    await expectRevert(
      endpoint.connect(executor).fulfillWithdrawRequest(requestId, encodeText('0xhash2')),
      'DestinationHashTxMismatch',
    );
  });

  // ---------- Accounting sanity around withdraw lock ----------

  it('H13: after withdrawToChain, endpoint holds net and feeFactory holds fee', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '50', approve: false, execute: false });
    void requestId;

    assert.equal(await zToken.balanceOf(endpoint.target), netZAmount);
    assert.equal(await zToken.balanceOf(env.contracts.factoryFee.target), baseFee);
  });

  it('H14: replaceWithdrawTxHash then fulfill with new hash succeeds; old hash fails', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '28' });
    const oldHash = encodeText('0xold');
    const newHash = encodeText('0xnew');

    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, oldHash));
    await send(endpoint.connect(executor).replaceWithdrawTxHash(requestId, newHash));

    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, oldHash), 'DestinationHashTxMismatch');

    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, newHash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);
  });
});
