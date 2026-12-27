import type { CauldronActivePool, PoolAllocation, SwapPool } from './interfaces.js';
import { buyFeeFactor, quoteBuy, quoteSell, sellFeeFactor } from './poolQuotes.js';

export { ceilDiv } from './poolQuotes.js';

// Fixed-point precision of the square roots the split is computed from
const ROOT_PRECISION_BITS = 64n;

// Upper bound on the dust limit of a pool output, a pool holding less than this can not be recreated
const POOL_OUTPUT_DUST = 705n;

// Conservative max pools per transaction to stay within the 100KB consensus limit.
// Each pool adds ~277 bytes (input + output), so 350 pools ≈ 97KB leaving room for user I/O.
export const MAX_POOLS_PER_TRANSACTION = 350;
// Guanaco pools are larger, this many take up about as much space as the maximum number of Cauldron pools
const MAX_POOLS_WITH_GUANACO = 250;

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

/**
 * Sats a buyer must supply (incl. pool fees) to take `demandTokens` out of a single pool.
 */
export function calcBuyFromPool(pool: SwapPool, demandTokens: bigint): { supplyAmount: bigint; feeAmount: bigint } {
  if (demandTokens === 0n) return { supplyAmount: 0n, feeAmount: 0n };
  const { supplyAmount, feeAmount } = quoteBuy(pool, demandTokens);
  return { supplyAmount, feeAmount };
}

/**
 * Sats a seller receives (net of pool fees) when putting `demandTokens` into a single pool. Negative when
 * a Guanaco sale is too small to pay for its own treasury output.
 */
export function calcSellToPool(pool: SwapPool, demandTokens: bigint): { supplyAmount: bigint; feeAmount: bigint } {
  if (demandTokens === 0n) return { supplyAmount: 0n, feeAmount: 0n };
  const { supplyAmount, feeAmount } = quoteSell(pool, demandTokens);
  return { supplyAmount, feeAmount };
}

// K used to compare marginal rates between pools, scaled by the pool's fee so that pools of different fee
// tiers end up at the same rate after fees. Scaled relative to Cauldron, whose K is left as is
function buyRateConstant(pool: SwapPool) {
  const poolConstantK = pool.tokens * pool.sats;
  if (pool.protocol !== 'guanaco') return poolConstantK;
  const { numerator, denominator } = buyFeeFactor(pool);
  return poolConstantK * numerator * 1000n / (denominator * 1003n);
}

function sellRateConstant(pool: SwapPool) {
  const poolConstantK = pool.tokens * pool.sats;
  if (pool.protocol !== 'guanaco') return poolConstantK;
  const { numerator, denominator } = sellFeeFactor(pool);
  return poolConstantK * numerator * 1000n / (denominator * 997n);
}

// Bytes a pool adds to the transaction, which dropping it would save
function poolSizeBytes(pool: SwapPool) {
  return pool.protocol === 'guanaco' ? 271n : 197n;
}

type Allocation<Pool extends SwapPool> = { pool: Pool; demand: bigint };

/**
 * Split a trade so that every used pool ends up at the same marginal rate.
 *
 * A pool's marginal rate is K / tokens^2, so at a shared rate its reserve is proportional to sqrt(K). The
 * reserves of the used pools have to add up to their current total plus the trade, which gives each one
 * directly: totalTokensAfter * sqrt(K) / sum of sqrt(K). K is scaled by the pool's fee here, which makes it
 * the rate after fees that ends up shared.
 */
