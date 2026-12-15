// yarn test test/validation_batch_router.test.js
// Priority 2 — ValidationBatchRouter + ZipperEndpoint vote/quorum hypotheses (V1+)
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const {
  VALIDATION_APPROVED,
  VALIDATION_REJECTED,
  NO_REASON,
  REJECT_REASON,
  createApprovedDeposit,
  createWithdraw,
  expectRevert,
  toZAmount,
} = require('./helpers/endpoint');

const VOTE_DEADLINE_SECONDS = 10 * 60;

const voteDomain = async (validationBatchRouter) => {
  const { chainId } = await ethers.provider.getNetwork();
  return {
    name: 'ValidationBatchRouter',
    version: '1.0.0',
    chainId,
    verifyingContract: validationBatchRouter.target,
  };
};

const voteTypes = {
  ValidationVote: [
    { name: 'requestId', type: 'uint256' },
    { name: 'accept', type: 'bool' },
    { name: 'deadline', type: 'uint256' },
    { name: 'reasonCode', type: 'uint16' },
  ],
};

const signVote = async (validator, validationBatchRouter, vote) => {
  const signature = await validator.signTypedData(await voteDomain(validationBatchRouter), voteTypes, vote);
  return { ...vote, signature };
};

const pendingWithdraw = async (env) => {
  const { runDeposit } = require('../scripts/flow_local');
  // Fund once per describe via caller; here assume funded.
  const requestId = await env.contracts.endpoint.totalRequests();
  const request = {
    chainId: env.chainId,
    zToken: env.zToken.target,
    withdrawDestination: encodeText(env.accounts.destination.address),
    zAmount: toZAmount('8'),
    maxFee: env.baseFee,
  };
  await send(env.contracts.fundingAccount.connect(env.accounts.user).withdrawToChain(request));
  return requestId;
};

