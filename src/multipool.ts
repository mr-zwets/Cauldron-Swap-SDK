import type { CauldronActivePool, PoolAllocation } from './interfaces.js';

// Fixed-point precision of the square roots the split is computed from
const ROOT_PRECISION_BITS = 64n;

// Upper bound on the dust limit of a pool output, a pool holding less than this can not be recreated
const POOL_OUTPUT_DUST = 705n;

// Conservative max pools per transaction to stay within the 100KB consensus limit.
// Each pool adds ~277 bytes (input + output), so 350 pools ≈ 97KB leaving room for user I/O.
export const MAX_POOLS_PER_TRANSACTION = 350;

export function isqrt(value: bigint): bigint {
  if (value < 0n) throw new Error('isqrt of negative number');
  if (value === 0n) return 0n;
  let current = value;
  let next = (current + 1n) / 2n;
  while (next < current) {
    current = next;
    next = (current + value / current) / 2n;
  }
  return current;
}

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Sats a buyer must supply (incl. 0.3% fee) to take `demandTokens` out of a single pool.
 */
export function calcBuyFromPool(pool: CauldronActivePool, demandTokens: bigint): { supplyAmount: bigint; feeAmount: bigint } {
  if (demandTokens === 0n) return { supplyAmount: 0n, feeAmount: 0n };
  const poolConstantK = BigInt(pool.tokens) * BigInt(pool.sats);
  const newTokens = BigInt(pool.tokens) - demandTokens;
  if (newTokens <= 0n) throw new Error('Cannot buy more tokens than pool has');
  const newSatsExclFee = ceilDiv(poolConstantK, newTokens);
  const tradeValue = newSatsExclFee - BigInt(pool.sats);
  // The contract computes fee on the total sats delta (which includes the fee),
  // so we solve: fee = ceil(3 * tradeValue / 997)
  const feeAmount = ceilDiv(tradeValue * 3n, 997n);
  const supplyAmount = tradeValue + feeAmount;
  return { supplyAmount, feeAmount };
}

/**
 * Sats a seller receives (net of 0.3% fee) when putting `demandTokens` into a single pool.
 */
export function calcSellToPool(pool: CauldronActivePool, demandTokens: bigint): { supplyAmount: bigint; feeAmount: bigint } {
  if (demandTokens === 0n) return { supplyAmount: 0n, feeAmount: 0n };
  const poolConstantK = BigInt(pool.tokens) * BigInt(pool.sats);
  const newTokens = BigInt(pool.tokens) + demandTokens;
  const newSatsExclFee = ceilDiv(poolConstantK, newTokens);
  const tradeValue = BigInt(pool.sats) - newSatsExclFee;
  if (tradeValue <= 0n) return { supplyAmount: 0n, feeAmount: 0n };
  const feeAmount = tradeValue * 3n / 1000n;
  const supplyAmount = tradeValue - feeAmount;
  return { supplyAmount, feeAmount };
}

/**
 * Split a trade so that every used pool ends up at the same marginal rate.
 *
 * A pool's marginal rate is K / tokens^2, so at a shared rate its reserve is proportional to sqrt(K). The
 * reserves of the used pools have to add up to their current total plus the trade, which gives each one
 * directly: totalTokensAfter * sqrt(K) / sum of sqrt(K).
 */
