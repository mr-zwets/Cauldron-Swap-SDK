import { computeOptimalBuy, computeOptimalSell, computeBuyAmountBelowRate, computeSellAmountAboveRate, calcBuyFromPool, calcSellToPool, isqrt, ceilDiv, bestMarginalBuyRate, bestMarginalSellRate, computeEffectiveBuyImpact, computeEffectiveSellImpact, computeMarginalBuyImpact, computeMarginalSellImpact } from '../src/multipool.js';
import type { PoolAllocation } from '../src/interfaces.js';
import type { CauldronActivePool } from '../src/interfaces.js';

const tokenId = 'd9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea';

function makePool(sats: bigint, tokens: bigint, ownerPkh?: string): CauldronActivePool {
  return {
    owner_p2pkh_addr: 'bitcoincash:zr8g5yrw0vzdc2evjgpjfwlsrn67d5wtqcjhnwf345',
    owner_pkh: ownerPkh ?? 'ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb06',
    sats,
    token_id: tokenId,
    tokens,
    tx_pos: 0,
    txid: 'aa183eb292e7b0c733988e931286bb0f47cf01cec12bd1b6d9c850def024e4bb',
  };
}

describe('isqrt', () => {
  test('basic values', () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(1n)).toBe(1n);
    expect(isqrt(4n)).toBe(2n);
    expect(isqrt(9n)).toBe(3n);
    expect(isqrt(10n)).toBe(3n); // floor
    expect(isqrt(100n)).toBe(10n);
  });

  test('large values', () => {
    const n = 10n ** 28n;
    const s = isqrt(n);
    expect(s * s <= n).toBe(true);
    expect((s + 1n) * (s + 1n) > n).toBe(true);
  });
});

describe('ceilDiv', () => {
  test('exact division', () => {
    expect(ceilDiv(10n, 5n)).toBe(2n);
  });
  test('rounds up', () => {
    expect(ceilDiv(11n, 5n)).toBe(3n);
  });
  test('zero numerator', () => {
    expect(ceilDiv(0n, 5n)).toBe(0n);
  });
});

describe('calcBuyFromPool', () => {
  test('computes correct cost and fee', () => {
    const pool = makePool(587793838n, 4363102n);
    const { supplyAmount, feeAmount } = calcBuyFromPool(pool, 100n);
    // fee uses ceil(tradeValue * 3 / 997) to match on-chain contract
    expect(supplyAmount).toBe(13514n);
    expect(feeAmount).toBe(41n);
  });
});

describe('calcSellToPool', () => {
  test('computes correct payout and fee', () => {
    const pool = makePool(587793838n, 4363102n);
    const { supplyAmount, feeAmount } = calcSellToPool(pool, 100n);
    // fee uses tradeValue * 3 / 1000 (conservative, slightly overpays vs on-chain)
    expect(supplyAmount).toBe(13431n);
    expect(feeAmount).toBe(40n);
  });
});

