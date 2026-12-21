import type { CauldronActivePool, PoolAllocation } from './interfaces.js';

const RATE_DENOMINATOR = 10n ** 13n;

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

function marginalRate(poolConstantK: bigint, tokens: bigint): bigint {
  return poolConstantK * RATE_DENOMINATOR / (tokens * tokens);
}

function solveBuyAllocations(
  pools: CauldronActivePool[],
  totalTokensToBuy: bigint
): Array<{ pool: CauldronActivePool; demand: bigint }> {
  const poolData = pools.map(pool => ({
    pool,
    poolConstantK: BigInt(pool.tokens) * BigInt(pool.sats),
    tokens: BigInt(pool.tokens),
  }));

  // Check total liquidity (leave at least 1 token in each pool)
  const totalLiquidity = poolData.reduce((sum, poolInfo) => sum + poolInfo.tokens - 1n, 0n);
  if (totalLiquidity < totalTokensToBuy) {
    throw new Error('Insufficient liquidity across all pools');
  }

  // Binary search on target marginal rate
  // At rate r, pool i provides demand = tokens_i - isqrt(K_i * RD / r) (if positive)
  // Higher rate → more demand
  let low = 0n;
  let high = poolData.reduce((maxRate, poolInfo) => {
    const rate = poolInfo.poolConstantK * RATE_DENOMINATOR; // rate when pool has 1 token
    return rate > maxRate ? rate : maxRate;
  }, 0n);

  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    let totalDemand = 0n;
    for (const poolInfo of poolData) {
      const newTokens = isqrt(poolInfo.poolConstantK * RATE_DENOMINATOR / mid);
      if (newTokens < poolInfo.tokens) {
        totalDemand += poolInfo.tokens - newTokens;
      }
    }
    if (totalDemand >= totalTokensToBuy) {
      high = mid;
    } else {
      low = mid;
    }
  }

  // Compute allocations at rate = high (gives demand >= target)
  const allocations: Array<{ pool: CauldronActivePool; demand: bigint }> = [];
  for (const poolInfo of poolData) {
    const newTokens = isqrt(poolInfo.poolConstantK * RATE_DENOMINATOR / high);
    if (newTokens < poolInfo.tokens) {
      allocations.push({ pool: poolInfo.pool, demand: poolInfo.tokens - newTokens });
    }
  }

  // Stepper: adjust total to exactly match target
  let totalDemand = allocations.reduce((sum, allocation) => sum + allocation.demand, 0n);

  // If overshot, remove 1 token at a time from pool with highest marginal rate
  while (totalDemand > totalTokensToBuy) {
    let worstIdx = 0;
    let worstRate = -1n;
    for (let idx = 0; idx < allocations.length; idx++) {
      const allocation = allocations[idx];
      const poolConstantK = BigInt(allocation.pool.tokens) * BigInt(allocation.pool.sats);
      const newTokens = BigInt(allocation.pool.tokens) - allocation.demand;
      const rate = marginalRate(poolConstantK, newTokens);
      if (rate > worstRate) {
        worstRate = rate;
        worstIdx = idx;
      }
    }
    allocations[worstIdx].demand -= 1n;
    totalDemand -= 1n;
    if (allocations[worstIdx].demand === 0n) {
      allocations.splice(worstIdx, 1);
    }
  }

  // If undershot, add 1 token at a time from pool with lowest next marginal rate
  while (totalDemand < totalTokensToBuy) {
    let bestIdx = -1;
    let bestRate = 2n ** 128n;

    for (let idx = 0; idx < allocations.length; idx++) {
      const allocation = allocations[idx];
      const poolConstantK = BigInt(allocation.pool.tokens) * BigInt(allocation.pool.sats);
      const newTokens = BigInt(allocation.pool.tokens) - allocation.demand - 1n;
      if (newTokens <= 0n) continue;
      const rate = marginalRate(poolConstantK, newTokens);
      if (rate < bestRate) {
        bestRate = rate;
        bestIdx = idx;
      }
    }

    // Consider pools not yet in allocations
    for (const poolInfo of poolData) {
      if (allocations.some(allocation => allocation.pool === poolInfo.pool)) continue;
      const rate = marginalRate(poolInfo.poolConstantK, poolInfo.tokens - 1n);
      if (rate < bestRate) {
        bestRate = rate;
        allocations.push({ pool: poolInfo.pool, demand: 0n });
        bestIdx = allocations.length - 1;
      }
    }

    if (bestIdx === -1) throw new Error('Insufficient liquidity across all pools');
    allocations[bestIdx].demand += 1n;
    totalDemand += 1n;
  }

  return allocations.filter(allocation => allocation.demand > 0n);
}

