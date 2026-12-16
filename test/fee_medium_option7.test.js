// yarn test test/fee_medium_option7.test.js
// Option 7 — locked fee skipped or reduced (Medium), honest roles, local Hardhat only.
// Each F-case asserts the fee snapshot is charged in full. A failing assert is a finding lead.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_DISTRIBUTED,
  EXECUTION_PROCESSING,
  EXECUTION_REFUNDED,
  createApprovedDeposit,
  createWithdraw,
  expectRevert,
  toZAmount,
  approveDirect,
} = require('./helpers/endpoint');

describe('Option 7 — locked fee Medium (local white-hat)', function () {
  let env;
  let endpoint;
  let factoryFee;
  let fundingAccount;
  let zToken;
  let chainId;
  let baseFee;
  let deployer;
  let feeRecipient;
  let user;
  let executor;

  beforeEach(async function () {
    env = await deployLocal();
    ({ endpoint, factoryFee, fundingAccount } = env.contracts);
    ({ zToken, chainId, baseFee } = env);
    ({ deployer, feeRecipient, user, executor } = env.accounts);
  });

  it('F1: deposit mint split — user net + fee mint == gross; fee == locked baseFee', async function () {
    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);

    const { zAmount } = await createApprovedDeposit(env, { amount: '25' });

    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + (zAmount - baseFee));
    assert.equal(
      (await zToken.balanceOf(feeRecipient.address)) - feeBefore + ((await zToken.balanceOf(fundingAccount.target)) - faBefore),
      zAmount,
    );
  });

  it('F2: deposit — lowering base fee after lock still charges the locked fee (not reduced)', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '20', execute: false });

    const locked = await factoryFee.depositFees(requestId);
    assert.equal(locked.status, 1n); // LOCKED
    assert.equal(locked.feeZAmount, baseFee);

    const lowerFee = baseFee / 2n;
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [lowerFee]));
    assert.equal(await factoryFee.getFee(chainId, zToken.target), lowerFee);

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    // Must still mint locked baseFee, not the reduced live fee.
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + (zAmount - baseFee));

    const settled = await factoryFee.depositFees(requestId);
    assert.equal(settled.status, 2n); // SETTLED
    assert.equal(settled.feeZAmount, baseFee);
  });

  it('F3: deposit — raising base fee after lock does not increase fee above locked (snapshot holds)', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '18', execute: false });
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [baseFee * 10n]));

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + (zAmount - baseFee));
  });

  it('F4: deposit dust (fee + 1 wei) — fee still fully charged, user gets 1 wei credit', async function () {
    const zAmount = baseFee + 1n;
    // sToken is 6 decimals locally; only need a real source tx hash. Fee math is on zAmount.
    const { accounts, contracts, sToken } = env;
    const { relayer, depositWallet, sender, validators } = accounts;
    const { factoryKey, depositBatchRouter } = contracts;
    const sDust = ethers.parseUnits('1', await sToken.decimals());

    await send(factoryKey.createDepositAddress(chainId, user.address, encodeText(depositWallet.address)));
    await send(sToken.transfer(sender.address, sDust));
    const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, sDust));

    const requestId = await endpoint.totalRequests();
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
            sourceHashIndex: Number(requestId),
          },
        ],
        true,
      ),
    );

    for (const v of validators.slice(0, 3)) {
      await send(endpoint.connect(v).validateRequest(requestId, true, 0));
    }

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + 1n);
  });

  it('F5: deposit amount == fee reverts at request (cannot create zero-net with skipped fee mint)', async function () {
    const { accounts, contracts, sToken } = env;
    const { relayer, depositWallet, sender } = accounts;
    const { factoryKey, depositBatchRouter } = contracts;
    const sDust = ethers.parseUnits('1', await sToken.decimals());

    await send(factoryKey.createDepositAddress(chainId, user.address, encodeText(depositWallet.address)));
    await send(sToken.transfer(sender.address, sDust));
    const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, sDust));
    const requestId = await endpoint.totalRequests();

    await expectRevert(
      depositBatchRouter.connect(relayer).reqDepositZTokens(
        [
          {
            chainId,
            zToken: zToken.target,
            sourceAddress: encodeText(sender.address),
            depositAddress: encodeText(depositWallet.address),
            zAmount: baseFee,
            sourceHashTx: encodeText(hash),
            sourceHashIndex: Number(requestId),
          },
        ],
        true,
      ),
      'DepositAmountTooSmallForFee',
    );
  });

  it('F6: withdraw — maxFee above live fee still charges exact getFee (not reduced to something else)', async function () {
    await runDeposit(env);
    const zAmount = toZAmount('12');
    const requestId = await endpoint.totalRequests();

    const feeFactoryBefore = await zToken.balanceOf(factoryFee.target);
    await send(
      fundingAccount.connect(user).withdrawToChain({
        chainId,
        zToken: zToken.target,
        withdrawDestination: encodeText(env.accounts.destination.address),
        zAmount,
        maxFee: baseFee * 100n,
      }),
    );

    assert.equal(await zToken.balanceOf(factoryFee.target), feeFactoryBefore + baseFee);
    const locked = await factoryFee.withdrawFees(requestId);
    assert.equal(locked.status, 1n);
    assert.equal(locked.feeZAmount, baseFee);
  });

  it('F7: withdraw — lowering base fee after lock still settles the locked fee on fulfill', async function () {
    await runDeposit(env);
    const { requestId, netZAmount } = await createWithdraw(env, { amount: '15' });
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_PROCESSING);

    const lowerFee = baseFee / 5n;
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [lowerFee]));

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const destHash = encodeText('0xf7-locked-fee');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));

    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);

    const settled = await factoryFee.withdrawFees(requestId);
    assert.equal(settled.status, 2n);
    assert.equal(settled.feeZAmount, baseFee);
    assert.equal(netZAmount, toZAmount('15') - baseFee);
  });

  it('F8: withdraw validation-refund settles full locked fee (fee not refunded / not skipped)', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '10', approve: false, execute: false });
    // 2 rejects finalize rejection (quorum 4).
    const { validators } = env.accounts;
    await send(endpoint.connect(validators[0]).validateRequest(requestId, false, 1));
    await send(endpoint.connect(validators[1]).validateRequest(requestId, false, 1));

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const userBefore = await zToken.balanceOf(user.address);
    const locked = await factoryFee.withdrawFees(requestId);
    assert.equal(locked.feeZAmount, baseFee);

    await send(endpoint.connect(executor).refundWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);

    // User gets net only; fee goes to recipient (IB3 — withdrawal fee not refunded).
    assert.equal(await zToken.balanceOf(user.address), userBefore + (toZAmount('10') - baseFee));
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
  });

  it('F9: zero fee at lock then raise before execute — full mint (intended snapshot; not a lock skip)', async function () {
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [0]));
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '9', execute: false });

    const locked = await factoryFee.depositFees(requestId);
    assert.equal(locked.status, 0n); // NONE — never locked
    assert.equal(locked.feeZAmount, 0n);

    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [baseFee]));

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    // Intended: snapshot was zero, so execute mints full gross and no fee mint.
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + zAmount);
  });

  it('F10: FA withdraw rejects when maxFee < live fee (cannot force a reduced fee)', async function () {
    await runDeposit(env);
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [baseFee * 3n]));

    await expectRevert(
      fundingAccount.connect(user).withdrawToChain({
        chainId,
        zToken: zToken.target,
        withdrawDestination: encodeText(env.accounts.destination.address),
        zAmount: toZAmount('8'),
        maxFee: baseFee,
      }),
      'FeeExceedsMax',
    );
  });

  it('F11: deposit+withdraw fee maps stay isolated for adjacent requestIds', async function () {
    const { requestId: depId } = await createApprovedDeposit(env, { amount: '14', execute: false });
    // Fund user without runDeposit (avoids duplicate createDepositAddress).
    await createApprovedDeposit(env, { amount: '100', execute: true });
    const { requestId: wdId } = await createWithdraw(env, { amount: '7', execute: false, approve: false });

    assert.notEqual(depId, wdId);
    const depFee = await factoryFee.depositFees(depId);
    const wdFee = await factoryFee.withdrawFees(wdId);
    assert.equal(depFee.status, 1n);
    assert.equal(depFee.feeZAmount, baseFee);
    assert.equal(wdFee.status, 1n);
    assert.equal(wdFee.feeZAmount, baseFee);

    // Cross-map must be empty for the other type at that id.
    const depAsWithdraw = await factoryFee.withdrawFees(depId);
    const wdAsDeposit = await factoryFee.depositFees(wdId);
    assert.equal(depAsWithdraw.status, 0n);
    assert.equal(wdAsDeposit.status, 0n);
  });

  it('F12: change fee recipient after withdraw lock — settle still pays locked recipient full fee', async function () {
    await runDeposit(env);
    const { requestId } = await createWithdraw(env, { amount: '11' });
    const locked = await factoryFee.withdrawFees(requestId);
    assert.equal(locked.feeRecipient, feeRecipient.address);
    assert.equal(locked.feeZAmount, baseFee);

    const [, , , , , , , , , altRecipient] = await ethers.getSigners();
    await send(factoryFee.connect(deployer).setDefaultFeeRecipient(altRecipient.address));
    await send(factoryFee.connect(deployer).setFeeRecipient(chainId, altRecipient.address));

    const oldBefore = await zToken.balanceOf(feeRecipient.address);
    const newBefore = await zToken.balanceOf(altRecipient.address);
    const destHash = encodeText('0xf12-recipient');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));

    assert.equal(await zToken.balanceOf(feeRecipient.address), oldBefore + baseFee);
    assert.equal(await zToken.balanceOf(altRecipient.address), newBefore);
  });

  it('F13: soft-batch execute still applies locked deposit fee split', async function () {
    const { requestId, zAmount } = await createApprovedDeposit(env, { amount: '16', execute: false });
    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const faBefore = await zToken.balanceOf(fundingAccount.target);

    await send(endpoint.connect(executor).executeRequests([requestId], false));

    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
    assert.equal(await zToken.balanceOf(fundingAccount.target), faBefore + (zAmount - baseFee));
  });

  it('F14: 1-wei base fee is locked and charged on deposit (not skipped as dust)', async function () {
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [1n]));
    env.baseFee = 1n;

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const { zAmount } = await createApprovedDeposit(env, { amount: '5' });

    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + 1n);
    assert.equal(await zToken.balanceOf(fundingAccount.target), zAmount - 1n);
  });

  it('F15: direct endpoint withdraw (not via FA) locks and settles exact getFee', async function () {
    await runDeposit(env);
    // Pull zTokens to user wallet first.
    const zAmount = toZAmount('13');
    await send(fundingAccount.connect(user).withdraw(zToken.target, zAmount));

    const feeFactoryBefore = await zToken.balanceOf(factoryFee.target);
    const requestId = await endpoint.totalRequests();
    await send(zToken.connect(user).approve(endpoint.target, zAmount));
    await send(
      endpoint.connect(user).reqWithdrawZToken({
        chainId,
        zToken: zToken.target,
        withdrawDestination: encodeText(env.accounts.destination.address),
        zAmount,
        maxFee: baseFee,
      }),
    );

    assert.equal(await zToken.balanceOf(factoryFee.target), feeFactoryBefore + baseFee);
    const locked = await factoryFee.withdrawFees(requestId);
    assert.equal(locked.feeZAmount, baseFee);

    await approveDirect(env.contracts, env.accounts.validators, requestId);
    await send(endpoint.connect(executor).executeRequests([requestId], true));

    const feeBefore = await zToken.balanceOf(feeRecipient.address);
    const destHash = encodeText('0xf15-direct');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, destHash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, destHash));
    assert.equal(await zToken.balanceOf(feeRecipient.address), feeBefore + baseFee);
  });
});