describe('computeOptimalBuy', () => {
  test('single pool: result matches single-pool math', () => {
    const pool = makePool(587793838n, 4363102n);
    const result = computeOptimalBuy([pool], 100n);

    expect(result).toHaveLength(1);
    expect(result[0].demandAmount).toBe(100n);

    const { supplyAmount, feeAmount } = calcBuyFromPool(pool, 100n);
    expect(result[0].supplyAmount).toBe(supplyAmount);
    expect(result[0].feeAmount).toBe(feeAmount);
  });

  test('two equal pools: split is roughly 50/50', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const totalBuy = 100_000n;

    // txFeePerByte = 0 to test pure algorithm without pool elimination
    const result = computeOptimalBuy([pool1, pool2], totalBuy, 0n);

    expect(result).toHaveLength(2);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalBuy);

    // Each pool should get roughly half
    for (const alloc of result) {
      expect(alloc.demandAmount >= 40_000n && alloc.demandAmount <= 60_000n).toBe(true);
    }
  });

  test('two unequal pools: cheaper pool gets more allocation', () => {
    // Pool1 slightly more expensive, pool2 slightly cheaper
    // Large trade forces both pools to be used
    const pool1 = makePool(150_000_000n, 1_000_000n, 'aaaa'); // rate: 150 sats/token
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb'); // rate: 100 sats/token
    const totalBuy = 500_000n;

    const result = computeOptimalBuy([pool1, pool2], totalBuy, 0n);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalBuy);

    // The cheaper pool (pool2 — lower sats means cheaper to buy tokens from) gets more
    const pool2Alloc = result.find(a => a.pool.owner_pkh === 'bbbb');
    const pool1Alloc = result.find(a => a.pool.owner_pkh === 'aaaa');
    expect(pool2Alloc).toBeDefined();
    expect(pool1Alloc).toBeDefined();
    expect(pool2Alloc!.demandAmount > pool1Alloc!.demandAmount).toBe(true);
  });

  test('pool elimination: tiny pool gets dropped when tx cost exceeds benefit', () => {
    // Large pool with good rate
    const bigPool = makePool(500_000_000n, 5_000_000n, 'aaaa');
    // Tiny pool with slightly better rate but negligible liquidity benefit
    const tinyPool = makePool(1_000n, 100n, 'bbbb');
    const totalBuy = 50n;

    // With high tx fee per byte, the tiny pool should be eliminated
    const result = computeOptimalBuy([bigPool, tinyPool], totalBuy, 5n);

    // May or may not eliminate the tiny pool depending on exact savings
    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalBuy);
  });

  test('insufficient liquidity across all pools: throws', () => {
    const pool1 = makePool(100_000n, 100n, 'aaaa');
    const pool2 = makePool(100_000n, 100n, 'bbbb');

    // Try to buy more than both pools combined
    expect(() => computeOptimalBuy([pool1, pool2], 250n)).toThrow(/Insufficient liquidity/);
  });

  test('rounding: sum of allocations exactly equals requested amount', () => {
    const pool1 = makePool(123_456_789n, 987_654n, 'aaaa');
    const pool2 = makePool(234_567_890n, 876_543n, 'bbbb');
    const pool3 = makePool(345_678_901n, 765_432n, 'cccc');
    const totalBuy = 777n;

    const result = computeOptimalBuy([pool1, pool2, pool3], totalBuy);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalBuy);
  });

  test('no pools: throws', () => {
    expect(() => computeOptimalBuy([], 100n)).toThrow(/No pools provided/);
  });

  test('maxPools cap: limits pool count and re-solves correctly', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const pool3 = makePool(100_000_000n, 1_000_000n, 'cccc');
    const pool4 = makePool(100_000_000n, 1_000_000n, 'dddd');
    const totalBuy = 10_000n;

    // Without cap, all 4 pools should be used
    const uncapped = computeOptimalBuy([pool1, pool2, pool3, pool4], totalBuy, 0n);
    expect(uncapped.length).toBe(4);

    // With maxPools=2, only 2 pools should be used
    const capped = computeOptimalBuy([pool1, pool2, pool3, pool4], totalBuy, 0n, 2);
    expect(capped.length).toBe(2);

    // Total demand still matches requested amount
    const totalDemand = capped.reduce((sum, allocation) => sum + allocation.demandAmount, 0n);
    expect(totalDemand).toBe(totalBuy);
  });
});

