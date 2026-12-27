import { binToHex } from '@bitauth/libauth';
import { MockNetworkProvider, randomUtxo, SignatureTemplate, type Utxo } from 'cashscript';
import { vi } from 'vitest';
import {
  bestMarginalBuyRate,
  calcBuyFromPool,
  calcSellToPool,
  CauldronManager,
  computeBuyAmountBelowRate,
  computeMarginalBuyImpact,
  computeMarginalSellImpact,
  computeOptimalBuy,
  computeOptimalSell,
  computeSellAmountAboveRate,
  convertPoolToUtxo,
  getGuanacoContracts,
  getGuanacoPools,
  guanacoPoolTokenAddress,
  InsufficientFundsError,
  prepareBuyTokens,
  prepareBuyTransaction,
  prepareSellTokens,
  prepareSellTransaction,
  signPreparedTransaction,
  toUserAddressConfig,
  type CauldronActivePool,
  type GuanacoActivePool,
  type GuanacoFeeBps,
  type SwapPool,
} from '../src/index.js';
import { GUANACO_FEE_TIERS, GUANACO_TREASURY_LOCKING_BYTECODE } from '../src/guanacoContract.js';
import { quoteBuy, quoteSell } from '../src/poolQuotes.js';
import genesisTransaction from './fixtures/guanaco-genesis.json' with { type: 'json' };
import { expectFeeRate } from './utils.js';

const testUserTokenAddress = 'bitcoincash:zps99uejnueu4dsv0dd2m9u9uzxntg66nymvueqaan';
const testUserWif = 'KxjDY9xhYKGGCygpxUBpCp3QUBqY8kmUf2F1TE1P2Wr3eYuNWwjD';
const tokenId = 'd9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea';

const cauldronPool: CauldronActivePool = {
  owner_p2pkh_addr: 'bitcoincash:zr8g5yrw0vzdc2evjgpjfwlsrn67d5wtqcjhnwf345',
  owner_pkh: 'ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb06',
  sats: 500_000_000n,
  token_id: tokenId,
  tokens: 1_000_000n,
  tx_pos: 0,
  txid: 'aa'.repeat(32),
};

function guanacoPool(feeBps: GuanacoFeeBps, overrides: Partial<GuanacoActivePool> = {}): GuanacoActivePool {
  return {
    protocol: 'guanaco',
    owner_pkh: '11'.repeat(20),
    fee_bps: feeBps,
    sats: 500_000_000n,
    token_id: tokenId,
    tokens: 1_000_000n,
    tx_pos: feeBps,
    txid: 'bb'.repeat(32),
    ...overrides,
  };
}

function setupProvider(pools: SwapPool[], userInputs: Utxo[]) {
  const provider = new MockNetworkProvider();
  provider.network = 'mainnet';
  for (const pool of pools) {
    const utxo = convertPoolToUtxo(pool);
    provider.addUtxo(utxo.lockingBytecode, utxo);
  }
  for (const utxo of userInputs) provider.addUtxo(testUserTokenAddress, utxo);
  return provider;
}

const userBch = () => randomUtxo({ satoshis: 2_000_000_000n });
const userTokens = (amount: bigint) => randomUtxo({ satoshis: 1000n, token: { category: tokenId, amount } });
const isTreasury = (output: { to: string | Uint8Array }) =>
  output.to instanceof Uint8Array && binToHex(output.to) === binToHex(GUANACO_TREASURY_LOCKING_BYTECODE);

describe('Guanaco quotes', () => {
  // re-statement of the covenant's own arithmetic
  function covenantAccepts(pool: GuanacoActivePool, newSats: bigint, newTokens: bigint) {
    const satsDelta = newSats > pool.sats ? newSats - pool.sats : pool.sats - newSats;
    const totalFee = satsDelta * BigInt(pool.fee_bps) / 10_000n;
    const liquidityProviderFee = totalFee - totalFee / 10n;
    return (newSats - liquidityProviderFee) * newTokens >= pool.sats * pool.tokens;
  }

  test.each(GUANACO_FEE_TIERS)('are the best the covenant accepts at %i bps', feeBps => {
    const reserves = [[500_000_000n, 1_000_000n], [10_000n, 9_000_000_000_000_000_000n], [2_100_000_000_000n, 77n]];
    for (const [sats, tokens] of reserves) {
      const pool = guanacoPool(feeBps, { sats, tokens });
      for (const demand of [1n, tokens / 50n, tokens / 3n, tokens - 1n]) {
        if (demand === 0n) continue;
        const buy = quoteBuy(pool, demand);
        expect(covenantAccepts(pool, buy.newPoolSats, tokens - demand)).toBe(true);
        expect(covenantAccepts(pool, buy.newPoolSats - 1n, tokens - demand)).toBe(false);
        expect(buy.supplyAmount).toBe(buy.newPoolSats - sats + buy.treasurySats);

        const sell = quoteSell(pool, demand);
        expect(covenantAccepts(pool, sell.newPoolSats, tokens + demand)).toBe(true);
        expect(covenantAccepts(pool, sell.newPoolSats - 1n, tokens + demand)).toBe(false);
        expect(sell.supplyAmount).toBe(sats - sell.newPoolSats - sell.treasurySats);
      }
    }
  });

  test('treasury output never drops below dust', () => {
    expect(quoteBuy(guanacoPool(1), 1n).treasurySats).toBe(546n);
    expect(quoteBuy(guanacoPool(100), 100_000n).treasurySats).toBeGreaterThan(546n);
  });
});