function solveAllocations(
  pools: CauldronActivePool[],
  totalTokens: bigint,
  direction: 'buy' | 'sell',
): Array<{ pool: CauldronActivePool; demand: bigint }> {
  const isBuy = direction === 'buy';
  const tokensDelta = isBuy ? -totalTokens : totalTokens;
  const poolStates = pools.map(pool => {
    const tokens = BigInt(pool.tokens);
    const poolConstantK = tokens * BigInt(pool.sats);
    return { pool, tokens, poolConstantK, root: isqrt(poolConstantK << (2n * ROOT_PRECISION_BITS)), newTokens: tokens };
  });

  // Take pools from best to worst rate (root / tokens) for as long as the trade reaches the next one's rate
  const bestFirst = poolStates.toSorted((first, second) => {
    const rateDifference = first.root * second.tokens - second.root * first.tokens;
    if (rateDifference === 0n) return 0;
    return (rateDifference < 0n) === isBuy ? -1 : 1;
  });
  let usedCount = 0;
  let rootSum = 0n;
  let tokensAfter = tokensDelta;
  for (const { root, tokens } of bestFirst) {
    const tokensAtSharedRate = root * (tokensAfter + tokens);
    const currentTokens = tokens * (rootSum + root);
    if (isBuy ? tokensAtSharedRate >= currentTokens : tokensAtSharedRate <= currentTokens) break;
    usedCount += 1;
    rootSum += root;
    tokensAfter += tokens;
  }
  for (const state of bestFirst.slice(0, usedCount)) {
    const sharedRateTokens = state.root * tokensAfter / rootSum;
    state.newTokens = sharedRateTokens > 0n ? sharedRateTokens : 1n;
  }

  // Rounding leaves the total off by less than one token per pool. Settle it a token at a time where it is
  // worth the most: one more token in a pool frees up K / (newTokens * (newTokens + 1)) sats
  let missingTokens = poolStates.reduce((sum, state) => sum + state.tokens - state.newTokens, tokensDelta);
  while (missingTokens !== 0n) {
    const isAdding = missingTokens > 0n;
    let bestState: typeof poolStates[number] | undefined;
    let bestDivisor = 0n;
    for (const state of poolStates) {
      if (isAdding ? isBuy && state.newTokens >= state.tokens : state.newTokens <= (isBuy ? 1n : state.tokens)) continue;
      const divisor = state.newTokens * (isAdding ? state.newTokens + 1n : state.newTokens - 1n);
      const rateDifference = bestState ? state.poolConstantK * bestDivisor - bestState.poolConstantK * divisor : 0n;
      if (!bestState || (isAdding ? rateDifference > 0n : rateDifference < 0n)) {
        bestState = state;
        bestDivisor = divisor;
      }
    }
    if (!bestState) throw new Error('Insufficient liquidity across all pools');
    const step = isAdding ? 1n : -1n;
    bestState.newTokens += step;
    missingTokens -= step;
  }

  return poolStates
    .map(({ pool, tokens, newTokens }) => ({ pool, demand: isBuy ? tokens - newTokens : newTokens - tokens }))
    .filter(allocation => allocation.demand > 0n);
}

function solveBuyAllocations(pools: CauldronActivePool[], totalTokensToBuy: bigint) {
  // At least 1 token has to stay in each pool
  const totalLiquidity = pools.reduce((sum, pool) => sum + BigInt(pool.tokens) - 1n, 0n);
  if (totalLiquidity < totalTokensToBuy) {
    throw new Error('Insufficient liquidity across all pools');
  }
  return solveAllocations(pools, totalTokensToBuy, 'buy');
}

function solveSellAllocations(pools: CauldronActivePool[], totalTokensToSell: bigint) {
  // A sell can not leave a pool below dust. Dropping one only lowers the rate, and so the BCH left in the
  // others, further: pools that end up below dust never become usable again
  let usablePools = pools;
  while (usablePools.length > 0) {
    const allocations = solveAllocations(usablePools, totalTokensToSell, 'sell');
    const drainedPools = new Set(allocations
      .filter(({ pool, demand }) => BigInt(pool.sats) - calcSellToPool(pool, demand).supplyAmount < POOL_OUTPUT_DUST)
      .map(allocation => allocation.pool));
    if (drainedPools.size === 0) return allocations;
    usablePools = usablePools.filter(pool => !drainedPools.has(pool));
  }
  throw new Error('Insufficient liquidity across all pools');
}

/**
 * Cheapest pool's spot rate (sats per token) — what an infinitesimal buy would
 * pay before fees. Returns `undefined` when no pool has positive token reserves.
 */
export function bestMarginalBuyRate(pools: CauldronActivePool[]): number | undefined {
  let best = Number.POSITIVE_INFINITY;
  for (const pool of pools) {
    if (pool.tokens <= 0) continue;
    const rate = pool.sats / pool.tokens;
    if (rate < best) best = rate;
  }
  return Number.isFinite(best) ? best : undefined;
}

/**
 * Best pool's spot rate (sats per token) — what an infinitesimal sell would
 * receive before fees. Returns `undefined` when no pool has positive token reserves.
 */
export function bestMarginalSellRate(pools: CauldronActivePool[]): number | undefined {
  let best = 0;
  for (const pool of pools) {
    if (pool.tokens <= 0) continue;
    const rate = pool.sats / pool.tokens;
    if (rate > best) best = rate;
  }
  return best > 0 ? best : undefined;
}

/**
 * Premium the buyer pays above the marginal spot rate (volume-weighted fill
 * cost vs. cheapest pool's pre-trade rate):
 *
 *   (effective_sats_per_token − best_marginal_buy_rate) / best_marginal_buy_rate
 *
 * Always non-negative for valid buys. Returns `undefined` when there are no
 * allocations or no pool has liquidity.
 *
 * See {@link computeMarginalBuyImpact} for the curve-displacement metric used
 * by the Cauldron web UI.
 */