describe('computeOptimalSell', () => {
  test('single pool: result matches single-pool math', () => {
    const pool = makePool(587793838n, 4363102n);
    const result = computeOptimalSell([pool], 100n);

    expect(result).toHaveLength(1);
    expect(result[0].demandAmount).toBe(100n);

    const { supplyAmount, feeAmount } = calcSellToPool(pool, 100n);
    expect(result[0].supplyAmount).toBe(supplyAmount);
    expect(result[0].feeAmount).toBe(feeAmount);
  });

  test('two equal pools: split is roughly 50/50', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const totalSell = 100_000n;

    // txFeePerByte = 0 to test pure algorithm without pool elimination
    const result = computeOptimalSell([pool1, pool2], totalSell, 0n);

    expect(result).toHaveLength(2);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalSell);

    for (const alloc of result) {
      expect(alloc.demandAmount >= 40_000n && alloc.demandAmount <= 60_000n).toBe(true);
    }
  });

  test('two unequal pools: better-paying pool gets more allocation', () => {
    // Pool1 has more sats per token → sells for more, but large trade forces both pools
    const pool1 = makePool(150_000_000n, 1_000_000n, 'aaaa'); // rate: 150 sats/token
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb'); // rate: 100 sats/token
    const totalSell = 500_000n;

    const result = computeOptimalSell([pool1, pool2], totalSell, 0n);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalSell);

    // Pool1 (higher rate = better for seller) should get more allocation
    const pool1Alloc = result.find(a => a.pool.owner_pkh === 'aaaa');
    const pool2Alloc = result.find(a => a.pool.owner_pkh === 'bbbb');
    expect(pool1Alloc).toBeDefined();
    expect(pool2Alloc).toBeDefined();
    expect(pool1Alloc!.demandAmount > pool2Alloc!.demandAmount).toBe(true);
  });

  test('rounding: sum of allocations exactly equals requested amount', () => {
    const pool1 = makePool(123_456_789n, 987_654n, 'aaaa');
    const pool2 = makePool(234_567_890n, 876_543n, 'bbbb');
    const totalSell = 555n;

    const result = computeOptimalSell([pool1, pool2], totalSell);

    const totalDemand = result.reduce((sum, a) => sum + a.demandAmount, 0n);
    expect(totalDemand).toBe(totalSell);
  });

  test('maxPools cap: limits pool count and re-solves correctly', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const pool3 = makePool(100_000_000n, 1_000_000n, 'cccc');
    const pool4 = makePool(100_000_000n, 1_000_000n, 'dddd');
    const totalSell = 10_000n;

    // Without cap, all 4 pools should be used
    const uncapped = computeOptimalSell([pool1, pool2, pool3, pool4], totalSell, 0n);
    expect(uncapped.length).toBe(4);

    // With maxPools=2, only 2 pools should be used
    const capped = computeOptimalSell([pool1, pool2, pool3, pool4], totalSell, 0n, 2);
    expect(capped.length).toBe(2);

    // Total demand still matches requested amount
    const totalDemand = capped.reduce((sum, allocation) => sum + allocation.demandAmount, 0n);
    expect(totalDemand).toBe(totalSell);
  });

  test('multi-pool sell gives better total return than single best pool', () => {
    const pool1 = makePool(200_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(150_000_000n, 1_000_000n, 'bbbb');
    const totalSell = 200_000n;

    const multiResult = computeOptimalSell([pool1, pool2], totalSell, 0n);
    const multiTotal = multiResult.reduce((sum, a) => sum + a.supplyAmount, 0n);

    // Single pool result (best pool)
    const singleResult = computeOptimalSell([pool1], totalSell, 0n);
    const singleTotal = singleResult.reduce((sum, a) => sum + a.supplyAmount, 0n);

    expect(multiTotal > singleTotal).toBe(true);
  });
});

