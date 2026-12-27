import { MockNetworkProvider, randomUtxo, type Utxo } from 'cashscript';
import {
  calcBuyFromPool,
  calcSellToPool,
  computeOptimalBuy,
  computeOptimalSell,
  convertPoolToUtxo,
  InsufficientTokensError,
  prepareBuyTokens,
  prepareCreatePool,
  prepareSellTokens,
  type CauldronActivePool,
  type PoolAllocation,
} from '../src/index.js';

const testUserTokenAddress = 'bitcoincash:zps99uejnueu4dsv0dd2m9u9uzxntg66nymvueqaan';
const testUserWif = 'KxjDY9xhYKGGCygpxUBpCp3QUBqY8kmUf2F1TE1P2Wr3eYuNWwjD';
const tokenId = 'd9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea';

const makePool = (sats: bigint, tokens: bigint, index = 0): CauldronActivePool => ({
  owner_p2pkh_addr: 'bitcoincash:zr8g5yrw0vzdc2evjgpjfwlsrn67d5wtqcjhnwf345',
  owner_pkh: 'ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb06',
  sats,
  token_id: tokenId,
  tokens,
  tx_pos: index,
  txid: 'aa'.repeat(32),
});

const totalDemand = (allocations: PoolAllocation[]) =>
  allocations.reduce((sum, allocation) => sum + allocation.demandAmount, 0n);

function setupProvider(pools: CauldronActivePool[], userInputs: Utxo[]) {
  const provider = new MockNetworkProvider();
  provider.network = 'mainnet';
  for (const pool of pools) {
    const utxo = convertPoolToUtxo(pool);
    provider.addUtxo(utxo.lockingBytecode, utxo);
  }
  for (const utxo of userInputs) provider.addUtxo(testUserTokenAddress, utxo);
  return provider;
}

describe('split of tokens worth a tiny fraction of a sat', () => {
  // the first pool has the reserves of a mainnet pool on which the split used to never finish
  const pools = [
    makePool(47_661_116n, 2_824_304_611_464_654n),
    makePool(40_000_000n, 2_500_000_000_000_001n, 1),
    makePool(9_000_000n, 9_007_199_254_740_991n, 2),
  ];

  test.each([1, 2, 3])('finishes for %i pools', poolCount => {
    const usedPools = pools.slice(0, poolCount);
    for (const amount of [1n, 12_345n, 403_472_087_364_439n, 2_000_000_000_000_007n]) {
      expect(totalDemand(computeOptimalBuy(usedPools, amount))).toBe(amount);
      expect(totalDemand(computeOptimalSell(usedPools, amount))).toBe(amount);
    }
  });
});

describe('split at the limits of the pools', () => {
  test('buys all liquidity except the last token of each pool', () => {
    const allocations = computeOptimalBuy([makePool(1_000_000n, 100n), makePool(1_000n, 30n, 1)], 128n);
    expect(allocations.map(allocation => allocation.demandAmount).sort()).toEqual([29n, 99n]);
  });

  test('matches an exhaustive search on pools with few tokens', () => {
    const pools = [makePool(1_000_000n, 40n), makePool(300_000n, 25n, 1), makePool(7_000_000n, 31n, 2)];
    const search = (amount: bigint, isAffordable: (pool: CauldronActivePool, demand: bigint) => boolean, cost: (pool: CauldronActivePool, demand: bigint) => bigint) => {
      let best: bigint | undefined;
      for (let first = 0n; first <= amount; first++) {
        for (let second = 0n; first + second <= amount; second++) {
          const demands = [first, second, amount - first - second];
          if (!pools.every((pool, index) => isAffordable(pool, demands[index]))) continue;
          const total = pools.reduce((sum, pool, index) => sum + cost(pool, demands[index]), 0n);
          if (best === undefined || total < best) best = total;
        }
      }
      return best!;
    };
    for (const amount of [1n, 7n, 30n, 60n, 90n]) {
      const bought = computeOptimalBuy(pools, amount, 0n).reduce((sum, allocation) => sum + allocation.supplyAmount, 0n);
      const cheapest = search(amount, (pool, demand) => demand < pool.tokens, (pool, demand) => calcBuyFromPool(pool, demand).supplyAmount);
      const received = computeOptimalSell(pools, amount, 0n).reduce((sum, allocation) => sum + allocation.supplyAmount, 0n);
      const mostReceived = -search(amount, () => true, (pool, demand) => -calcSellToPool(pool, demand).supplyAmount);
      // every pool rounds its price up to a whole sat, which the split does not account for
      expect(bought - cheapest).toBeLessThanOrEqual(3n);
      expect(mostReceived - received).toBeLessThanOrEqual(3n);
    }
  });

  test('a sell skips a pool it would leave below dust', async () => {
    const pools = [makePool(500_000_000n, 1_000_000n), makePool(5000n, 10n, 1)];
    const provider = setupProvider(pools, [
      randomUtxo({ satoshis: 1000n, token: { category: tokenId, amount: 9_000_000n } }),
    ]);
    const { transactionBuilder } = await prepareSellTokens(
      pools, 9_000_000n, testUserTokenAddress, testUserWif, provider
    );
    expect(transactionBuilder.inputs[0].satoshis).toBe(500_000_000n);
    expect(transactionBuilder.inputs).toHaveLength(2);
    expect(() => transactionBuilder.debug()).not.toThrow();
  });

  test('a sell that would leave every pool below dust has insufficient liquidity', () => {
    expect(() => computeOptimalSell([makePool(2000n, 1000n)], 4000n)).toThrow(/Insufficient liquidity/);
  });
});