describe('ValidationBatchRouter + vote quorum (Priority 2)', function () {
  let env;
  let endpoint;
  let validationBatchRouter;
  let validators;
  let user;
  let deployer;

  beforeEach(async function () {
    env = await deployLocal();
    ({ endpoint, validationBatchRouter } = env.contracts);
    ({ validators, user, deployer } = env.accounts);
    // Fund user for withdraw-based vote tests.
    const { runDeposit } = require('../scripts/flow_local');
    await runDeposit(env);
  });

  it('V1: three distinct approvals of quorum 4 finalize APPROVED (not fewer)', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const base = { requestId, accept: true, deadline, reasonCode: NO_REASON };

    // Two approvals must leave the request pending.
    const two = [];
    for (const v of validators.slice(0, 2)) two.push(await signVote(v, validationBatchRouter, base));
    await send(validationBatchRouter.connect(user).validateRequestsBySig(two, true));
    assert.equal((await endpoint.validationStatuses(requestId)).status, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 2n);

    // Third distinct validator tips 2/3 of quorum 4.
    const third = [await signVote(validators[2], validationBatchRouter, base)];
    await send(validationBatchRouter.connect(user).validateRequestsBySig(third, true));
    assert.equal((await endpoint.validationStatuses(requestId)).status, VALIDATION_APPROVED);
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 3n);
  });

  it('V2: two distinct rejections of quorum 4 finalize REJECTED; one is not enough', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const base = { requestId, accept: false, deadline, reasonCode: REJECT_REASON };

    const one = [await signVote(validators[0], validationBatchRouter, base)];
    await send(validationBatchRouter.connect(user).validateRequestsBySig(one, true));
    assert.equal((await endpoint.validationStatuses(requestId)).status, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).rejectCount, 1n);

    const two = [await signVote(validators[1], validationBatchRouter, base)];
    await send(validationBatchRouter.connect(user).validateRequestsBySig(two, true));
    assert.equal((await endpoint.validationStatuses(requestId)).status, VALIDATION_REJECTED);
    assert.equal((await endpoint.validationStatuses(requestId)).rejectCount, 2n);
  });

  it('V3: replaying the same approval signature does not double-count', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const vote = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline,
      reasonCode: NO_REASON,
    });

    await send(validationBatchRouter.connect(user).validateRequestsBySig([vote], true));
    // Soft batch: second submission skipped (already voted).
    const bitmap = await validationBatchRouter.connect(user).validateRequestsBySig.staticCall([vote], false);
    await send(validationBatchRouter.connect(user).validateRequestsBySig([vote], false));
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);
    assert.equal(bitmap[0] & 1n, 0n);
  });

  it('V4: duplicate validator signatures in one requireSuccess batch revert and apply nothing', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const vote = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline,
      reasonCode: NO_REASON,
    });

    await expectRevert(
      validationBatchRouter.connect(user).validateRequestsBySig([vote, vote], true),
      'ValidationVoteNotApplied',
    );
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).status, 0n);
  });

  it('V5: signature from a non-validator must not count', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const stranger = env.accounts.sender;
    const bad = await signVote(stranger, validationBatchRouter, {
      requestId,
      accept: true,
      deadline,
      reasonCode: NO_REASON,
    });

    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([bad], true), 'ValidationVoteNotApplied');
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 0n);
  });

  it('V6: removed validator signature is skipped; prior vote still counts once', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const base = { requestId, accept: true, deadline, reasonCode: NO_REASON };

    await send(
      validationBatchRouter.connect(user).validateRequestsBySig([await signVote(validators[0], validationBatchRouter, base)], true),
    );
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);

    // Lower quorum threshold first so we can remove a validator (threshold must stay <= count).
    await send(endpoint.connect(deployer).setValidationQuorumThreshold(3));
    await send(endpoint.connect(deployer).setValidator([validators[0].address], false));
    assert.equal(await endpoint.validators(validators[0].address), false);

    // Snapshot for this request is still 4; removed validator cannot add another vote.
    const replay = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline: deadline + 100,
      reasonCode: NO_REASON,
    });
    const bitmap = await validationBatchRouter.connect(user).validateRequestsBySig.staticCall([replay], false);
    await send(validationBatchRouter.connect(user).validateRequestsBySig([replay], false));
    assert.equal(bitmap[0] & 1n, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);

    // Two more current validators → still need 3 of snapshotted 4; not approved with only 1+2 if we only add 1 more...
    await send(
      validationBatchRouter
        .connect(user)
        .validateRequestsBySig(
          [
            await signVote(validators[1], validationBatchRouter, base),
            await signVote(validators[2], validationBatchRouter, base),
          ],
          true,
        ),
    );
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 3n);
    assert.equal((await endpoint.validationStatuses(requestId)).status, VALIDATION_APPROVED);
  });

  it('V7: quorum snapshot ignores later threshold reduction (still need 3 of 4)', async function () {
    const requestId = await pendingWithdraw(env);
    assert.equal(await endpoint.validationQuorums(requestId), 4n);

    await send(endpoint.connect(deployer).setValidationQuorumThreshold(3));
    assert.equal(await endpoint.validationQuorumThreshold(), 3n);
    assert.equal(await endpoint.validationQuorums(requestId), 4n);

    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const base = { requestId, accept: true, deadline, reasonCode: NO_REASON };

    // 2 approvals would be enough for live threshold 3, but snapshot is 4 → still pending.
    await send(
      validationBatchRouter
        .connect(user)
        .validateRequestsBySig(
          [await signVote(validators[0], validationBatchRouter, base), await signVote(validators[1], validationBatchRouter, base)],
          true,
        ),
    );
    assert.equal((await endpoint.validationStatuses(requestId)).status, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 2n);

    await send(
      validationBatchRouter.connect(user).validateRequestsBySig([await signVote(validators[2], validationBatchRouter, base)], true),
    );
    assert.equal((await endpoint.validationStatuses(requestId)).status, VALIDATION_APPROVED);
  });

  it('V8: expired deadline does not count; deadline == block.timestamp does', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');

    const expired = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline: timestamp - 1,
      reasonCode: NO_REASON,
    });
    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([expired], true), 'ExpiredDeadline');

    // Mine no extra block; use deadline == current timestamp after a new block so equality holds.
    await ethers.provider.send('evm_mine', []);
    const { timestamp: ts2 } = await ethers.provider.getBlock('latest');
    const exact = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline: ts2,
      reasonCode: NO_REASON,
    });
    // Advance to exactly ts2 is already now; next tx may be ts2 or ts2+1 depending on automine.
    // Use a fresh deadline a few seconds ahead and warp to equal it.
    const target = ts2 + 5;
    const exact2 = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline: target,
      reasonCode: NO_REASON,
    });
    await ethers.provider.send('evm_setNextBlockTimestamp', [target]);
    await send(validationBatchRouter.connect(user).validateRequestsBySig([exact2], true));
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);
  });

  it('V9: accept with nonzero reasonCode is skipped; reject with reason 0 is skipped', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;

    const badAccept = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline,
      reasonCode: REJECT_REASON,
    });
    const badReject = await signVote(validators[1], validationBatchRouter, {
      requestId,
      accept: false,
      deadline,
      reasonCode: NO_REASON,
    });

    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([badAccept], true), 'ValidationVoteNotApplied');
    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([badReject], true), 'ValidationVoteNotApplied');
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 0n);
    assert.equal((await endpoint.validationStatuses(requestId)).rejectCount, 0n);
  });

  it('V10: forged / empty / wrong-domain signatures do not count', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;
    const voteBody = { requestId, accept: true, deadline, reasonCode: NO_REASON };

    await expectRevert(
      validationBatchRouter.connect(user).validateRequestsBySig([{ ...voteBody, signature: '0x' }], true),
      'InvalidSignature',
    );

    // Sign with wrong EIP-712 verifyingContract (endpoint instead of router).
    const { chainId } = await ethers.provider.getNetwork();
    const wrongDomain = {
      name: 'ValidationBatchRouter',
      version: '1.0.0',
      chainId,
      verifyingContract: endpoint.target,
    };
    const wrongSig = await validators[0].signTypedData(wrongDomain, voteTypes, voteBody);
    await expectRevert(
      validationBatchRouter.connect(user).validateRequestsBySig([{ ...voteBody, signature: wrongSig }], true),
      'ValidationVoteNotApplied',
    );
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 0n);
  });

  it('V11: direct validateRequest + router signature cannot double-count same validator', async function () {
    const requestId = await pendingWithdraw(env);
    await send(endpoint.connect(validators[0]).validateRequest(requestId, true, NO_REASON));
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);

    const { timestamp } = await ethers.provider.getBlock('latest');
    const signed = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline: timestamp + VOTE_DEADLINE_SECONDS,
      reasonCode: NO_REASON,
    });
    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([signed], true), 'ValidationVoteNotApplied');
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);
  });

  it('V12: accept then conflicting reject signature for same validator — first wins only', async function () {
    const requestId = await pendingWithdraw(env);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const deadline = timestamp + VOTE_DEADLINE_SECONDS;

    const accept = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: true,
      deadline,
      reasonCode: NO_REASON,
    });
    const reject = await signVote(validators[0], validationBatchRouter, {
      requestId,
      accept: false,
      deadline,
      reasonCode: REJECT_REASON,
    });

    await send(validationBatchRouter.connect(user).validateRequestsBySig([accept], true));
    await expectRevert(validationBatchRouter.connect(user).validateRequestsBySig([reject], true), 'ValidationVoteNotApplied');
    assert.equal((await endpoint.validationStatuses(requestId)).approveCount, 1n);
    assert.equal((await endpoint.validationStatuses(requestId)).rejectCount, 0n);
    assert.equal(await endpoint.validatorApprovals(requestId, validators[0].address), 1n); // APPROVED
  });
});
