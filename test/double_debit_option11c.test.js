// yarn test test/double_debit_option11c.test.js
// High impact check: "One withdrawal burning or debiting the user's zTokens more than once."
// Local Hardhat audit tests. Each test snapshots every balance a withdrawal touches and
// asserts the user is debited exactly once, for exactly the requested amount.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  EXECUTION_DISTRIBUTED,
  EXECUTION_REFUNDED,
  EXECUTION_FAILED,
  approveDirect,
  rejectDirect,
  createApprovedDeposit,
  toZAmount,
} = require('./helpers/endpoint');

describe('Option 11c — one withdrawal must not debit twice (local)', function () {
  let env;
  let endpoint;
  let factoryFee;
  let fundingAccount;
  let zToken;
  let uAssetId;
  let chainId;
  let baseFee;
  let deployer;
  let user;
  let executor;
  let destination;

  const snapshot = async () => ({
    userU: await fundingAccount.accountUBalances(user.address, uAssetId),
    poolU: await fundingAccount.poolUBalances(uAssetId),
    poolZ: await fundingAccount.poolZBalances(zToken.target),
    faZ: await zToken.balanceOf(fundingAccount.target),
    userWallet: await zToken.balanceOf(user.address),
    endpointZ: await zToken.balanceOf(endpoint.target),
    feeFactoryZ: await zToken.balanceOf(factoryFee.target),
    supply: await zToken.totalSupply(),
    allowance: await zToken.allowance(fundingAccount.target, endpoint.target),
  });

  const request = (zAmount, overrides = {}) => ({
    chainId,
    zToken: zToken.target,
    withdrawDestination: encodeText(destination.address),
    zAmount,
    maxFee: baseFee,
    ...overrides,
  });

  const assertSingleDebit = (before, after, zAmount, fee) => {
    assert.equal(before.userU - after.userU, zAmount, 'user uAsset debit');
    assert.equal(before.poolU - after.poolU, zAmount, 'pool uAsset debit');
    assert.equal(before.poolZ - after.poolZ, zAmount, 'pool zToken debit');
    assert.equal(before.faZ - after.faZ, zAmount, 'FundingAccount zToken outflow');
    assert.equal(after.userWallet, before.userWallet, 'user wallet untouched');
    assert.equal(after.endpointZ - before.endpointZ, zAmount - fee, 'endpoint holds net');
    assert.equal(after.feeFactoryZ - before.feeFactoryZ, fee, 'fee factory holds fee');
    assert.equal(after.allowance, 0n, 'no leftover allowance to endpoint');
  };

  beforeEach(async function () {
    env = await deployLocal();
    await runDeposit(env);
    ({ endpoint, factoryFee, fundingAccount } = env.contracts);
    ({ zToken, uAssetId, chainId, baseFee } = env);
    ({ deployer, user, executor, destination } = env.accounts);
  });

  it('D1: withdrawToChain debits exactly zAmount once', async function () {
    const zAmount = toZAmount('20');
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(zAmount)));
    assertSingleDebit(before, await snapshot(), zAmount, baseFee);
  });

  it('D2: delegate withdrawToChainFrom debits exactly zAmount once', async function () {
    const delegate = env.accounts.sender;
    await send(fundingAccount.connect(user).setDelegate(delegate.address, true));
    const zAmount = toZAmount('17');
    const before = await snapshot();
    await send(fundingAccount.connect(delegate).withdrawToChainFrom(user.address, request(zAmount)));
    assertSingleDebit(before, await snapshot(), zAmount, baseFee);
  });

  it('D3: allowed-app appWithdrawToChain debits exactly zAmount once', async function () {
    const app = await ethers.deployContract('MockWithdrawOnDepositApp', [fundingAccount.target]);
    await app.waitForDeployment();
    await send(fundingAccount.connect(deployer).setAllowedApp(app.target, true));
    await send(fundingAccount.connect(deployer).setAppAllowedUAssets(app.target, [uAssetId], true));

    const zAmount = toZAmount('15');
    const before = await snapshot();
    await send(app.withdrawToChain(user.address, request(zAmount)));
    assertSingleDebit(before, await snapshot(), zAmount, baseFee);
  });

  it('D4: zero fee — debit equals zAmount, endpoint holds all of it', async function () {
    await send(factoryFee.connect(deployer).setBaseFeesBatch([chainId], [zToken.target], [0]));
    const zAmount = toZAmount('9');
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(zAmount, { maxFee: 0 })));
    assertSingleDebit(before, await snapshot(), zAmount, 0n);
  });

  it('D5: two back-to-back withdrawals debit the sum, never more', async function () {
    const a = toZAmount('11');
    const b = toZAmount('13');
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(a)));
    await send(fundingAccount.connect(user).withdrawToChain(request(b)));
    const after = await snapshot();
    assert.equal(before.userU - after.userU, a + b);
    assert.equal(before.faZ - after.faZ, a + b);
    assert.equal(after.endpointZ - before.endpointZ, a + b - 2n * baseFee);
  });

  it('D6: full lifecycle (fulfill) — burn equals net, no second debit anywhere', async function () {
    const zAmount = toZAmount('19');
    const requestId = await endpoint.totalRequests();
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(zAmount)));
    await approveDirect(env.contracts, env.accounts.validators, requestId);
    await send(endpoint.connect(executor).executeRequests([requestId], true));
    const hash = encodeText('0xd6-fulfill');
    await send(endpoint.connect(executor).commitWithdrawTxHash(requestId, hash));
    await send(endpoint.connect(executor).fulfillWithdrawRequest(requestId, hash));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_DISTRIBUTED);

    const after = await snapshot();
    assert.equal(before.userU - after.userU, zAmount);
    assert.equal(before.supply - after.supply, zAmount - baseFee, 'only net burned');
    assert.equal(after.endpointZ, before.endpointZ, 'endpoint back to start');
    assert.equal(after.userWallet, before.userWallet);
  });

  it('D7: validation-rejected refund — user debited once, net returned to wallet (IB3/IB4)', async function () {
    const zAmount = toZAmount('16');
    const requestId = await endpoint.totalRequests();
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(zAmount)));
    await rejectDirect(env.contracts, env.accounts.validators, requestId);
    await send(endpoint.connect(executor).refundWithdrawRequest(requestId));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_REFUNDED);

    const after = await snapshot();
    assert.equal(before.userU - after.userU, zAmount);
    assert.equal(after.userWallet - before.userWallet, zAmount - baseFee);
    assert.equal(after.supply, before.supply, 'nothing burned on refund');
  });

  it('D8: failed withdrawal — user debited once, net to recovery (IB5), nothing else taken', async function () {
    const zAmount = toZAmount('14');
    const requestId = await endpoint.totalRequests();
    const before = await snapshot();
    await send(fundingAccount.connect(user).withdrawToChain(request(zAmount)));
    await approveDirect(env.contracts, env.accounts.validators, requestId);
    await send(endpoint.connect(executor).executeRequests([requestId], true));
    await send(endpoint.connect(executor).failWithdrawRequest(requestId, 1));
    assert.equal((await endpoint.executionStatuses(requestId)).status, EXECUTION_FAILED);

    const after = await snapshot();
    assert.equal(before.userU - after.userU, zAmount);
    assert.equal(after.userWallet, before.userWallet);
    assert.equal(after.endpointZ, before.endpointZ);
  });

  it('D9: app starting a withdrawal inside the routed-deposit callback cannot debit (or credit) twice', async function () {
    const app = await ethers.deployContract('MockWithdrawOnDepositApp', [fundingAccount.target]);
    await app.waitForDeployment();
    await send(fundingAccount.connect(deployer).setAllowedApp(app.target, true));
    await send(fundingAccount.connect(deployer).setAppAllowedUAssets(app.target, [uAssetId], true));
    await send(fundingAccount.connect(user).setUAssetReceiver(app.target));
    await send(app.arm(request(toZAmount('30'))));

    const before = await snapshot();
    const reqCountBefore = await endpoint.totalRequests();
    const { zAmount } = await createApprovedDeposit(env, { amount: '50' });

    const after = await snapshot();
    // Deposit request + nothing else: the nested withdrawal must not have been created.
    assert.equal(await endpoint.totalRequests(), reqCountBefore + 1n);
    assert.equal(await app.lastWithdrawSucceeded(), false);
    assert.equal(after.userU - before.userU, zAmount - baseFee, 'credited once, not debited');
    assert.equal(after.endpointZ, before.endpointZ);
  });

  it('D10: withdrawToChain cannot overdraw — debit above balance reverts with no state change', async function () {
    const before = await snapshot();
    let reverted = false;
    try {
      await send(fundingAccount.connect(user).withdrawToChain(request(before.userU + 1n)));
    } catch {
      reverted = true;
    }
    assert.equal(reverted, true);
    const after = await snapshot();
    assert.deepEqual(after, before);
  });
});