export function computeEffectiveBuyImpact(
  pools: CauldronActivePool[],
  allocations: PoolAllocation[]
): number | undefined {
  const spot = bestMarginalBuyRate(pools);
  if (spot === undefined) return undefined;
  let totalSupply = 0n;
  let totalDemand = 0n;
  for (const alloc of allocations) {
    totalSupply += alloc.supplyAmount;
    totalDemand += alloc.demandAmount;
  }
  if (totalDemand === 0n) return undefined;
  const effective = Number(totalSupply) / Number(totalDemand);
  return (effective - spot) / spot;
}

/**
 * Discount the seller receives below the marginal spot rate (volume-weighted
 * received-sats per token sold vs. best pool's pre-trade rate):
 *
 *   (effective_sats_per_token − best_marginal_sell_rate) / best_marginal_sell_rate
 *
 * Always non-positive for valid sells. Returns `undefined` when there are no
 * allocations or no pool has liquidity.
 */
export function computeEffectiveSellImpact(
  pools: CauldronActivePool[],
  allocations: PoolAllocation[]
): number | undefined {
  const spot = bestMarginalSellRate(pools);
  if (spot === undefined) return undefined;
  let totalSupply = 0n;
  let totalDemand = 0n;
  for (const alloc of allocations) {
    totalSupply += alloc.supplyAmount;
    totalDemand += alloc.demandAmount;
  }
  if (totalDemand === 0n) return undefined;
  const effective = Number(totalSupply) / Number(totalDemand);
  return (effective - spot) / spot;
}

/**
 * How far a buy moves the pool's marginal rate ("price impact" in the
 * Cauldron web UI):
 *
 *   (best_marginal_rate_after − before) / before
 *
 * For constant-product, on small buys this is roughly 2× the effective
 * premium (see {@link computeEffectiveBuyImpact}). Always non-negative for
 * valid buys. Returns `undefined` when pool/allocation data is inconsistent.
 */
export function computeMarginalBuyImpact(
  pools: CauldronActivePool[],
  allocations: PoolAllocation[]
): number | undefined {
  const before = bestMarginalBuyRate(pools);
  if (before === undefined) return undefined;
  let after = Number.POSITIVE_INFINITY;
  for (const alloc of allocations) {
    const pool = alloc.pool;
    const newTokens = BigInt(pool.tokens) - alloc.demandAmount;
    if (newTokens <= 0n) continue;
    const k = BigInt(pool.tokens) * BigInt(pool.sats);
    const newSatsExclFee = ceilDiv(k, newTokens);
    const tradeValue = newSatsExclFee - BigInt(pool.sats);
    const fee = ceilDiv(tradeValue * 3n, 997n);
    const newSats = newSatsExclFee + fee;
    const rate = Number(newSats) / Number(newTokens);
    if (rate < after) after = rate;
  }
  if (!Number.isFinite(after)) return undefined;
  return (after - before) / before;
}

/**
 * How far a sell moves the pool's marginal rate:
 *
 *   (best_marginal_rate_after − before) / before
 *
 * For constant-product, on small sells this is roughly 2× the effective
 * discount (see {@link computeEffectiveSellImpact}). Always non-positive
 * for valid sells (rate drops). Returns `undefined` when pool/allocation
 * data is inconsistent.
 */
export function computeMarginalSellImpact(
  pools: CauldronActivePool[],
  allocations: PoolAllocation[]
): number | undefined {
  const before = bestMarginalSellRate(pools);
  if (before === undefined) return undefined;
  let after = 0;
  for (const alloc of allocations) {
    const pool = alloc.pool;
    const newTokens = BigInt(pool.tokens) + alloc.demandAmount;
    const k = BigInt(pool.tokens) * BigInt(pool.sats);
    const newSatsExclFee = ceilDiv(k, newTokens);
    const tradeValue = BigInt(pool.sats) - newSatsExclFee;
    if (tradeValue <= 0n) continue;
    const fee = tradeValue * 3n / 1000n;
    const newSats = newSatsExclFee + fee;
    const rate = Number(newSats) / Number(newTokens);
    if (rate > after) after = rate;
  }
  if (after <= 0) return undefined;
  return (after - before) / before;
}

/**
 * Price expressed in satoshis per token base unit.
 *
 * Accepts:
 * - `bigint`: integer sats per base unit (e.g. `150n`)
 * - `{ sats: bigint; tokens: bigint }`: exact rational rate (`sats / tokens`), ideal for
 *   high-decimal tokens where 1 base unit is worth less than 1 satoshi (e.g. 6-decimal stablecoins)
 * - `number`: finite positive sats per base unit (matches `bestMarginalBuyRate` / `bestMarginalSellRate`)
 */
