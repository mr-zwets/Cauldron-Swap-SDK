import {
  MockNetworkProvider,
  SignatureAlgorithm,
  SignatureTemplate,
  TransactionBuilder,
  randomUtxo,
} from 'cashscript';
import { binToHex } from '@bitauth/libauth';
import {
  buildCauldronRedeemScript,
  cauldronLockingBytecodeHex,
  cauldronPoolTokenAddress,
  convertPoolToUtxo,
  createCauldronManagePoolUnlocker,
  prepareBuyTokens,
  prepareCreatePool,
  prepareSellTokens,
  prepareWithdrawAll,
} from '../src/index.js';
import type { CauldronActivePool } from '../src/interfaces.js';
import { expectFeeRate } from './utils.js';

const testUserTokenAddress = 'bitcoincash:zps99uejnueu4dsv0dd2m9u9uzxntg66nymvueqaan';
const testUserWif = 'KxjDY9xhYKGGCygpxUBpCp3QUBqY8kmUf2F1TE1P2Wr3eYuNWwjD';
const testUserPkh = '6052f3329f33cab60c7b5aad9785e08d35a35a99';

const testFuruPool: CauldronActivePool = {
  owner_p2pkh_addr: 'bitcoincash:zr8g5yrw0vzdc2evjgpjfwlsrn67d5wtqcjhnwf345',
  owner_pkh: 'ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb06',
  sats: 587793838,
  token_id: 'd9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea',
  tokens: 4363102,
  tx_pos: 0,
  txid: 'aa183eb292e7b0c733988e931286bb0f47cf01cec12bd1b6d9c850def024e4bb',
};