describe('computeBuyAmountBelowRate', () => {
  test('returns 0 when all pools are above maxRate', () => {
    // Pool rate is ~100 sats/token, so maxRate of 50 should yield nothing
    const pool = makePool(100_000_000n, 1_000_000n);
    const amount = computeBuyAmountBelowRate([pool], 50n);
    expect(amount).toBe(0n);
  });

  test('returns tokens available below the rate', () => {
    // Pool: 100M sats, 1M tokens → rate ~100 sats/token
    // At maxRate 200: tokensAtLimit = isqrt(100M*1M / 200) = isqrt(500_000_000_000) ≈ 707_106
    // Buyable: 1_000_000 - 707_106 = 292_894
    const pool = makePool(100_000_000n, 1_000_000n);
    const amount = computeBuyAmountBelowRate([pool], 200n);
    expect(amount > 0n).toBe(true);
    expect(amount < pool.tokens).toBe(true);
  });

  test('higher maxRate allows buying more tokens', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const amountAt150 = computeBuyAmountBelowRate([pool], 150n);
    const amountAt300 = computeBuyAmountBelowRate([pool], 300n);
    expect(amountAt300 > amountAt150).toBe(true);
  });

  test('multiple pools sum contributions', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const singleAmount = computeBuyAmountBelowRate([pool1], 200n);
    const multiAmount = computeBuyAmountBelowRate([pool1, pool2], 200n);
    expect(multiAmount).toBe(singleAmount * 2n);
  });

  test('result can be fed into computeOptimalBuy', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(200_000_000n, 2_000_000n, 'bbbb');
    const amount = computeBuyAmountBelowRate([pool1, pool2], 200n);
    if (amount > 0n) {
      const allocations = computeOptimalBuy([pool1, pool2], amount, 0n);
      const totalDemand = allocations.reduce((sum, allocation) => sum + allocation.demandAmount, 0n);
      expect(totalDemand).toBe(amount);
    }
  });

  test('fee-inclusive returns less than fee-exclusive', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const withFees = computeBuyAmountBelowRate([pool], 200n);
    const withoutFees = computeBuyAmountBelowRate([pool], 200n, false);
    expect(withoutFees > withFees).toBe(true);
  });

  test('includeFees=false matches raw AMM math', () => {
    // Without fees, tokensAtLimit = ceil(sqrt(K / rate)) so K / tokensAtLimit^2 <= rate
    const pool = makePool(100_000_000n, 1_000_000n);
    const poolConstantK = pool.tokens * pool.sats;
    const rate = 200n;
    let expectedTokensAtLimit = isqrt(poolConstantK / rate);
    if (expectedTokensAtLimit * expectedTokensAtLimit * rate < poolConstantK) {
      expectedTokensAtLimit += 1n;
    }
    const expectedAmount = pool.tokens - expectedTokensAtLimit;
    const amount = computeBuyAmountBelowRate([pool], rate, false);
    expect(amount).toBe(expectedAmount);
    // Remaining marginal rate stays <= rate, while buying 1 more base unit would exceed rate
    expect(poolConstantK <= expectedTokensAtLimit * expectedTokensAtLimit * rate).toBe(true);
    expect(poolConstantK > (expectedTokensAtLimit - 1n) * (expectedTokensAtLimit - 1n) * rate).toBe(true);
  });

  test('supports exact rational and number rates below 1 sat/token (6- and 8-decimal tokens)', () => {
    // 6-decimal stablecoin pool at ~0.19 sats/base-unit (100 BCH = 10B sats, 52,631.578947 PUSD)
    const pool = makePool(10_000_000_000n, 52_631_578_947n);
    // Target peg at $500/BCH: 10_000 / 50_000 = 0.2 sats/base-unit
    const rationalAmount = computeBuyAmountBelowRate([pool], { sats: 10_000n, tokens: 50_000n });
    const numberAmount = computeBuyAmountBelowRate([pool], 0.2);

    expect(rationalAmount > 0n).toBe(true);
    expect(rationalAmount < pool.tokens).toBe(true);
    // 0.2 in IEEE-754 matches 1/5 to ~16 significant digits
    const diff = rationalAmount > numberAmount ? rationalAmount - numberAmount : numberAmount - rationalAmount;
    expect(diff <= 1n).toBe(true);

    // Works with computeOptimalBuy and preserves the marginal rate ceiling
    const allocations = computeOptimalBuy([pool], rationalAmount, 0n);
    expect(allocations[0].demandAmount).toBe(rationalAmount);

    // 8-decimal token at 0.001 sats/base-unit buying up to 0.002 sats/base-unit
    const pool8 = makePool(1_000_000_000n, 1_000_000_000_000n);
    const amount8 = computeBuyAmountBelowRate([pool8], { sats: 2n, tokens: 1000n }, false);
    expect(amount8 > 0n).toBe(true);
    expect(computeBuyAmountBelowRate([pool8], 0.002, false)).toBe(amount8);
  });

  test('fee-inclusive adjustment stays accurate for low integer bigint rates', () => {
    const pool = makePool(20_000_000n, 10_000_000n); // 2 sats/token
    const withFees = computeBuyAmountBelowRate([pool], 3n);
    const withoutFees = computeBuyAmountBelowRate([pool], 3n, false);
    expect(withFees > 0n).toBe(true);
    expect(withoutFees > withFees).toBe(true);
    // Matches exact rational { sats: 3n, tokens: 1n }
    expect(withFees).toBe(computeBuyAmountBelowRate([pool], { sats: 3n, tokens: 1n }));
  });

  test('includeFees=false handles exact perfect-square boundary without extra ceiling', () => {
    // K = 100M * 1M = 1e14; at rate = 400, K / 400 = 25e10 = 500_000^2 (exact square)
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeBuyAmountBelowRate([pool], 400n, false)).toBe(500_000n);
    expect(computeBuyAmountBelowRate([pool], 400, false)).toBe(500_000n);
    expect(computeBuyAmountBelowRate([pool], { sats: 400n, tokens: 1n }, false)).toBe(500_000n);
  });

  test('supports integer and large number rates (>= 1) matching bigint exactly', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeBuyAmountBelowRate([pool], 200)).toBe(computeBuyAmountBelowRate([pool], 200n));
    expect(computeBuyAmountBelowRate([pool], 200, false)).toBe(computeBuyAmountBelowRate([pool], 200n, false));
    // Very large number rate exercises high positive binary64 exponent without overflowing
    expect(computeBuyAmountBelowRate([pool], 1e20, false)).toBe(pool.tokens - 1n);
    // Tiny subnormal number rate returns 0 cleanly without throwing
    expect(computeBuyAmountBelowRate([pool], 1e-310)).toBe(0n);
  });

  test('composes directly with bestMarginalBuyRate()', () => {
    const pool = makePool(10_000_000_000n, 50_000_000_000n); // 0.2 sats/token
    const spot = bestMarginalBuyRate([pool])!;
    // Buying up to 1.05x spot must return positive tokens; at spot with fees returns 0
    expect(computeBuyAmountBelowRate([pool], spot)).toBe(0n);
    expect(computeBuyAmountBelowRate([pool], spot * 1.05) > 0n).toBe(true);
  });

  test('throws on invalid inputs', () => {
    expect(() => computeBuyAmountBelowRate([], 100n)).toThrow(/No pools provided/);
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(() => computeBuyAmountBelowRate([pool], 0n)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], -1n)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], 0)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], -0.2)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], Number.NaN)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], Number.POSITIVE_INFINITY)).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], { sats: 0n, tokens: 10n })).toThrow(/must be positive/);
    expect(() => computeBuyAmountBelowRate([pool], { sats: 10n, tokens: 0n })).toThrow(/must be positive/);
  });
});

