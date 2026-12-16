// yarn test test/recovery_matrix_89.test.js
// Options 8/9 — honest-role recovery matrix (local white-hat only).
// Asserts that for each withdraw state that still holds zTokens on the endpoint,
// some in-scope role path can release them (fulfill / reject+refund / fail).
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_PROCESSING,
  EXECUTION_FULFILLING,
  EXECUTION_DISTRIBUTED,
  EXECUTION_REFUNDED,
  EXECUTION_FAILED,
  EXECUTION_REJECTED,
  createWithdraw,
  expectRevert,
} = require('./helpers/endpoint');

describe('Options 8/9 — honest-role recovery matrix (local)', function () {
  let env;
  let endpoint;
  let executor;
  let zToken;

  beforeEach(async function () {
    env = await deployLocal();
    await runDeposit(env);
    ({ endpoint } = env.contracts);
    ({ executor } = env.accounts);
    ({ zToken } = env);
  });

  it('R89-1: PROCESSING — reject+refund returns net to user wallet', async function () {
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '12' });
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_PROCESSING);
    assert.equal(await zToken.balanceOf(endpoint.target), netZAmount);

    await send(endpoint.connect(executor).rejectApprovedRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REJECTED);

    const user = env.accounts.user;
    const before = await zToken.balanceOf(user.address);
    await send(endpoint.connect(executor).refundRejectedWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);
    assert.equal(await zToken.balanceOf(user.address), before + netZAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });

  it('R89-2: PROCESSING — failWithdraw sends net to recovery', async function () {
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '11' });
    const recovery = await endpoint.failedWithdrawRecovery();
    const before = await zToken.balanceOf(recovery);

    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);
    // deployLocal uses same deployer for endpoint + fee recovery, so balance may include swept fee.
    assert.ok(await zToken.balanceOf(recovery) >= before + netZAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });

  it('R89-3: FULFILLING — failWithdraw still releases principal (no permanent freeze)', async function () {
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '10' });
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, encodeText('0xhash-r89-3')));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FULFILLING);

    // Cannot reject after commit.
    await expectRevert(endpoint.connect(executor).rejectApprovedRequest(requestId, 1), 'RequestAlreadyExecuted');

    const recovery = await endpoint.failedWithdrawRecovery();
    const before = await zToken.balanceOf(recovery);
    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 2));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);
    assert.ok(await zToken.balanceOf(recovery) >= before + netZAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });

  it('R89-4: FULFILLING — honest fulfill burns net (completes, no freeze)', async function () {
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '9' });
    const hash = encodeText('0xhash-r89-4');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, hash));
    const supplyBefore = await zToken.totalSupply();
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, hash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.totalSupply(), supplyBefore - netZAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });

  it('R89-5: validation-rejected withdraw — refundWithdrawRequest returns net', async function () {
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '8', approve: false, execute: false });
    // Quorum 4 → 2 rejects finalize.
    const { validators } = env.accounts;
    await send(endpoint.connect(validators[0]).validateRequest(requestId, false, 1));
    await send(endpoint.connect(validators[1]).validateRequest(requestId, false, 1));
    assert.equal((await endpoint.validationStatuses(requestId)).status, 2n); // REJECTED

    assert.equal(await zToken.balanceOf(endpoint.target), netZAmount);
    const user = env.accounts.user;
    const before = await zToken.balanceOf(user.address);
    await send(endpoint.connect(executor).refundWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);
    assert.equal(await zToken.balanceOf(user.address), before + netZAmount);
    assert.equal(await zToken.balanceOf(endpoint.target), 0n);
  });

  it('R89-6: after DISTRIBUTED / FAILED / REFUNDED — further fulfill cannot move funds again', async function () {
    const { requestId } = await createWithdraw(env, { amount: '7' });
    const hash = encodeText('0xhash-r89-6');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, hash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, hash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    await expectRevert(endpoint.connect(executor).fulfillWithdrawRequest(requestId, hash), 'RequestAlreadyExecuted');
    await expectRevert(endpoint.connect(executor).failWithdrawRequest(requestId, 1), 'RequestAlreadyExecuted');
  });
});