function solveSellAllocations(
  pools: CauldronActivePool[],
  totalTokensToSell: bigint
): Array<{ pool: CauldronActivePool; demand: bigint }> {
  const poolData = pools.map(pool => ({
    pool,
    poolConstantK: BigInt(pool.tokens) * BigInt(pool.sats),
    tokens: BigInt(pool.tokens),
  }));

  // For selling: at rate r, pool i accepts: isqrt(K_i * RD / r) - tokens_i (if positive)
  // Lower rate → more demand

  // Binary search
  let high = poolData.reduce((maxRate, poolInfo) => {
    const rate = marginalRate(poolInfo.poolConstantK, poolInfo.tokens);
    return rate > maxRate ? rate : maxRate;
  }, 0n);
  let low = 1n;

  // Check if sufficient liquidity at minimum rate
  let demandAtLow = 0n;
  for (const poolInfo of poolData) {
    const newTokens = isqrt(poolInfo.poolConstantK * RATE_DENOMINATOR / low);
    if (newTokens > poolInfo.tokens) {
      demandAtLow += newTokens - poolInfo.tokens;
    }
  }
  if (demandAtLow < totalTokensToSell) {
    throw new Error('Insufficient liquidity across all pools');
  }

  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    let totalDemand = 0n;
    for (const poolInfo of poolData) {
      const newTokens = isqrt(poolInfo.poolConstantK * RATE_DENOMINATOR / mid);
      if (newTokens > poolInfo.tokens) {
        totalDemand += newTokens - poolInfo.tokens;
      }
    }
    if (totalDemand >= totalTokensToSell) {
      low = mid;
    } else {
      high = mid;
    }
  }

  // Compute allocations at rate = low (gives demand >= target)
  const allocations: Array<{ pool: CauldronActivePool; demand: bigint }> = [];
  for (const poolInfo of poolData) {
    const newTokens = isqrt(poolInfo.poolConstantK * RATE_DENOMINATOR / low);
    if (newTokens > poolInfo.tokens) {
      allocations.push({ pool: poolInfo.pool, demand: newTokens - poolInfo.tokens });
    }
  }

  // Stepper: adjust total to exactly match target
  let totalDemand = allocations.reduce((sum, allocation) => sum + allocation.demand, 0n);

  // If overshot, remove 1 token from pool with lowest current marginal rate (worst for seller)
  while (totalDemand > totalTokensToSell) {
    let worstIdx = 0;
    let worstRate = 2n ** 128n;
    for (let idx = 0; idx < allocations.length; idx++) {
      const allocation = allocations[idx];
      const poolConstantK = BigInt(allocation.pool.tokens) * BigInt(allocation.pool.sats);
      const newTokens = BigInt(allocation.pool.tokens) + allocation.demand;
      const rate = marginalRate(poolConstantK, newTokens);
      if (rate < worstRate) {
        worstRate = rate;
        worstIdx = idx;
      }
    }
    allocations[worstIdx].demand -= 1n;
    totalDemand -= 1n;
    if (allocations[worstIdx].demand === 0n) {
      allocations.splice(worstIdx, 1);
    }
  }

  // If undershot, add 1 token to pool with highest next marginal rate (best for seller)
  while (totalDemand < totalTokensToSell) {
    let bestIdx = -1;
    let bestRate = -1n;

    for (let idx = 0; idx < allocations.length; idx++) {
      const allocation = allocations[idx];
      const poolConstantK = BigInt(allocation.pool.tokens) * BigInt(allocation.pool.sats);
      const newTokens = BigInt(allocation.pool.tokens) + allocation.demand + 1n;
      const rate = marginalRate(poolConstantK, newTokens);
      if (rate > bestRate) {
        bestRate = rate;
        bestIdx = idx;
      }
    }

    // Consider pools not yet in allocations
    for (const poolInfo of poolData) {
      if (allocations.some(allocation => allocation.pool === poolInfo.pool)) continue;
      const rate = marginalRate(poolInfo.poolConstantK, poolInfo.tokens + 1n);
      if (rate > bestRate) {
        bestRate = rate;
        allocations.push({ pool: poolInfo.pool, demand: 0n });
        bestIdx = allocations.length - 1;
      }
    }

    if (bestIdx === -1) throw new Error('Insufficient liquidity across all pools');
    allocations[bestIdx].demand += 1n;
    totalDemand += 1n;
  }

  return allocations.filter(allocation => allocation.demand > 0n);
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
