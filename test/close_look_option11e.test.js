// yarn test test/close_look_option11e.test.js
// Close-look audit tests: createZToken signature binding and address-encoding edges.
// Local Hardhat only. Each test asserts the protective behaviour.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const { SEMANTIC, emptyApproval, signGuardApproval, initGuardSigner } = require('./helpers/funding');

const revertsWith = async (promise, name) => {
  try {
    await promise;
  } catch (e) {
    const text = [e.message, e.shortMessage, e.reason].filter(Boolean).join(' ');
    if (name) assert.match(text, new RegExp(name));
    return true;
  }
  return false;
};

const ZTOKEN_TYPES = {
  ZipperFactoryToken: [
    { name: 'requester', type: 'address' },
    { name: 'chainId', type: 'uint16' },
    { name: 'rawToken', type: 'string' },
    { name: 'name', type: 'string' },
    { name: 'symbol', type: 'string' },
    { name: 'description', type: 'string' },
    { name: 'deadline', type: 'uint256' },
  ],
};

describe('Close look — createZToken + encoding edges (local)', function () {
  let env;
  let factoryToken;
  let factoryChain;
  let deployer;
  let outsider;
  let chainId;

  const signCreate = async (signer, { requester, rawToken, deadlineOffset = 300, chain = chainId, name = 'T', symbol = 'zT' }) => {
    const { chainId: hhChainId } = await ethers.provider.getNetwork();
    const { timestamp } = await ethers.provider.getBlock('latest');
    const value = { requester, chainId: chain, rawToken, name, symbol, description: '', deadline: timestamp + deadlineOffset };
    const domain = { name: 'ZipperFactoryToken', version: '1.0.0', chainId: hhChainId, verifyingContract: factoryToken.target };
    return { value, signature: await signer.signTypedData(domain, ZTOKEN_TYPES, value) };
  };

  const create = (caller, { value, signature }) =>
    factoryToken.connect(caller).createZToken(value.chainId, value.rawToken, value.name, value.symbol, value.description, value.deadline, signature);

  beforeEach(async function () {
    env = await deployLocal();
    ({ factoryToken, factoryChain } = env.contracts);
    ({ deployer } = env.accounts);
    ({ chainId } = env);
    const signers = await ethers.getSigners();
    outsider = signers[signers.length - 1];
  });

  describe('T — createZToken', function () {
    it('T1: signature from an address without CREATE_TOKEN_ROLE is refused', async function () {
      const rawToken = ethers.Wallet.createRandom().address;
      const signed = await signCreate(outsider, { requester: outsider.address, rawToken });
      assert.equal(await revertsWith(create(outsider, signed), 'InvalidRole'), true);
    });

    it('T2: a valid role signature cannot be used by a different caller (requester bound)', async function () {
      const rawToken = ethers.Wallet.createRandom().address;
      const signed = await signCreate(deployer, { requester: deployer.address, rawToken });
      assert.equal(await revertsWith(create(outsider, signed), 'InvalidRole'), true);
    });

    it('T3: replaying a used signature cannot create a second zToken for the same source token', async function () {
      const rawToken = ethers.Wallet.createRandom().address;
      const signed = await signCreate(deployer, { requester: deployer.address, rawToken });
      await send(create(deployer, signed));
      assert.equal(await revertsWith(create(deployer, signed), 'ZTokenAlreadyExists'), true);
    });

    it('T4: upper-case spelling of an existing source token maps to the same key and is refused', async function () {
      const lower = env.sToken.target.toLowerCase();
      const upper = '0x' + lower.slice(2).toUpperCase();
      const signed = await signCreate(deployer, { requester: deployer.address, rawToken: upper });
      assert.equal(await revertsWith(create(deployer, signed), 'ZTokenAlreadyExists'), true);
    });

    it('T5: deadline beyond the 15-minute window is refused; expired deadline is refused', async function () {
      const rawToken = ethers.Wallet.createRandom().address;
      const far = await signCreate(deployer, { requester: deployer.address, rawToken, deadlineOffset: 16 * 60 });
      assert.equal(await revertsWith(create(deployer, far), 'InvalidDeadline'), true);
      const past = await signCreate(deployer, { requester: deployer.address, rawToken, deadlineOffset: -1 });
      assert.equal(await revertsWith(create(deployer, past), 'ExpiredDeadline'), true);
    });

    it('T6: signature for one chain id cannot create a token on another chain id', async function () {
      await send(
        factoryChain.upsertChain(7, { chainName: 'Other EVM', isCaseSensitive: false, minAddressLength: 42, maxAddressLength: 42, isEnabled: true }),
      );
      const rawToken = ethers.Wallet.createRandom().address;
      const signed = await signCreate(deployer, { requester: deployer.address, rawToken, chain: chainId });
      const tampered = { ...signed, value: { ...signed.value, chainId: 7 } };
      assert.equal(await revertsWith(create(deployer, tampered), 'InvalidRole'), true);
    });
  });

  describe('E — address encoding edges', function () {
    it('E1: non-canonical (upper-case) EVM address is refused as a withdraw destination', async function () {
      await runDeposit(env);
      const { fundingAccount } = env.contracts;
      const { user, destination } = env.accounts;
      const upper = ethers.hexlify(ethers.toUtf8Bytes('0x' + destination.address.slice(2).toUpperCase()));
      const request = { chainId, zToken: env.zToken.target, withdrawDestination: upper, zAmount: ethers.parseUnits('5', 18), maxFee: env.baseFee };
      assert.equal(await revertsWith(fundingAccount.connect(user).withdrawToChain(request), 'InvalidWithdrawDestination'), true);
    });

    it('E2: tag variants are distinct bytes — allowlisting "addr:123" does not allow "addr:0123" or bare "addr"', async function () {
      await send(
        factoryChain.upsertChain(9, { chainName: 'Tagged', isCaseSensitive: true, minAddressLength: 5, maxAddressLength: 60, isEnabled: true }),
      );
      const tagged = ethers.toUtf8Bytes('rTestAddr1:123');
      const padded = ethers.toUtf8Bytes('rTestAddr1:0123');
      const bare = ethers.toUtf8Bytes('rTestAddr1');
      assert.equal(await factoryChain.validateEncodedAddress(9, tagged), true);
      assert.equal(await factoryChain.validateEncodedAddress(9, padded), true);
      assert.equal(await factoryChain.validateEncodedAddress(9, ethers.toUtf8Bytes('rTestAddr1:12a')), false);
      assert.equal(await factoryChain.validateEncodedAddress(9, ethers.toUtf8Bytes(':123')), false);

      await runDeposit(env);
      const { fundingAccount, guardRegistry } = env.contracts;
      const { user } = env.accounts;
      const guardSigner = env.accounts.validators[0];
      await initGuardSigner(guardRegistry, user, guardSigner);
      await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
      const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [9, [tagged]]));
      const approval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.addAllowedExternalDestinations,
        paramsHash,
      });
      await send(fundingAccount.connect(user).addAllowedExternalDestinations(9, [tagged], approval));

      for (const dest of [padded, bare]) {
        const request = { chainId: 9, zToken: env.zToken.target, withdrawDestination: dest, zAmount: ethers.parseUnits('5', 18), maxFee: env.baseFee };
        assert.equal(await revertsWith(fundingAccount.connect(user).withdrawToChain(request), 'AllowlistMismatch'), true);
      }
    });

    it('E3: allowlist entries are per chain id — an entry on chain 2 does not open chain 7', async function () {
      await send(
        factoryChain.upsertChain(7, { chainName: 'Other EVM', isCaseSensitive: false, minAddressLength: 42, maxAddressLength: 42, isEnabled: true }),
      );
      await send(factoryChain.setAddressFamily(7, 1));
      await runDeposit(env);
      const { fundingAccount, guardRegistry } = env.contracts;
      const { user, destination } = env.accounts;
      const guardSigner = env.accounts.validators[0];
      await initGuardSigner(guardRegistry, user, guardSigner);
      await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
      const dest = encodeText(destination.address);
      const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [dest]]));
      const approval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.addAllowedExternalDestinations,
        paramsHash,
      });
      await send(fundingAccount.connect(user).addAllowedExternalDestinations(chainId, [dest], approval));

      const request = { chainId: 7, zToken: env.zToken.target, withdrawDestination: dest, zAmount: ethers.parseUnits('5', 18), maxFee: env.baseFee };
      assert.equal(await revertsWith(fundingAccount.connect(user).withdrawToChain(request), 'NoAllowlistSet'), true);
    });
  });
});