describe('utils with Guanaco pools', () => {
  test('a lower fee tier takes more of a trade at the same spot rate', () => {
    const allocations = computeOptimalBuy([guanacoPool(100), guanacoPool(1), cauldronPool], 200_000n);
    const demandByFee = new Map(allocations.map(({ pool, demandAmount }) => [
      pool.protocol === 'guanaco' ? pool.fee_bps : 'cauldron', demandAmount,
    ]));
    expect(demandByFee.get(1)).toBeGreaterThan(demandByFee.get('cauldron')!);
    expect(demandByFee.get('cauldron')).toBeGreaterThan(demandByFee.get(100)!);
  });

  test.each([
    ['buy', computeOptimalBuy, 1n],
    ['sell', computeOptimalSell, -1n],
  ] as const)('a mixed %s cannot be improved by moving tokens between pools', (_name, computeOptimal, sign) => {
    const quote = sign === 1n ? calcBuyFromPool : calcSellToPool;
    const allocations = computeOptimal<SwapPool>([guanacoPool(100), guanacoPool(20), cauldronPool], 150_000n);
    expect(allocations).toHaveLength(3);
    const cost = (allocation: typeof allocations[number], extra: bigint) =>
      sign * quote(allocation.pool, allocation.demandAmount + extra).supplyAmount;

    const totalCost = allocations.reduce((sum, allocation) => sum + cost(allocation, 0n), 0n);
    for (const from of allocations) {
      for (const to of allocations) {
        if (from === to) continue;
        const movedCost = totalCost - cost(from, 0n) - cost(to, 0n) + cost(from, -500n) + cost(to, 500n);
        expect(movedCost).toBeGreaterThanOrEqual(totalCost);
      }
    }
  });

  test('drops a Guanaco pool that does not earn back its treasury output, keeping smaller Cauldron pools', () => {
    const cauldronPools = [cauldronPool, { ...cauldronPool, tx_pos: 1, sats: 50_000_000n, tokens: 100_000n }];
    const pools = [...cauldronPools, guanacoPool(30, { sats: 60_000_000n, tokens: 120_000n })];
    const smallTrade = computeOptimalBuy<SwapPool>(pools, 2_000n);
    expect(smallTrade.some(({ pool }) => pool.protocol === 'guanaco')).toBe(false);
    const largeTrade = computeOptimalBuy<SwapPool>(pools, 200_000n);
    expect(largeTrade.some(({ pool }) => pool.protocol === 'guanaco')).toBe(true);
  });

  test.each([['buy', computeOptimalBuy, 1_001_000n], ['sell', computeOptimalSell, 999_000n]] as const)(
    'a small %s uses the Cauldron pool when a better Guanaco rate does not earn back the treasury output',
    (_name, computeOptimal, guanacoTokens) => {
      const pools = [cauldronPool, guanacoPool(1, { tokens: guanacoTokens })];
      for (const amount of [1n, 100n]) {
        expect(computeOptimal<SwapPool>(pools, amount).map(({ pool }) => pool)).toEqual([cauldronPool]);
      }
    }
  );

  test('the pool cap leaves room for user inputs next to Guanaco pools', async () => {
    const pools = Array.from({ length: 350 }, (_unused, index) => guanacoPool(30, { tx_pos: index }));
    const provider = setupProvider([], Array.from({ length: 200 }, () => randomUtxo({ satoshis: 350_000_000n })));
    const { transactionBuilder } = await prepareBuyTokens(
      pools, 87_500_000n, testUserTokenAddress, testUserWif, provider
    );
    expect(transactionBuilder.inputs.length).toBeGreaterThan(400);
    expect(transactionBuilder.getTransactionSize()).toBeLessThan(100_000n);
  });

  test('rejects a sale too small to pay for the treasury output', () => {
    const cheapPool = guanacoPool(30, { sats: 1_000_000n, tokens: 1_000_000n });
    expect(calcSellToPool(cheapPool, 100n).supplyAmount).toBeLessThan(0n);
    expect(() => computeOptimalSell([cheapPool], 100n)).toThrow(/too small to pay for the Guanaco treasury/);
  });

  test('rate-targeted helpers use the fee of each pool', () => {
    const buyable = GUANACO_FEE_TIERS.map(feeBps => computeBuyAmountBelowRate([guanacoPool(feeBps)], 600n));
    const sellable = GUANACO_FEE_TIERS.map(feeBps => computeSellAmountAboveRate([guanacoPool(feeBps)], 400n));
    for (const amounts of [buyable, sellable]) {
      expect(amounts).toEqual([...amounts].sort((first, second) => Number(second - first)));
      expect(new Set(amounts).size).toBe(GUANACO_FEE_TIERS.length);
    }
    expect(computeBuyAmountBelowRate([guanacoPool(100)], 600n, false))
      .toBe(computeBuyAmountBelowRate([cauldronPool], 600n, false));

    // one more token costs about the limit once fees are paid
    const pool = guanacoPool(100);
    const amount = computeBuyAmountBelowRate([pool], 600n);
    const marginalCost = calcBuyFromPool(pool, amount).supplyAmount - calcBuyFromPool(pool, amount - 1000n).supplyAmount;
    expect(Number(marginalCost) / 1000).toBeGreaterThan(598);
    expect(Number(marginalCost) / 1000).toBeLessThan(600.1);
  });

  test('rates and impacts work on mixed pools', () => {
    const pools = [cauldronPool, guanacoPool(5, { sats: 400_000_000n })];
    expect(bestMarginalBuyRate(pools)).toBe(400);
    expect(computeMarginalBuyImpact(pools, computeOptimalBuy(pools, 100_000n))).toBeGreaterThan(0);
    expect(computeMarginalSellImpact(pools, computeOptimalSell(pools, 100_000n))).toBeLessThan(0);
  });
});