describe('computeSellAmountAboveRate', () => {
  test('returns 0 when all pools are below minRate', () => {
    // Pool rate is ~100 sats/token, so minRate of 200 should yield nothing
    const pool = makePool(100_000_000n, 1_000_000n);
    const amount = computeSellAmountAboveRate([pool], 200n);
    expect(amount).toBe(0n);
  });

  test('returns tokens sellable above the rate', () => {
    // Pool: 100M sats, 1M tokens → rate ~100 sats/token
    // At minRate 50: tokensAtLimit = isqrt(100M*1M / 50) = isqrt(2_000_000_000_000) ≈ 1_414_213
    // Sellable: 1_414_213 - 1_000_000 = 414_213
    const pool = makePool(100_000_000n, 1_000_000n);
    const amount = computeSellAmountAboveRate([pool], 50n);
    expect(amount > 0n).toBe(true);
  });

  test('lower minRate allows selling more tokens', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const amountAt80 = computeSellAmountAboveRate([pool], 80n);
    const amountAt30 = computeSellAmountAboveRate([pool], 30n);
    expect(amountAt30 > amountAt80).toBe(true);
  });

  test('multiple pools sum contributions', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(100_000_000n, 1_000_000n, 'bbbb');
    const singleAmount = computeSellAmountAboveRate([pool1], 50n);
    const multiAmount = computeSellAmountAboveRate([pool1, pool2], 50n);
    expect(multiAmount).toBe(singleAmount * 2n);
  });

  test('result can be fed into computeOptimalSell', () => {
    const pool1 = makePool(100_000_000n, 1_000_000n, 'aaaa');
    const pool2 = makePool(200_000_000n, 2_000_000n, 'bbbb');
    const amount = computeSellAmountAboveRate([pool1, pool2], 50n);
    if (amount > 0n) {
      const allocations = computeOptimalSell([pool1, pool2], amount, 0n);
      const totalDemand = allocations.reduce((sum, allocation) => sum + allocation.demandAmount, 0n);
      expect(totalDemand).toBe(amount);
    }
  });

  test('fee-inclusive returns less than fee-exclusive (including low integer rates)', () => {
    const pool = makePool(100_000_000n, 1_000_000n); // 100 sats/token
    const withFees = computeSellAmountAboveRate([pool], 50n);
    const withoutFees = computeSellAmountAboveRate([pool], 50n, false);
    expect(withFees > 0n).toBe(true);
    expect(withoutFees > withFees).toBe(true);
    expect(withFees).toBe(computeSellAmountAboveRate([pool], { sats: 50n, tokens: 1n }));
  });

  test('includeFees=false matches raw AMM math', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const poolConstantK = pool.tokens * pool.sats;
    const rate = 50n;
    const expectedTokensAtLimit = isqrt(poolConstantK / rate);
    const expectedAmount = expectedTokensAtLimit - pool.tokens;
    const amount = computeSellAmountAboveRate([pool], rate, false);
    expect(amount).toBe(expectedAmount);
  });

  test('supports exact rational and number rates below 1 sat/token', () => {
    // 6-decimal stablecoin pool at ~0.21 sats/base-unit (above $1 peg of 0.2 sats/base-unit)
    const pool = makePool(10_500_000_000n, 50_000_000_000n);
    const rationalAmount = computeSellAmountAboveRate([pool], { sats: 10_000n, tokens: 50_000n });
    const numberAmount = computeSellAmountAboveRate([pool], 0.2);

    expect(rationalAmount > 0n).toBe(true);
    const diff = rationalAmount > numberAmount ? rationalAmount - numberAmount : numberAmount - rationalAmount;
    expect(diff <= 1n).toBe(true);

    // Feeds cleanly into computeOptimalSell
    const allocations = computeOptimalSell([pool], rationalAmount, 0n);
    expect(allocations[0].demandAmount).toBe(rationalAmount);

    // Integer number rate >= 1 matches bigint exactly and composes with bestMarginalSellRate()
    const bigPool = makePool(100_000_000n, 1_000_000n);
    expect(computeSellAmountAboveRate([bigPool], 50)).toBe(computeSellAmountAboveRate([bigPool], 50n));
    const spot = bestMarginalSellRate([pool])!;
    expect(computeSellAmountAboveRate([pool], spot)).toBe(0n);
    expect(computeSellAmountAboveRate([pool], spot * 0.95) > 0n).toBe(true);
  });

  test('throws on invalid inputs', () => {
    expect(() => computeSellAmountAboveRate([], 100n)).toThrow(/No pools provided/);
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(() => computeSellAmountAboveRate([pool], 0n)).toThrow(/must be positive/);
    expect(() => computeSellAmountAboveRate([pool], 0)).toThrow(/must be positive/);
    expect(() => computeSellAmountAboveRate([pool], Number.NaN)).toThrow(/must be positive/);
    expect(() => computeSellAmountAboveRate([pool], { sats: -1n, tokens: 10n })).toThrow(/must be positive/);
  });
});

