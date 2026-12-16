// yarn test test/allowlist_option11.test.js
// Option 11 — allowlist / guard coverage hypotheses (local Hardhat audit tests).
// Each test asserts the protective behaviour. A failing assertion is a lead to check
// against the scope's Intended behaviour list before treating it as a finding.
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send } = require('../scripts/deploy_local');
const { runDeposit } = require('../scripts/flow_local');
const {
  SEMANTIC,
  emptyApproval,
  signGuardApproval,
  initGuardSigner,
  encodeAddressText,
} = require('./helpers/funding');

const reverts = async (promise) => {
  try {
    await promise;
  } catch {
    return true;
  }
  return false;
};

describe('Option 11 — allowlist / guard hypotheses (local)', function () {
  let env;
  let user;
  let destination;
  let outsider;
  let fundingAccount;
  let guardRegistry;
  let zToken;
  let uAssetId;
  let chainId;
  let baseFee;

  beforeEach(async function () {
    env = await deployLocal();
    await runDeposit(env);
    ({ user, destination } = env.accounts);
    ({ fundingAccount, guardRegistry } = env.contracts);
    ({ zToken, uAssetId, chainId, baseFee } = env);
    const signers = await ethers.getSigners();
    outsider = signers[signers.length - 1];
  });

  describe('B4 — internal allowlist vs local withdrawTo', function () {
    it('B4a: internal transfer to a non-allowlisted account is refused', async function () {
      await send(fundingAccount.connect(user).setInternalAccountAllowlistRequired(true, emptyApproval()));
      const amount = ethers.parseUnits('3', 18);
      assert.equal(await reverts(fundingAccount.connect(user).transfer(outsider.address, uAssetId, amount)), true);
    });

    // Observed: accepted. Judged intended — local withdrawals are gated by the external
    // allowlist flag (_withdraw), the internal allowlist covers transfer()/transferFrom()
    // only, and Intended behaviour 22 lists local withdrawal to a wallet as normal.
    it('B4b (observed, likely intended): only internal allowlist required — withdrawTo(outsider) is accepted', async function () {
      await send(fundingAccount.connect(user).setInternalAccountAllowlistRequired(true, emptyApproval()));
      assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), false);

      const amount = ethers.parseUnits('3', 18);
      const userUBefore = await fundingAccount.accountUBalances(user.address, uAssetId);
      const outsiderUBefore = await fundingAccount.accountUBalances(outsider.address, uAssetId);

      const withdrawRefused = await reverts(fundingAccount.connect(user).withdrawTo(outsider.address, zToken.target, amount));

      if (!withdrawRefused) {
        // Show the full path: outsider re-deposits and holds a uAsset balance it could not
        // have received through transfer().
        await send(zToken.connect(outsider).approve(fundingAccount.target, amount));
        await send(fundingAccount.connect(outsider).deposit(zToken.target, amount));
        console.log(
          '      B4b: withdrawTo accepted; outsider uAsset',
          ethers.formatUnits((await fundingAccount.accountUBalances(outsider.address, uAssetId)) - outsiderUBefore),
          '| user uAsset',
          ethers.formatUnits(userUBefore - (await fundingAccount.accountUBalances(user.address, uAssetId))),
        );
      }

      assert.equal(withdrawRefused, false);
      assert.equal((await fundingAccount.accountUBalances(outsider.address, uAssetId)) - outsiderUBefore, amount);
    });
  });

  describe('C8 — guard signer initialised after the allowlist is already required', function () {
    // Observed: accepted. Judged intended — Intended behaviour 19: the account sets its first
    // signer once with initializeSigner, and switching a requirement on needs no approval.
    // Guard protection starts once a signer exists; this signer is the legitimate first one.
    it('C8 (observed, likely intended): allowlist on before any signer — first signer can approve switching it off', async function () {
      assert.equal(await guardRegistry.signerOf(user.address), ethers.ZeroAddress);
      await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));
      assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), true);

      // Key holder picks a second key they control as the first signer.
      await send(guardRegistry.connect(user).initializeSigner(outsider.address));

      const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bool'], [false]));
      const approval = await signGuardApproval({
        signer: outsider,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.setExternalDestinationAllowlistRequired,
        paramsHash,
      });
      const disableRefused = await reverts(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(false, approval));

      if (!disableRefused) {
        const amount = ethers.parseUnits('2', 18);
        await send(fundingAccount.connect(user).withdrawTo(outsider.address, zToken.target, amount));
        console.log('      C8: allowlist switched off with self-initialised signer; local withdraw then succeeded');
      }

      assert.equal(disableRefused, false);
      assert.equal(await fundingAccount.externalDestinationAllowlistRequired(user.address), false);
    });
  });

  describe('C9 — approval binding', function () {
    let guardSigner;

    beforeEach(async function () {
      guardSigner = env.accounts.validators[0];
      await initGuardSigner(guardRegistry, user, guardSigner);
    });

    it('C9a: add approval for chain X cannot be used for chain Y', async function () {
      const dest = encodeAddressText(destination.address);
      const signedHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [dest]]));
      const approval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.addAllowedExternalDestinations,
        paramsHash: signedHash,
      });
      assert.equal(await reverts(fundingAccount.connect(user).addAllowedExternalDestinations(chainId + 1, [dest], approval)), true);
    });

    it('C9b: add approval cannot be reused as a remove approval', async function () {
      const dest = encodeAddressText(destination.address);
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
      assert.equal(await reverts(fundingAccount.connect(user).removeAllowedExternalDestinations(chainId, [dest], approval)), true);
    });

    it('C9c: approval for [A] cannot add [A, B]', async function () {
      const a = encodeAddressText(destination.address);
      const b = encodeAddressText(outsider.address);
      const paramsHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [a]]));
      const approval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.addAllowedExternalDestinations,
        paramsHash,
      });
      assert.equal(await reverts(fundingAccount.connect(user).addAllowedExternalDestinations(chainId, [a, b], approval)), true);
    });

    it('B7: removed destination can no longer be used for withdrawToChain', async function () {
      const dest = encodeAddressText(destination.address);
      const keep = encodeAddressText(env.accounts.sender.address);
      await send(fundingAccount.connect(user).setExternalDestinationAllowlistRequired(true, emptyApproval()));

      const addHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [dest, keep]]));
      const addApproval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.addAllowedExternalDestinations,
        paramsHash: addHash,
      });
      await send(fundingAccount.connect(user).addAllowedExternalDestinations(chainId, [dest, keep], addApproval));

      const rmHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint16', 'bytes[]'], [chainId, [dest, dest]]));
      const rmApproval = await signGuardApproval({
        signer: guardSigner,
        account: user.address,
        fundingAccount,
        guardRegistry,
        selector: SEMANTIC.removeAllowedExternalDestinations,
        paramsHash: rmHash,
      });
      await send(fundingAccount.connect(user).removeAllowedExternalDestinations(chainId, [dest, dest], rmApproval));

      const request = {
        chainId,
        zToken: zToken.target,
        withdrawDestination: dest,
        zAmount: ethers.parseUnits('4', 18),
        maxFee: baseFee,
      };
      assert.equal(await reverts(fundingAccount.connect(user).withdrawToChain(request)), true);
      // The kept entry still works.
      await send(fundingAccount.connect(user).withdrawToChain({ ...request, withdrawDestination: keep }));
    });
  });
});