function solveAllocations<Pool extends SwapPool>(
  pools: Pool[],
  totalTokens: bigint,
  direction: 'buy' | 'sell',
): Allocation<Pool>[] {
  const isBuy = direction === 'buy';
  const tokensDelta = isBuy ? -totalTokens : totalTokens;
  const poolStates = pools.map(pool => {
    const tokens = pool.tokens;
    const rateConstant = isBuy ? buyRateConstant(pool) : sellRateConstant(pool);
    return { pool, tokens, rateConstant, root: isqrt(rateConstant << (2n * ROOT_PRECISION_BITS)), newTokens: tokens };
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
      const rateDifference = bestState ? state.rateConstant * bestDivisor - bestState.rateConstant * divisor : 0n;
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

function solveBuyAllocations<Pool extends SwapPool>(pools: Pool[], totalTokensToBuy: bigint) {
  // At least 1 token has to stay in each pool
  const totalLiquidity = pools.reduce((sum, pool) => sum + pool.tokens - 1n, 0n);
  if (totalLiquidity < totalTokensToBuy) {
    throw new Error('Insufficient liquidity across all pools');
  }
  return solveAllocations(pools, totalTokensToBuy, 'buy');
}

function solveSellAllocations<Pool extends SwapPool>(pools: Pool[], totalTokensToSell: bigint) {
  // A sell can not leave a pool below dust. Dropping one only lowers the rate, and so the BCH left in the
  // others, further: pools that end up below dust never become usable again
  let usablePools = pools;
  while (usablePools.length > 0) {
    const allocations = solveAllocations(usablePools, totalTokensToSell, 'sell');
    const drainedPools = new Set(allocations
      .filter(({ pool, demand }) => quoteSell(pool, demand).newPoolSats < POOL_OUTPUT_DUST)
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
export function bestMarginalBuyRate(pools: SwapPool[]): number | undefined {
  let best = Number.POSITIVE_INFINITY;
  for (const pool of pools) {
    if (pool.tokens <= 0n) continue;
    const rate = Number(pool.sats) / Number(pool.tokens);
    if (rate < best) best = rate;
  }
  return Number.isFinite(best) ? best : undefined;
}

/**
 * Best pool's spot rate (sats per token) — what an infinitesimal sell would
 * receive before fees. Returns `undefined` when no pool has positive token reserves.
 */
export function bestMarginalSellRate(pools: SwapPool[]): number | undefined {
  let best = 0;
  for (const pool of pools) {
    if (pool.tokens <= 0n) continue;
    const rate = Number(pool.sats) / Number(pool.tokens);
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
  pools: SwapPool[],
  allocations: PoolAllocation<SwapPool>[]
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
  pools: SwapPool[],
  allocations: PoolAllocation<SwapPool>[]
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
  pools: SwapPool[],
  allocations: PoolAllocation<SwapPool>[]
): number | undefined {
  const before = bestMarginalBuyRate(pools);
  if (before === undefined) return undefined;
  let after = Number.POSITIVE_INFINITY;
  for (const alloc of allocations) {
    const pool = alloc.pool;
    const newTokens = pool.tokens - alloc.demandAmount;
    if (newTokens <= 0n) continue;
    const { newPoolSats } = quoteBuy(pool, alloc.demandAmount);
    const rate = Number(newPoolSats) / Number(newTokens);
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
  pools: SwapPool[],
  allocations: PoolAllocation<SwapPool>[]
): number | undefined {
  const before = bestMarginalSellRate(pools);
  if (before === undefined) return undefined;
  let after = 0;
  for (const alloc of allocations) {
    const pool = alloc.pool;
    const newTokens = pool.tokens + alloc.demandAmount;
    const { newPoolSats } = quoteSell(pool, alloc.demandAmount);
    if (newPoolSats >= pool.sats) continue;
    const rate = Number(newPoolSats) / Number(newTokens);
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
  pools: SwapPool[],
  maxSatsPerToken: SatsPerTokenRate,
  includeFees: boolean = true
): bigint {
  if (pools.length === 0) throw new Error('No pools provided');
  const { sats, tokens: rateTokens } = normalizeRate(maxSatsPerToken, 'maxSatsPerToken');

  let totalAmount = 0n;
  for (const pool of pools) {
    // Fees make the effective rate higher than the raw AMM rate, so solve at the raw rate that ends up at
    // the limit, without truncating small or sub-sat rates before taking the square root.
    const feeFactor = buyFeeFactor(pool);
    const numEff = includeFees ? sats * feeFactor.denominator : sats;
    const denEff = includeFees ? rateTokens * feeFactor.numerator : rateTokens;
    const poolConstantK = pool.tokens * pool.sats;
    const tokens = pool.tokens;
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
  pools: SwapPool[],
  minSatsPerToken: SatsPerTokenRate,
  includeFees: boolean = true
): bigint {
  if (pools.length === 0) throw new Error('No pools provided');
  const { sats, tokens: rateTokens } = normalizeRate(minSatsPerToken, 'minSatsPerToken');

  let totalAmount = 0n;
  for (const pool of pools) {
    // Fees make the effective rate lower than the raw AMM rate, so solve at the raw rate that ends up at
    // the limit, without truncating small or sub-sat rates before taking the square root.
    const feeFactor = sellFeeFactor(pool);
    const numEff = includeFees ? sats * feeFactor.denominator : sats;
    const denEff = includeFees ? rateTokens * feeFactor.numerator : rateTokens;
    const poolConstantK = pool.tokens * pool.sats;
    const tokens = pool.tokens;
    // Floor so remaining marginal rate K / tokensAtLimit^2 stays at or above the limit
    const tokensAtLimit = isqrt((poolConstantK * denEff) / numEff);
    if (tokensAtLimit > tokens) {
      totalAmount += tokensAtLimit - tokens;
    }
  }
  return totalAmount;
}

/**
 * Drop pools whose contribution does not justify their transaction bytes, re-solving the split each time.
 *
 * @param totalCost Net cost of a split, lower is better (a sell passes its proceeds negated).
 */
function eliminatePools<Pool extends SwapPool>(
  initialAllocations: Allocation<Pool>[],
  txFeePerByte: bigint,
  solve: (pools: Pool[]) => Allocation<Pool>[],
  totalCost: (allocations: Allocation<Pool>[]) => bigint,
) {
  let allocations = initialAllocations;
  let changed = true;
  while (changed && allocations.length > 1) {
    changed = false;
    allocations.sort((a, b) => (a.demand < b.demand ? -1 : a.demand > b.demand ? 1 : 0));
    const currentTotalCost = totalCost(allocations);

    // The smallest allocation is the cheapest to lose, but a Guanaco pool costs more to include than a
    // Cauldron pool, so try the smallest of each
    const candidates = new Set([
      allocations[0],
      allocations.find(allocation => allocation.pool.protocol === 'guanaco') ?? allocations[0],
    ]);
    for (const candidate of candidates) {
      const remainingPools = allocations.filter(allocation => allocation !== candidate).map(allocation => allocation.pool);
      try {
        const newAllocations = solve(remainingPools);
        if (totalCost(newAllocations) - currentTotalCost < poolSizeBytes(candidate.pool) * txFeePerByte) {
          allocations = newAllocations;
          changed = true;
          break;
        }
      } catch {
        // Can't fulfill without this pool, keep it
      }
    }
  }
  return allocations;
}

// Hard cap: limit pools to stay within tx size limits
function capPools<Pool extends SwapPool>(
  allocations: Allocation<Pool>[],
  maxPools: number,
  solve: (pools: Pool[]) => Allocation<Pool>[],
) {
  const hasGuanacoPool = allocations.some(({ pool }) => pool.protocol === 'guanaco');
  const poolLimit = hasGuanacoPool ? Math.min(maxPools, MAX_POOLS_WITH_GUANACO) : maxPools;
  if (allocations.length <= poolLimit) return allocations;
  allocations.sort((a, b) => (b.demand > a.demand ? 1 : b.demand < a.demand ? -1 : 0));
  return solve(allocations.slice(0, poolLimit).map(allocation => allocation.pool));
}

/**
 * A Guanaco pool with the best rate can still be the worse choice for a small trade because of its treasury
 * output, so compare the split with the one that only uses Cauldron pools.
 */
function preferCheapestSplit<Pool extends SwapPool>(
  pools: Pool[],
  txFeePerByte: bigint,
  totalCost: (allocations: Allocation<Pool>[]) => bigint,
  optimize: (pools: Pool[]) => Allocation<Pool>[],
) {
  const allocations = optimize(pools);
  const cauldronPools = pools.filter(pool => pool.protocol !== 'guanaco');
  if (cauldronPools.length === 0 || allocations.every(({ pool }) => pool.protocol !== 'guanaco')) return allocations;
  const costWithBytes = (candidate: Allocation<Pool>[]) =>
    candidate.reduce((sum, { pool }) => sum + poolSizeBytes(pool) * txFeePerByte, totalCost(candidate));
  try {
    const cauldronAllocations = optimize(cauldronPools);
    return costWithBytes(cauldronAllocations) < costWithBytes(allocations) ? cauldronAllocations : allocations;
  } catch {
    // Can't fulfill with the Cauldron pools alone
    return allocations;
  }
}

/**
 * Split a buy of `totalTokensToBuy` optimally across pools, eliminating pools whose savings don't justify their tx byte cost.
 */
export function computeOptimalBuy<Pool extends SwapPool = CauldronActivePool>(
  pools: Pool[],
  totalTokensToBuy: bigint,
  txFeePerByte: bigint = 1n,
  maxPools: number = MAX_POOLS_PER_TRANSACTION
): PoolAllocation<Pool>[] {
  if (pools.length === 0) throw new Error('No pools provided');

  const solve = (candidatePools: Pool[]) => solveBuyAllocations(candidatePools, totalTokensToBuy);
  const totalCost = (candidateAllocations: Allocation<Pool>[]) => candidateAllocations.reduce(
    (sum, allocation) => sum + calcBuyFromPool(allocation.pool, allocation.demand).supplyAmount, 0n
  );
  const allocations = preferCheapestSplit(pools, txFeePerByte, totalCost, candidatePools =>
    capPools(eliminatePools(solve(candidatePools), txFeePerByte, solve, totalCost), maxPools, solve)
  );

  return allocations.map(allocation => {
    const { supplyAmount, feeAmount } = calcBuyFromPool(allocation.pool, allocation.demand);
    return { pool: allocation.pool, demandAmount: allocation.demand, supplyAmount, feeAmount };
  });
}

/**
 * Split a sell of `totalTokensToSell` optimally across pools, eliminating pools whose savings don't justify their tx byte cost.
 */
export function computeOptimalSell<Pool extends SwapPool = CauldronActivePool>(
  pools: Pool[],
  totalTokensToSell: bigint,
  txFeePerByte: bigint = 1n,
  maxPools: number = MAX_POOLS_PER_TRANSACTION
): PoolAllocation<Pool>[] {
  if (pools.length === 0) throw new Error('No pools provided');

  const solve = (candidatePools: Pool[]) => solveSellAllocations(candidatePools, totalTokensToSell);
  const totalCost = (candidateAllocations: Allocation<Pool>[]) => candidateAllocations.reduce(
    (sum, allocation) => sum - calcSellToPool(allocation.pool, allocation.demand).supplyAmount, 0n
  );
  const allocations = preferCheapestSplit(pools, txFeePerByte, totalCost, candidatePools =>
    capPools(eliminatePools(solve(candidatePools), txFeePerByte, solve, totalCost), maxPools, solve)
  );
  if (totalCost(allocations) > 0n) throw new Error('Sale is too small to pay for the Guanaco treasury output');

  return allocations.map(allocation => {
    const { supplyAmount, feeAmount } = calcSellToPool(allocation.pool, allocation.demand);
    return { pool: allocation.pool, demandAmount: allocation.demand, supplyAmount, feeAmount };
  });
}
