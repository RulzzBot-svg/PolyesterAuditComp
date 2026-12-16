// yarn test test/key_family_setfamily_steal.test.js
// White-hat local only: same Key family/resolve issue, alternate trigger (setAddressFamily alone).
const assert = require('node:assert/strict');
const { ethers } = require('hardhat');
const { deployLocal, send, encodeText } = require('../scripts/deploy_local');

const CHAIN = {
  chainName: 'TempEVM',
  isCaseSensitive: false,
  minAddressLength: 42,
  maxAddressLength: 42,
  isEnabled: true,
};

describe('ZipperFactoryKey setAddressFamily resolve override (local)', function () {
  it('K3: joining a chain into a family can flip resolve to another account without a new create', async function () {
    const env = await deployLocal();
    const { deployer, user } = env.accounts;
    const other = env.accounts.destination;
    const { factoryChain, factoryKey } = env.contracts;

    // Chain A already in family 1 (deployLocal). Give `other` the family deposit address D.
    const chainA = env.chainId; // 2
    const D = encodeText(env.accounts.vault.address);
    // deployLocal may already have created a family address for `user` on chainA — use a fresh account `other`.
    await send(factoryKey.createDepositAddress(chainA, other.address, D));
    assert.equal(await factoryKey.resolveAccount(chainA, D), other.address);

    // Chain B starts with no family; `user` owns the same bytes chain-specifically.
    const chainB = 77;
    await send(factoryChain.upsertChain(chainB, { ...CHAIN, chainName: 'ChainB' }));
    assert.equal(await factoryChain.addressFamilyIds(chainB), 0n);
    await send(factoryKey.createDepositAddress(chainB, user.address, D));
    assert.equal(await factoryKey.resolveAccount(chainB, D), user.address);

    // Legitimate config: join chain B into the same EVM family.
    await send(factoryChain.setAddressFamily(chainB, 1));

    // Family map wins → same deposit bytes on B now resolve to `other`, not `user`.
    assert.equal(await factoryKey.resolveAccount(chainB, D), other.address);
    assert.equal(await factoryKey.depositAddressToAccount(chainB, D), user.address);
  });
});