export type SatsPerTokenRate = bigint | number | { sats: bigint; tokens: bigint };

function numberToRational(value: number): { sats: bigint; tokens: bigint } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value, false);
  const bits = view.getBigUint64(0, false);
  const biasedExp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);

  let mantissa = biasedExp === 0 ? frac : (1n << 52n) + frac;
  let exp = biasedExp === 0 ? -1074 : biasedExp - 1075;

  while ((mantissa & 1n) === 0n) {
    mantissa >>= 1n;
    exp += 1;
  }

  return exp >= 0
    ? { sats: mantissa << BigInt(exp), tokens: 1n }
    : { sats: mantissa, tokens: 1n << BigInt(-exp) };
}

function normalizeRate(rate: SatsPerTokenRate, label: string): { sats: bigint; tokens: bigint } {
  if (typeof rate === 'bigint') {
    if (rate <= 0n) throw new Error(`${label} must be positive`);
    return { sats: rate, tokens: 1n };
  }
  if (typeof rate === 'number') {
    if (!Number.isFinite(rate) || rate <= 0) throw new Error(`${label} must be positive`);
    return numberToRational(rate);
  }
  if (rate.sats <= 0n || rate.tokens <= 0n) {
    throw new Error(`${label} must be positive`);
  }
  return rate;
}

/**
 * Max tokens buyable across `pools` before the marginal price exceeds `maxSatsPerToken`.
 */
export function computeBuyAmountBelowRate(
  pools: CauldronActivePool[],
  maxSatsPerToken: SatsPerTokenRate,
  includeFees: boolean = true
): bigint {
  if (pools.length === 0) throw new Error('No pools provided');
  const { sats, tokens: rateTokens } = normalizeRate(maxSatsPerToken, 'maxSatsPerToken');

  // The 0.3% fee makes the effective rate 1.003x the raw AMM rate.
  // Solve at the fee-adjusted raw rate: (sats / rateTokens) * (1000 / 1003)
  // without truncating small or sub-sat rates before taking the square root.
  const numEff = includeFees ? sats * 1000n : sats;
  const denEff = includeFees ? rateTokens * 1003n : rateTokens;

  let totalAmount = 0n;
  for (const pool of pools) {
    const poolConstantK = BigInt(pool.tokens) * BigInt(pool.sats);
    const tokens = BigInt(pool.tokens);
    const target = poolConstantK * denEff;
    let tokensAtLimit = isqrt(target / numEff);
    // Ceiling so remaining marginal rate K / tokensAtLimit^2 never exceeds the limit
    if (tokensAtLimit * tokensAtLimit * numEff < target) {
      tokensAtLimit += 1n;
    }
    if (tokensAtLimit < tokens) {
      totalAmount += tokens - tokensAtLimit;
    }
  }
  return totalAmount;
}

/**
 * Max tokens sellable across `pools` before the marginal price drops below `minSatsPerToken`.
 */
export function computeSellAmountAboveRate(
  pools: CauldronActivePool[],
  minSatsPerToken: SatsPerTokenRate,
  includeFees: boolean = true
): bigint {
  if (pools.length === 0) throw new Error('No pools provided');
  const { sats, tokens: rateTokens } = normalizeRate(minSatsPerToken, 'minSatsPerToken');

  // The 0.3% fee means the user receives 0.997x the raw AMM rate.
  // Solve at the fee-adjusted raw rate: (sats / rateTokens) * (1000 / 997)
  // without truncating small or sub-sat rates before taking the square root.
  const numEff = includeFees ? sats * 1000n : sats;
  const denEff = includeFees ? rateTokens * 997n : rateTokens;

  let totalAmount = 0n;
  for (const pool of pools) {
    const poolConstantK = BigInt(pool.tokens) * BigInt(pool.sats);
    const tokens = BigInt(pool.tokens);
    // Floor so remaining marginal rate K / tokensAtLimit^2 stays at or above the limit
    const tokensAtLimit = isqrt((poolConstantK * denEff) / numEff);
    if (tokensAtLimit > tokens) {
      totalAmount += tokensAtLimit - tokens;
    }
  }
  return totalAmount;
}

/**
 * Split a buy of `totalTokensToBuy` optimally across pools, eliminating pools whose savings don't justify their tx byte cost.
 */
