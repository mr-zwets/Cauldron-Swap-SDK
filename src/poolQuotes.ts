import type { SwapPool } from './interfaces.js';

// The treasury output has to be relayable, so it holds at least the P2PKH dust limit
const GUANACO_MIN_TREASURY_SATS = 546n;

export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

export interface PoolQuote {
  /** Sats the user pays (buy) or receives (sell), all pool fees included. */
  supplyAmount: bigint;
  /** What the user loses to fees compared to a fee-less trade, including any treasury payment. */
  feeAmount: bigint;
  /** BCH reserve of the pool after the trade. */
  newPoolSats: bigint;
  /** Value of the treasury output this pool requires, `0n` for Cauldron. */
  treasurySats: bigint;
}

// Mirrors the covenant: the fee is taken from the pool's BCH delta, 10% of it is allocated to the
// treasury and the rest has to stay in the pool
function guanacoFeeSplit(satsDelta: bigint, feeBps: bigint) {
  const totalFee = satsDelta * feeBps / 10_000n;
  const allocation = totalFee / 10n;
  return {
    liquidityProviderFee: totalFee - allocation,
    treasurySats: allocation > GUANACO_MIN_TREASURY_SATS ? allocation : GUANACO_MIN_TREASURY_SATS,
  };
}

export function quoteBuy(pool: SwapPool, demandTokens: bigint): PoolQuote {
  const poolSats = pool.sats;
  const newTokens = pool.tokens - demandTokens;
  if (newTokens <= 0n) throw new Error('Cannot buy more tokens than pool has');
  const tradeValue = ceilDiv(poolSats * pool.tokens, newTokens) - poolSats;

  if (pool.protocol !== 'guanaco') {
    // The contract computes fee on the total sats delta (which includes the fee),
    // so we solve: fee = ceil(3 * tradeValue / 997)
    const feeAmount = ceilDiv(tradeValue * 3n, 997n);
    const supplyAmount = tradeValue + feeAmount;
    return { supplyAmount, feeAmount, newPoolSats: poolSats + supplyAmount, treasurySats: 0n };
  }

  // The smallest delta that still leaves `tradeValue` after the fee. The division is within a few sats
  // of it, the loops settle the contract's own rounding
  const feeBps = BigInt(pool.fee_bps);
  const isEnough = (satsDelta: bigint) =>
    satsDelta - guanacoFeeSplit(satsDelta, feeBps).liquidityProviderFee >= tradeValue;
  let satsDelta = ceilDiv(tradeValue * 100_000n, 100_000n - 9n * feeBps);
  while (!isEnough(satsDelta)) satsDelta += 1n;
  while (satsDelta > 0n && isEnough(satsDelta - 1n)) satsDelta -= 1n;

  const { treasurySats } = guanacoFeeSplit(satsDelta, feeBps);
  const supplyAmount = satsDelta + treasurySats;
  return { supplyAmount, feeAmount: supplyAmount - tradeValue, newPoolSats: poolSats + satsDelta, treasurySats };
}

/** `supplyAmount` is negative when a Guanaco sale is too small to pay for its own treasury output. */
export function quoteSell(pool: SwapPool, demandTokens: bigint): PoolQuote {
  const poolSats = pool.sats;
  const newTokens = pool.tokens + demandTokens;
  const tradeValue = poolSats - ceilDiv(poolSats * pool.tokens, newTokens);

  if (pool.protocol !== 'guanaco') {
    const feeAmount = tradeValue * 3n / 1000n;
    const supplyAmount = tradeValue - feeAmount;
    return { supplyAmount, feeAmount, newPoolSats: poolSats - supplyAmount, treasurySats: 0n };
  }

  // The largest delta that leaves room for the fee, settled the same way as in `quoteBuy`
  const feeBps = BigInt(pool.fee_bps);
  const isAllowed = (satsDelta: bigint) =>
    satsDelta + guanacoFeeSplit(satsDelta, feeBps).liquidityProviderFee <= tradeValue;
  let satsDelta = tradeValue * 100_000n / (100_000n + 9n * feeBps);
  while (!isAllowed(satsDelta)) satsDelta -= 1n;
  while (isAllowed(satsDelta + 1n)) satsDelta += 1n;

  const { treasurySats } = guanacoFeeSplit(satsDelta, feeBps);
  const supplyAmount = satsDelta - treasurySats;
  return { supplyAmount, feeAmount: tradeValue - supplyAmount, newPoolSats: poolSats - satsDelta, treasurySats };
}

/** What a marginal buy costs relative to the fee-less rate, as a fraction. */
export function buyFeeFactor(pool: SwapPool) {
  if (pool.protocol !== 'guanaco') return { numerator: 1003n, denominator: 1000n };
  const feeBps = BigInt(pool.fee_bps);
  return { numerator: 100_000n + feeBps, denominator: 100_000n - 9n * feeBps };
}

/** What a marginal sell yields relative to the fee-less rate, as a fraction. */
export function sellFeeFactor(pool: SwapPool) {
  if (pool.protocol !== 'guanaco') return { numerator: 997n, denominator: 1000n };
  const feeBps = BigInt(pool.fee_bps);
  return { numerator: 100_000n - feeBps, denominator: 100_000n + 9n * feeBps };
}