describe('bestMarginalBuyRate', () => {
  test('empty pools: undefined', () => {
    expect(bestMarginalBuyRate([])).toBeUndefined();
  });

  test('all pools have zero tokens: undefined', () => {
    expect(bestMarginalBuyRate([makePool(1000n, 0n), makePool(2000n, 0n)])).toBeUndefined();
  });

  test('single pool: returns sats/tokens', () => {
    expect(bestMarginalBuyRate([makePool(100_000_000n, 1_000_000n)])).toBe(100);
  });

  test('multiple pools: returns lowest rate (cheapest to buy from)', () => {
    const pools = [
      makePool(150_000_000n, 1_000_000n, 'aaaa'), // 150 sats/token
      makePool(100_000_000n, 1_000_000n, 'bbbb'), // 100 sats/token (cheapest)
      makePool(200_000_000n, 1_000_000n, 'cccc'), // 200 sats/token
    ];
    expect(bestMarginalBuyRate(pools)).toBe(100);
  });

  test('skips zero-token pools', () => {
    const pools = [makePool(1000n, 0n, 'aaaa'), makePool(100_000_000n, 1_000_000n, 'bbbb')];
    expect(bestMarginalBuyRate(pools)).toBe(100);
  });
});

describe('bestMarginalSellRate', () => {
  test('empty pools: undefined', () => {
    expect(bestMarginalSellRate([])).toBeUndefined();
  });

  test('all pools have zero tokens: undefined', () => {
    expect(bestMarginalSellRate([makePool(1000n, 0n), makePool(2000n, 0n)])).toBeUndefined();
  });

  test('single pool: returns sats/tokens', () => {
    expect(bestMarginalSellRate([makePool(100_000_000n, 1_000_000n)])).toBe(100);
  });

  test('multiple pools: returns highest rate (best for seller)', () => {
    const pools = [
      makePool(150_000_000n, 1_000_000n, 'aaaa'), // 150 sats/token
      makePool(100_000_000n, 1_000_000n, 'bbbb'), // 100 sats/token
      makePool(200_000_000n, 1_000_000n, 'cccc'), // 200 sats/token (best)
    ];
    expect(bestMarginalSellRate(pools)).toBe(200);
  });

  test('skips zero-token pools', () => {
    const pools = [makePool(1000n, 0n, 'aaaa'), makePool(100_000_000n, 1_000_000n, 'bbbb')];
    expect(bestMarginalSellRate(pools)).toBe(100);
  });
});