describe('Guanaco swaps', () => {
  test.each(GUANACO_FEE_TIERS)('buys and sells at %i bps', async feeBps => {
    const pool = guanacoPool(feeBps);
    const provider = setupProvider([pool], [userBch(), userTokens(50_000n)]);

    const buy = await prepareBuyTokens([pool], 20_000n, testUserTokenAddress, testUserWif, provider);
    expect(() => buy.transactionBuilder.debug()).not.toThrow();
    expectFeeRate(buy.transactionBuilder);

    const sell = await prepareSellTokens([pool], 20_000n, testUserTokenAddress, testUserWif, provider);
    expect(() => sell.transactionBuilder.debug()).not.toThrow();
    expectFeeRate(sell.transactionBuilder);
  });

  test.each(['buy', 'sell'] as const)('a mixed %s settles treasury outputs in reverse order after the change', async direction => {
    const pools: SwapPool[] = [cauldronPool, guanacoPool(100), guanacoPool(20), guanacoPool(5)];
    const provider = setupProvider(pools, [userBch(), userTokens(300_000n)]);
    const prepare = direction === 'buy' ? prepareBuyTokens : prepareSellTokens;
    const { transactionBuilder } = await prepare(pools, 250_000n, testUserTokenAddress, testUserWif, provider);

    expect(() => transactionBuilder.debug()).not.toThrow();
    expectFeeRate(transactionBuilder);

    const { inputs, outputs } = transactionBuilder;
    expect(outputs.map(isTreasury)).toEqual([false, false, false, false, false, false, true, true, true]);
    expect(outputs[5].to).toBe(testUserTokenAddress);
    expect(outputs[5].token).toBeUndefined();
    // the Cauldron pool comes after the Guanaco pools, each recreated at its own index
    expect(inputs[3].satoshis).toBe(cauldronPool.sats);
    expect(outputs.slice(0, 4).every(output => output.token?.category === tokenId)).toBe(true);
  });

  test('keeps the treasury output last when the change is dropped as dust', async () => {
    const pool = guanacoPool(30);
    const { supplyAmount } = calcBuyFromPool(pool, 1000n);
    const provider = setupProvider([pool], [randomUtxo({ satoshis: supplyAmount + 1000n + 900n })]);
    const { transactionBuilder } = await prepareBuyTokens([pool], 1000n, testUserTokenAddress, testUserWif, provider);

    expect(transactionBuilder.outputs).toHaveLength(3);
    expect(isTreasury(transactionBuilder.outputs[2])).toBe(true);
    expect(() => transactionBuilder.debug()).not.toThrow();
  });

  test('a shortfall is reported as a funding error', async () => {
    const pool = guanacoPool(30);
    const { supplyAmount } = calcBuyFromPool(pool, 1000n);
    const provider = setupProvider([pool], [randomUtxo({ satoshis: supplyAmount + 1000n })]);
    await expect(prepareBuyTokens([pool], 1000n, testUserTokenAddress, testUserWif, provider))
      .rejects.toThrow(InsufficientFundsError);
  });

  test('external-signer builders accept mixed pools', async () => {
    const pools = [cauldronPool, guanacoPool(10)];
    const provider = setupProvider(pools, [userBch(), userTokens(300_000n)]);
    const addressConfig = toUserAddressConfig(testUserTokenAddress);
    for (const prepare of [prepareBuyTransaction, prepareSellTransaction]) {
      const { transactionBuilder, decodedTransaction, userInputs, allocations } =
        await prepare(pools, 200_000n, addressConfig, provider);
      expect(allocations.map(({ pool }) => pool.protocol)).toEqual(['guanaco', undefined]);
      expect(userInputs[0].inputIndex).toBe(2);
      expect(decodedTransaction.outputs.at(-1)!.lockingBytecode).toEqual(GUANACO_TREASURY_LOCKING_BYTECODE);
      signPreparedTransaction(transactionBuilder, new SignatureTemplate(testUserWif));
      expect(() => transactionBuilder.debug()).not.toThrow();
      expectFeeRate(transactionBuilder);
    }
  });
});