describe('Cauldron raw script & custom unlockers', () => {
  test('builds the exact 68-byte Cauldron redeemScript and P2SH32 locking bytecode', () => {
    const redeemScript = buildCauldronRedeemScript(testFuruPool.owner_pkh);
    expect(redeemScript.byteLength).toBe(68);
    expect(binToHex(redeemScript)).toBe(
      '746376a914ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb0688ac67c0d1c0ce88c25288c0cdc0c788c0c6c0d095c0c6c0cc9490539502e80396c0cc7c94c0d3957ca268',
    );
    expect(cauldronLockingBytecodeHex(testFuruPool.owner_pkh)).toBe(
      'aa20c662259e757687aeaad1de55a6e22f9e7bc2c536bd13241a88d5023e746d7b7e87',
    );
    expect(cauldronPoolTokenAddress(testFuruPool.owner_pkh, 'mainnet')).toBe(
      'bitcoincash:r0rxyfv7w4mg0t426809tfhz9708hsk9x673xfq63r2sy0n5d4ahu7ede8vhm',
    );
    expect(cauldronPoolTokenAddress(testFuruPool.owner_pkh, 'chipnet')).toMatch(/^bchtest:r/);
  });

  test('rejects invalid owner_pkh values', () => {
    expect(() => buildCauldronRedeemScript('1234')).toThrow(/Invalid owner_pkh/);
    expect(() => buildCauldronRedeemScript('g'.repeat(40))).toThrow(/Invalid owner_pkh/);
  });

  test('custom unlockers pass MockNetworkProvider VM validation on send()', async () => {
    const provider = new MockNetworkProvider();
    provider.network = 'mainnet';
    provider.addUtxo(cauldronLockingBytecodeHex(testFuruPool.owner_pkh), convertPoolToUtxo(testFuruPool));
    provider.addUtxo(testUserTokenAddress, randomUtxo({ satoshis: 100_000_000n }));

    const { transactionBuilder: buyTx } = await prepareBuyTokens(
      [testFuruPool], 100n, testUserTokenAddress, testUserWif, provider,
    );
    await expect(buyTx.send()).resolves.toMatchObject({ txid: expect.any(String) });

    // Sell back using a fresh provider
    const sellProvider = new MockNetworkProvider();
    sellProvider.network = 'mainnet';
    sellProvider.addUtxo(cauldronLockingBytecodeHex(testFuruPool.owner_pkh), convertPoolToUtxo(testFuruPool));
    sellProvider.addUtxo(
      testUserTokenAddress,
      randomUtxo({ satoshis: 1000n, token: { category: testFuruPool.token_id, amount: 500n } }),
    );
    const { transactionBuilder: sellTx } = await prepareSellTokens(
      [testFuruPool], 100n, testUserTokenAddress, testUserWif, sellProvider,
    );
    await expect(sellTx.send()).resolves.toMatchObject({ txid: expect.any(String) });

    // Withdraw from an owned pool
    const ownedPool: CauldronActivePool = { ...testFuruPool, owner_pkh: testUserPkh };
    const withdrawProvider = new MockNetworkProvider();
    withdrawProvider.network = 'mainnet';
    withdrawProvider.addUtxo(cauldronLockingBytecodeHex(ownedPool.owner_pkh), convertPoolToUtxo(ownedPool));
    const { transactionBuilder: withdrawTx } = await prepareWithdrawAll(
      ownedPool, testUserTokenAddress, testUserWif, withdrawProvider,
    );
    await expect(withdrawTx.send()).resolves.toMatchObject({ txid: expect.any(String) });

    // Create pool
    const createProvider = new MockNetworkProvider();
    createProvider.network = 'mainnet';
    createProvider.addUtxo(testUserTokenAddress, randomUtxo({ satoshis: 1_000_000n }));
    createProvider.addUtxo(
      testUserTokenAddress,
      randomUtxo({ satoshis: 1000n, token: { category: testFuruPool.token_id, amount: 500n } }),
    );
    const { transactionBuilder: createTx } = await prepareCreatePool(
      testFuruPool.token_id, 100_000n, 100n, testUserWif, 'mainnet', createProvider,
    );
    await expect(createTx.send()).resolves.toMatchObject({ txid: expect.any(String) });
  });

  test('managePool custom unlocker supports ECDSA placeholder sizing and signing', async () => {
    const ownedPool: CauldronActivePool = { ...testFuruPool, owner_pkh: testUserPkh };
    const provider = new MockNetworkProvider();
    provider.network = 'mainnet';
    const poolUtxo = provider.addUtxo(
      cauldronLockingBytecodeHex(ownedPool.owner_pkh),
      convertPoolToUtxo(ownedPool),
    );
    const ecdsaTemplate = new SignatureTemplate(testUserWif, undefined, SignatureAlgorithm.ECDSA);
    const unlocker = createCauldronManagePoolUnlocker(ownedPool.owner_pkh, ecdsaTemplate);

    const tx = new TransactionBuilder({ provider })
      .addInput(poolUtxo, unlocker)
      .addOutput({
        to: testUserTokenAddress,
        amount: 1000n,
        token: { category: ownedPool.token_id, amount: BigInt(ownedPool.tokens) },
      })
      .addBchChangeOutputIfNeeded({ to: testUserTokenAddress, feeRate: 1 });

    expect(() => tx.debug()).not.toThrow();
    await expect(tx.send()).resolves.toMatchObject({ txid: expect.any(String) });
  });

  test('sub-sat 6-decimal token buy and sell report accurate effectiveRate and pass VM validation', async () => {
    // 6-decimal stablecoin pool at 0.2 sats/base-unit (100 BCH vs 50,000 PUSD)
    const subSatPool: CauldronActivePool = {
      ...testFuruPool,
      sats: 10_000_000_000,
      tokens: 50_000_000_000,
    };

    const buyProvider = new MockNetworkProvider();
    buyProvider.network = 'mainnet';
    buyProvider.addUtxo(cauldronLockingBytecodeHex(subSatPool.owner_pkh), convertPoolToUtxo(subSatPool));
    buyProvider.addUtxo(testUserTokenAddress, randomUtxo({ satoshis: 10_000_000n }));

    const buyRes = await prepareBuyTokens(
      [subSatPool], 1_000_000n, testUserTokenAddress, testUserWif, buyProvider,
    );
    expect(buyRes.effectiveRate).toBeGreaterThan(0.2);
    expect(buyRes.effectiveRate).toBeLessThan(0.202);
    expect(buyRes.effectivePricePerToken).toBe(0n);
    expect(() => buyRes.transactionBuilder.debug()).not.toThrow();
    expectFeeRate(buyRes.transactionBuilder);
    await expect(buyRes.transactionBuilder.send()).resolves.toMatchObject({ txid: expect.any(String) });

    const sellProvider = new MockNetworkProvider();
    sellProvider.network = 'mainnet';
    sellProvider.addUtxo(cauldronLockingBytecodeHex(subSatPool.owner_pkh), convertPoolToUtxo(subSatPool));
    sellProvider.addUtxo(
      testUserTokenAddress,
      randomUtxo({ satoshis: 1000n, token: { category: subSatPool.token_id, amount: 5_000_000n } }),
    );

    const sellRes = await prepareSellTokens(
      [subSatPool], 1_000_000n, testUserTokenAddress, testUserWif, sellProvider,
    );
    expect(sellRes.effectiveRate).toBeGreaterThan(0.198);
    expect(sellRes.effectiveRate).toBeLessThan(0.2);
    expect(sellRes.effectivePricePerToken).toBe(0n);
    expect(() => sellRes.transactionBuilder.debug()).not.toThrow();
    expectFeeRate(sellRes.transactionBuilder);
    await expect(sellRes.transactionBuilder.send()).resolves.toMatchObject({ txid: expect.any(String) });
  });
});