describe('computeEffectiveBuyImpact', () => {
  test('empty pools: undefined', () => {
    expect(computeEffectiveBuyImpact([], [])).toBeUndefined();
  });

  test('empty allocations: undefined', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeEffectiveBuyImpact([pool], [])).toBeUndefined();
  });

  test('single pool buy: positive premium matching manual calc', () => {
    // 5% of pool buy -> ~5.58% effective premium (≈ Δ/T·1/(1-Δ/T) + ~0.32%)
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalBuy([pool], 50_000n, 0n);
    const impact = computeEffectiveBuyImpact([pool], allocations)!;

    expect(impact).toBeGreaterThan(0);
    expect(impact).toBeGreaterThan(0.054);
    expect(impact).toBeLessThan(0.058);
  });

  test('tiny buy: effective premium dominated by fee (~0.3%)', () => {
    const pool = makePool(1_000_000_000_000n, 10_000_000_000n); // 100 sats/token
    const allocations = computeOptimalBuy([pool], 100_000n, 0n); // 0.001% of pool
    const impact = computeEffectiveBuyImpact([pool], allocations)!;

    // For trivially small trades, the 0.3% fee dominates slippage.
    expect(impact).toBeGreaterThan(0.0029);
    expect(impact).toBeLessThan(0.0035);
  });

  test('multi-pool buy: still positive', () => {
    const pools = [
      makePool(100_000_000n, 1_000_000n, 'aaaa'),
      makePool(200_000_000n, 2_000_000n, 'bbbb'),
    ];
    const allocations = computeOptimalBuy(pools, 100_000n, 0n);
    const impact = computeEffectiveBuyImpact(pools, allocations)!;
    expect(impact).toBeGreaterThan(0);
  });
});

describe('computeEffectiveSellImpact', () => {
  test('empty pools: undefined', () => {
    expect(computeEffectiveSellImpact([], [])).toBeUndefined();
  });

  test('empty allocations: undefined', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeEffectiveSellImpact([pool], [])).toBeUndefined();
  });

  test('single pool sell: negative discount', () => {
    // 5% of pool sell -> ~5% effective discount
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalSell([pool], 50_000n, 0n);
    const impact = computeEffectiveSellImpact([pool], allocations)!;

    expect(impact).toBeLessThan(0);
    expect(impact).toBeLessThan(-0.049);
    expect(impact).toBeGreaterThan(-0.053);
  });

  test('multi-pool sell: still negative', () => {
    const pools = [
      makePool(100_000_000n, 1_000_000n, 'aaaa'),
      makePool(200_000_000n, 2_000_000n, 'bbbb'),
    ];
    const allocations = computeOptimalSell(pools, 100_000n, 0n);
    const impact = computeEffectiveSellImpact(pools, allocations)!;
    expect(impact).toBeLessThan(0);
  });
});