describe('Guanaco discovery', () => {
  // mainnet transaction d614bdd2d9685d2aaac0f031e97a8cafa876cbfb1dc1c0b48cce223ab88ae74b
  const genesisHex = genesisTransaction.encoded_hex;
  const genesisContract = { owner_pkh: '05e59acd98fa3841cac61a1b45c73b0977275025', fee_bps: 30 as const };
  const genesisAddress = 'bitcoincash:rdgdcgz3ylaz4807cetg3jquatj9f4vcx6r029exan69z9pep4n7s8yzccc6e';

  function mockChaingraph(...pages: string[][]) {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const page of pages) {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        data: { search_output_prefix: page.map(hex => ({ transaction: { encoded_hex: `\\x${hex}` } })) },
      })));
    }
    return fetchSpy;
  }
  afterEach(() => { vi.restoreAllMocks() });

  test('rebuilds the address of a deployed contract', () => {
    expect(guanacoPoolTokenAddress(genesisContract.owner_pkh, 30, 'mainnet')).toBe(genesisAddress);
  });

  test('finds announced contracts once, across pages', async () => {
    const fetchSpy = mockChaingraph(Array(1000).fill(genesisHex), [genesisHex]);
    expect(await getGuanacoContracts()).toEqual([genesisContract]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('ignores an announcement naming an owner whose contract is not funded', async () => {
    const spoofedHex = genesisHex.replace('6a064755414e41431405', '6a064755414e41431406');
    expect(spoofedHex).not.toBe(genesisHex);
    mockChaingraph([spoofedHex]);
    expect(await getGuanacoContracts()).toEqual([]);
  });

  test('throws on failed requests instead of returning no pools', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(new Response('', { status: 502, statusText: 'Bad Gateway' }));
    await expect(getGuanacoContracts()).rejects.toThrow(/502 Bad Gateway/);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'timeout' }] })));
    await expect(getGuanacoContracts()).rejects.toThrow(/timeout/);
  });

  test('returns only fungible pools of the requested token', async () => {
    const provider = setupProvider([], []);
    const pool = randomUtxo({ satoshis: 5000n, token: { category: tokenId, amount: 70n } });
    for (const utxo of [
      pool,
      randomUtxo(),
      randomUtxo({ token: { category: 'cc'.repeat(32), amount: 5n } }),
      randomUtxo({ token: { category: tokenId, amount: 5n, nft: { capability: 'none', commitment: '' } } }),
    ]) provider.addUtxo(genesisAddress, utxo);

    const expectedPool = {
      ...genesisContract, protocol: 'guanaco', sats: 5000n, tokens: 70n, token_id: tokenId, tx_pos: pool.vout, txid: pool.txid,
    };
    const fetchSpy = mockChaingraph([genesisHex]);
    expect(await getGuanacoPools(tokenId, provider)).toEqual([expectedPool]);
    // known contracts skip the discovery request
    expect(await new CauldronManager({ provider }).getGuanacoPools(tokenId, [genesisContract])).toEqual([expectedPool]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('rejects networks other than mainnet', async () => {
    await expect(getGuanacoPools(tokenId, new MockNetworkProvider())).rejects.toThrow(/only be fetched on mainnet/);
  });
});