export function computeOptimalBuy(
  pools: CauldronActivePool[],
  totalTokensToBuy: bigint,
  txFeePerByte: bigint = 1n,
  maxPools: number = MAX_POOLS_PER_TRANSACTION
): PoolAllocation[] {
  if (pools.length === 0) throw new Error('No pools provided');

  let allocations = solveBuyAllocations(pools, totalTokensToBuy);

  // Pool elimination: drop pools whose savings < tx byte cost
  if (allocations.length > 1) {
    const poolByteCost = 197n * txFeePerByte;
    let changed = true;
    while (changed && allocations.length > 1) {
      changed = false;
      allocations.sort((a, b) => (a.demand < b.demand ? -1 : a.demand > b.demand ? 1 : 0));

      const smallest = allocations[0];
      if (smallest.demand <= 0n) {
        allocations = allocations.slice(1);
        changed = true;
        continue;
      }

      const currentTotalCost = allocations.reduce(
        (sum, allocation) => sum + calcBuyFromPool(allocation.pool, allocation.demand).supplyAmount, 0n
      );

      const remainingPools = allocations.slice(1).map(allocation => allocation.pool);
      try {
        const newAllocations = solveBuyAllocations(remainingPools, totalTokensToBuy);
        const newTotalCost = newAllocations.reduce(
          (sum, allocation) => sum + calcBuyFromPool(allocation.pool, allocation.demand).supplyAmount, 0n
        );

        if (newTotalCost - currentTotalCost < poolByteCost) {
          allocations = newAllocations;
          changed = true;
        }
      } catch {
        // Can't fulfill without this pool, keep it
      }
    }
  }

  // Hard cap: limit pools to stay within tx size limits
  if (allocations.length > maxPools) {
    allocations.sort((a, b) => (b.demand > a.demand ? 1 : b.demand < a.demand ? -1 : 0));
    const cappedPools = allocations.slice(0, maxPools).map(allocation => allocation.pool);
    allocations = solveBuyAllocations(cappedPools, totalTokensToBuy);
  }

  return allocations.map(allocation => {
    const { supplyAmount, feeAmount } = calcBuyFromPool(allocation.pool, allocation.demand);
    return { pool: allocation.pool, demandAmount: allocation.demand, supplyAmount, feeAmount };
  });
}

/**
 * Split a sell of `totalTokensToSell` optimally across pools, eliminating pools whose savings don't justify their tx byte cost.
 */
export function computeOptimalSell(
  pools: CauldronActivePool[],
  totalTokensToSell: bigint,
  txFeePerByte: bigint = 1n,
  maxPools: number = MAX_POOLS_PER_TRANSACTION
): PoolAllocation[] {
  if (pools.length === 0) throw new Error('No pools provided');

  let allocations = solveSellAllocations(pools, totalTokensToSell);

  // Pool elimination: drop pools whose savings < tx byte cost
  if (allocations.length > 1) {
    const poolByteCost = 197n * txFeePerByte;
    let changed = true;
    while (changed && allocations.length > 1) {
      changed = false;
      allocations.sort((a, b) => (a.demand < b.demand ? -1 : a.demand > b.demand ? 1 : 0));

      const smallest = allocations[0];
      if (smallest.demand <= 0n) {
        allocations = allocations.slice(1);
        changed = true;
        continue;
      }

      const currentTotalReceived = allocations.reduce(
        (sum, allocation) => sum + calcSellToPool(allocation.pool, allocation.demand).supplyAmount, 0n
      );

      const remainingPools = allocations.slice(1).map(allocation => allocation.pool);
      try {
        const newAllocations = solveSellAllocations(remainingPools, totalTokensToSell);
        const newTotalReceived = newAllocations.reduce(
          (sum, allocation) => sum + calcSellToPool(allocation.pool, allocation.demand).supplyAmount, 0n
        );

        if (currentTotalReceived - newTotalReceived < poolByteCost) {
          allocations = newAllocations;
          changed = true;
        }
      } catch {
        // Can't fulfill without this pool, keep it
      }
    }
  }

  // Hard cap: limit pools to stay within tx size limits
  if (allocations.length > maxPools) {
    allocations.sort((a, b) => (b.demand > a.demand ? 1 : b.demand < a.demand ? -1 : 0));
    const cappedPools = allocations.slice(0, maxPools).map(allocation => allocation.pool);
    allocations = solveSellAllocations(cappedPools, totalTokensToSell);
  }

  return allocations.map(allocation => {
    const { supplyAmount, feeAmount } = calcSellToPool(allocation.pool, allocation.demand);
    return { pool: allocation.pool, demandAmount: allocation.demand, supplyAmount, feeAmount };
  });
}