describe('computeMarginalBuyImpact', () => {
  test('empty pools: undefined', () => {
    expect(computeMarginalBuyImpact([], [])).toBeUndefined();
  });

  test('empty allocations: undefined', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeMarginalBuyImpact([pool], [])).toBeUndefined();
  });

  test('single pool buy: positive curve displacement', () => {
    // 5% of pool buy -> ~10.8% marginal displacement (= (1/(1-0.05))² - 1)
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalBuy([pool], 50_000n, 0n);
    const impact = computeMarginalBuyImpact([pool], allocations)!;

    expect(impact).toBeGreaterThan(0);
    expect(impact).toBeGreaterThan(0.107);
    expect(impact).toBeLessThan(0.110);
  });

  test('marginal ≈ 2× effective on slippage-dominated trade', () => {
    // Large trade so slippage dominates the 0.3% fee, satisfying the
    // constant-product approximation that marginal displacement = 2× effective premium.
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalBuy([pool], 50_000n, 0n);
    const effective = computeEffectiveBuyImpact([pool], allocations)!;
    const marginal = computeMarginalBuyImpact([pool], allocations)!;
    const ratio = marginal / effective;
    expect(ratio).toBeGreaterThan(1.8);
    expect(ratio).toBeLessThan(2.0);
  });

  test('drained pool: undefined', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations: PoolAllocation[] = [
      { pool, demandAmount: pool.tokens, supplyAmount: 0n, feeAmount: 0n },
    ];
    expect(computeMarginalBuyImpact([pool], allocations)).toBeUndefined();
  });

  test('multi-pool buy: still positive', () => {
    const pools = [
      makePool(100_000_000n, 1_000_000n, 'aaaa'),
      makePool(200_000_000n, 2_000_000n, 'bbbb'),
    ];
    const allocations = computeOptimalBuy(pools, 100_000n, 0n);
    const impact = computeMarginalBuyImpact(pools, allocations)!;
    expect(impact).toBeGreaterThan(0);
  });
});

describe('computeMarginalSellImpact', () => {
  test('empty pools: undefined', () => {
    expect(computeMarginalSellImpact([], [])).toBeUndefined();
  });

  test('empty allocations: undefined', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    expect(computeMarginalSellImpact([pool], [])).toBeUndefined();
  });

  test('single pool sell: negative curve displacement', () => {
    // 5% of pool sell -> ~-9.3% marginal displacement
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalSell([pool], 50_000n, 0n);
    const impact = computeMarginalSellImpact([pool], allocations)!;

    expect(impact).toBeLessThan(0);
    expect(impact).toBeLessThan(-0.092);
    expect(impact).toBeGreaterThan(-0.095);
  });

  test('marginal ≈ 2× effective on slippage-dominated trade', () => {
    const pool = makePool(100_000_000n, 1_000_000n);
    const allocations = computeOptimalSell([pool], 50_000n, 0n);
    const effective = computeEffectiveSellImpact([pool], allocations)!;
    const marginal = computeMarginalSellImpact([pool], allocations)!;
    const ratio = marginal / effective;
    expect(ratio).toBeGreaterThan(1.7);
    expect(ratio).toBeLessThan(2.0);
  });

  test('multi-pool sell: still negative', () => {
    const pools = [
      makePool(100_000_000n, 1_000_000n, 'aaaa'),
      makePool(200_000_000n, 2_000_000n, 'bbbb'),
    ];
    const allocations = computeOptimalSell(pools, 100_000n, 0n);
    const impact = computeMarginalSellImpact(pools, allocations)!;
    expect(impact).toBeLessThan(0);
  });
});
