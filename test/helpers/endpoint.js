// Helpers for ZipperEndpoint deposit/withdraw local hypothesis tests (CommonJS / Hardhat 2).
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { encodeText, send } = require('../../scripts/deploy_local');

const VALIDATION_APPROVED = 1n;
const VALIDATION_REJECTED = 2n;
const EXECUTION_PENDING = 0n;
const EXECUTION_PROCESSING = 1n;
const EXECUTION_DISTRIBUTED = 2n;
const EXECUTION_REFUNDED = 3n;
const EXECUTION_FAILED = 4n;
const EXECUTION_FULFILLING = 5n;
const EXECUTION_REJECTED = 6n;
const NO_REASON = 0;
const REJECT_REASON = 1;
const VOTE_DEADLINE_SECONDS = 10 * 60;

const toZAmount = (amount) => ethers.parseUnits(String(amount), 18);

const approveDirect = async (contracts, validators, requestId) => {
  for (const validator of validators.slice(0, 3)) {
    await send(contracts.endpoint.connect(validator).validateRequest(requestId, true, NO_REASON));
  }
  assert.equal((await contracts.endpoint.validationStatuses(requestId)).status, VALIDATION_APPROVED);
};

const rejectDirect = async (contracts, validators, requestId) => {
  // Quorum 4 → reject needs rejectCount*3 >= 4 → 2 rejecting votes.
  for (const validator of validators.slice(0, 2)) {
    await send(contracts.endpoint.connect(validator).validateRequest(requestId, false, REJECT_REASON));
  }
  assert.equal((await contracts.endpoint.validationStatuses(requestId)).status, VALIDATION_REJECTED);
};

const approveBySignature = async (contracts, validators, relayingAccount, requestId) => {
  const { validationBatchRouter } = contracts;
  const { chainId } = await ethers.provider.getNetwork();
  const { timestamp } = await ethers.provider.getBlock('latest');
  const domain = {
    name: 'ValidationBatchRouter',
    version: '1.0.0',
    chainId,
    verifyingContract: validationBatchRouter.target,
  };
  const types = {
    ValidationVote: [
      { name: 'requestId', type: 'uint256' },
      { name: 'accept', type: 'bool' },
      { name: 'deadline', type: 'uint256' },
      { name: 'reasonCode', type: 'uint16' },
    ],
  };
  const vote = { requestId, accept: true, deadline: timestamp + VOTE_DEADLINE_SECONDS, reasonCode: NO_REASON };
  const votes = [];
  for (const validator of validators.slice(0, 3)) {
    votes.push({ ...vote, signature: await validator.signTypedData(domain, types, vote) });
  }
  await send(validationBatchRouter.connect(relayingAccount).validateRequestsBySig(votes, true));
  assert.equal((await contracts.endpoint.validationStatuses(requestId)).status, VALIDATION_APPROVED);
};

/**
 * Create + approve + execute one deposit. Returns requestId.
 * Ensures deposit address exists (createDepositAddress is idempotent enough for fresh deploy).
 */
const createApprovedDeposit = async (env, { amount = '100', execute = true } = {}) => {
  const { accounts, contracts, sToken, zToken, chainId } = env;
  const { relayer, executor, user, depositWallet, sender, validators } = accounts;
  const { factoryKey, depositBatchRouter, endpoint } = contracts;

  const sAmount = ethers.parseUnits(amount, await sToken.decimals());
  const zAmount = toZAmount(amount);

  try {
    await send(factoryKey.createDepositAddress(chainId, user.address, encodeText(depositWallet.address)));
  } catch {
    // Already created in this deployment — fine.
  }
  await send(sToken.transfer(sender.address, sAmount));
  const { hash } = await send(sToken.connect(sender).transfer(depositWallet.address, sAmount));

  const requestId = await endpoint.totalRequests();
  const request = {
    chainId,
    zToken: zToken.target,
    sourceAddress: encodeText(sender.address),
    depositAddress: encodeText(depositWallet.address),
    zAmount,
    sourceHashTx: encodeText(hash),
    // Unique per call so multiple deposits in one deployment don't collide on depositNonces.
    sourceHashIndex: Number(requestId),
  };
  await send(depositBatchRouter.connect(relayer).reqDepositZTokens([request], true));
  await approveBySignature(contracts, validators, user, requestId);

  if (execute) {
    await send(endpoint.connect(executor).executeRequests([requestId], true));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);
  }

  return { requestId, request, zAmount };
};

/**
 * After a funded user (runDeposit or createApprovedDeposit), create a withdraw request.
 * Optionally approve / execute to PROCESSING.
 */
const createWithdraw = async (env, { amount = '50', approve = true, execute = true } = {}) => {
  const { accounts, contracts, zToken, chainId, baseFee } = env;
  const { executor, user, destination, validators } = accounts;
  const { endpoint, fundingAccount } = contracts;

  const zAmount = toZAmount(amount);
  const requestId = await endpoint.totalRequests();
  const request = {
    chainId,
    zToken: zToken.target,
    withdrawDestination: encodeText(destination.address),
    zAmount,
    maxFee: baseFee,
  };
  await send(fundingAccount.connect(user).withdrawToChain(request));

  if (approve) {
    await approveDirect(contracts, validators, requestId);
  }
  if (approve && execute) {
    await send(endpoint.connect(executor).executeRequests([requestId], true));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_PROCESSING);
  }

  return { requestId, request, zAmount, netZAmount: zAmount - baseFee };
};

const expectRevert = async (promise, snippet) => {
  let err;
  try {
    await promise;
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected revert');
  if (snippet) {
    const text = [err.message, err.shortMessage, err.reason].filter(Boolean).join(' ');
    assert.match(text, new RegExp(snippet));
  }
};

module.exports = {
  VALIDATION_APPROVED,
  VALIDATION_REJECTED,
  EXECUTION_PENDING,
  EXECUTION_PROCESSING,
  EXECUTION_FULFILLING,
  EXECUTION_DISTRIBUTED,
  EXECUTION_REFUNDED,
  EXECUTION_REJECTED,
  EXECUTION_FAILED,
  NO_REASON,
  REJECT_REASON,
  toZAmount,
  approveDirect,
  rejectDirect,
  approveBySignature,
  createApprovedDeposit,
  createWithdraw,
  expectRevert,
  encodeText,
};
