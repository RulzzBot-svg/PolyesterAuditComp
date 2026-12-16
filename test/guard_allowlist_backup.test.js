// yarn test test/guard_allowlist_backup.test.js
// White-hat local: GuardRegistry / FundingAccount allowlist backup hypotheses (G1+)
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  SEMANTIC,
  emptyApproval,
  signGuardApproval,
  initGuardSigner,
  encodeAddressText,
} = require('./helpers/funding');

const expectRevert = async (promise, label) => {
  let reverted = false;
  try {
    await promise;
  } catch {
    reverted = true;
  }
  assert.equal(reverted, true, label || 'expected revert');
};

describe('Guard / allowlist backup hypotheses (local white-hat)', function () {
  let env;
  let user;
  let delegate;
  let stranger;
  let destination;
  let fundingAccount;
  let guardRegistry;
  let zToken;
  let uAssetId;
  let chainId;
  let baseFee;
  let guardSigner;

  beforeEach(async function () {
    env = await deployLocal();
    await runDeposit(env);
    ({ user, destination } = env.accounts);
    delegate = env.accounts.sender;
    stranger = env.accounts.vault;
    guardSigner = env.accounts.validators[0];
    ({ fundingAccount, guardRegistry } = env.contracts);
    ({ zToken, uAssetId, chainId, baseFee } = env);

    await initGuardSigner(guardRegistry, user, guardSigner);
  });

  it('G1: rotateSigner without current-signer approval must revert', async function () {
    const newSigner = env.accounts.validators[1];
    await expectRevert(
      guardRegistry.connect(user).rotateSigner(newSigner.address, emptyApproval()),
      'G1 empty approval',
    );
    assert.equal(await guardRegistry.signerOf(user.address), guardSigner.address);
  });

  it('G2: rotateSigner with valid approval from current signer succeeds', async function () {
    const newSigner = env.accounts.validators[1];
    const nonce = await guardRegistry.nonceOf(user.address, 0);
    const { timestamp } = await ethers.provider.getBlock('latest');
    const { chainId: hhChainId } = await ethers.provider.getNetwork();
    const paramsHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address'], [guardSigner.address, newSigner.address]),
    );
    const types = {
      Approval: [
        { name: 'account', type: 'address' },
        { name: 'target', type: 'address' },
        { name: 'selector', type: 'bytes4' },
        { name: 'paramsHash', type: 'bytes32' },
        { name: 'nonceSpace', type: 'uint192' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    };
    const deadline = BigInt(timestamp) + 3600n;
    const value = {
      account: user.address,
      target: guardRegistry.target,
      selector: guardRegistry.interface.getFunction('rotateSigner').selector,
      paramsHash,
      nonceSpace: 0n,
      nonce,
      deadline,
    };
    const signature = await guardSigner.signTypedData(
      { name: 'GuardRegistry', version: '1', chainId: hhChainId, verifyingContract: guardRegistry.target },
      types,
      value,
    );
    await send(guardRegistry.connect(user).rotateSigner(newSigner.address, { nonceSpace: 0n, deadline, signature }));
    assert.equal(await guardRegistry.signerOf(user.address), newSigner.address);
  });

  it('G3: delegate cannot withdrawToChain outside required external allowlist', async function () {
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
    const textDest = encodeAddressText(destination.address);
    const addParamsHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [textDest]]),
    );
    const addApproval = await signGuardApproval({
      signer: guardSigner,
      account: user.address,
      fundingAccount,
      guardRegistry,
      selector: SEMANTIC.addAllowedExternalDestinations,
      paramsHash: addParamsHash,
    });
    await send(fundingAccount.connect(user).addAllowedExternalDestinations(chainId, [textDest], addApproval));
    await send(fundingAccount.connect(user).setDelegate(delegate.address, true));

    const badDest = encodeAddressText(stranger.address);
    const request = {
      chainId,
      zToken: zToken.target,
      withdrawDestination: badDest,
      zAmount: ethers.parseUnits('5', 18),
      maxFee: baseFee,
    };
    await expectRevert(fundingAccount.connect(delegate).withdrawToChainFrom(user.address, request), 'G3 bad dest');
  });

  it('G4: account itself cannot transfer outside required internal allowlist', async function () {
    await send(fundingAccount.connect(user).setInternalAccountAllowlistRequired(true, emptyApproval()));
    const amount = ethers.parseUnits('1', 18);
    await expectRevert(fundingAccount.connect(user).transfer(stranger.address, uAssetId, amount), 'G4');
  });

  it('G5: replayed guard approval nonce must not disable allowlist twice / after use', async function () {
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
    const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bool'], [false]));
    const approval = await signGuardApproval({
      signer: guardSigner,
      account: user.address,
      fundingAccount,
      guardRegistry,
      selector: SEMANTIC.setExternalDestinationAllowlistRequired,
      paramsHash,
    });
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(false, approval));
    assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), false);

    // Re-enable, then replay old approval — must fail (nonce consumed).
    await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
    await expectRevert(
      fundingAccount.connect(user).setExternalDestinationAllowlistRequired(false, approval),
      'G5 replay',
    );
    assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), true);
  });

  it('G6: FundingAccount approval must not work as rotateSigner approval (target/selector bind)', async function () {
    const newSigner = env.accounts.validators[1];
    // Sign a FA allowlist-disable style approval, try to feed it to rotateSigner.
    const paramsHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address'], [guardSigner.address, newSigner.address]),
    );
    const faApproval = await signGuardApproval({
      signer: guardSigner,
      account: user.address,
      fundingAccount,
      guardRegistry,
      selector: SEMANTIC.setExternalDestinationAllowlistRequired,
      paramsHash,
    });
    await expectRevert(guardRegistry.connect(user).rotateSigner(newSigner.address, faApproval), 'G6 cross-target');
  });
});