describe('the 64-bit maximum token supply', () => {
  const maxTokens = 2n ** 63n - 1n;
  const bchUtxo = () => randomUtxo({ satoshis: 1_000_000_000n });

  test('can be bought from', async () => {
    const pool = makePool(500_000_000n, maxTokens);
    const amount = maxTokens / 3n;
    const { transactionBuilder } = await prepareBuyTokens(
      [pool], amount, testUserTokenAddress, testUserWif, setupProvider([pool], [bchUtxo()])
    );
    expect(transactionBuilder.outputs[0].token!.amount).toBe(maxTokens - amount);
    expect(() => transactionBuilder.debug()).not.toThrow();
  });

  test('can be reached by a sell', async () => {
    const amount = maxTokens / 3n;
    const pool = makePool(500_000_000n, maxTokens - amount);
    const provider = setupProvider([pool], [
      bchUtxo(), randomUtxo({ satoshis: 1000n, token: { category: tokenId, amount } }),
    ]);
    const { transactionBuilder } = await prepareSellTokens([pool], amount, testUserTokenAddress, testUserWif, provider);
    expect(transactionBuilder.outputs[0].token!.amount).toBe(maxTokens);
    expect(() => transactionBuilder.debug()).not.toThrow();
  });
});

describe('token UTXOs that also hold an NFT', () => {
  const tokenUtxo = (amount: bigint) => randomUtxo({ satoshis: 1000n, token: { category: tokenId, amount } });
  const nftUtxo = randomUtxo({
    satoshis: 1000n,
    token: { category: tokenId, amount: 5000n, nft: { capability: 'none', commitment: 'beef' } },
  });
  const pool = makePool(500_000_000n, 1_000_000n);
  const bchUtxo = () => randomUtxo({ satoshis: 1_000_000n });

  test('are not spent by a sell', async () => {
    const provider = setupProvider([pool], [nftUtxo, tokenUtxo(100n), bchUtxo()]);
    const { transactionBuilder } = await prepareSellTokens([pool], 100n, testUserTokenAddress, testUserWif, provider);
    expect(transactionBuilder.inputs.some(input => input.token?.nft)).toBe(false);
    await expect(prepareSellTokens([pool], 101n, testUserTokenAddress, testUserWif, provider))
      .rejects.toThrow(InsufficientTokensError);
  });

  test('are not spent by creating a pool', async () => {
    const provider = setupProvider([], [nftUtxo, tokenUtxo(100n), bchUtxo()]);
    const { transactionBuilder } = await prepareCreatePool(tokenId, 100_000n, 100n, testUserWif, 'mainnet', provider);
    expect(transactionBuilder.inputs.some(input => input.token?.nft)).toBe(false);
    await expect(prepareCreatePool(tokenId, 100_000n, 101n, testUserWif, 'mainnet', provider))
      .rejects.toThrow(InsufficientTokensError);
  });
});
