# Multi-Pool Optimal Trading

## Why split across pools?

Cauldron pools use a **constant product** formula (`K = tokens * sats`). Buying or selling a large amount from a single pool causes significant price impact. By splitting across multiple pools, each pool absorbs less impact and the overall rate improves.

## Algorithm

At the optimal allocation, all used pools end up with the same marginal rate — this is the mathematically optimal solution for constant product AMMs, and it can be computed directly.

### Steps

1. **Split**: A pool's marginal rate is `K / tokens²`, so pools at the same rate hold tokens in proportion to `sqrt(K)`. Pools are taken from best to worst rate for as long as the trade reaches the next pool's rate, and the used pools' combined tokens after the trade are divided in that proportion.
2. **Rounding**: The result is off by less than one token per pool. The difference is settled one token at a time in the pool where that token is worth the most, until the total exactly matches the requested amount.
3. **Pool elimination**: Each additional pool adds ~197 bytes to the transaction. If a pool's cost savings don't exceed its byte overhead, it gets dropped and the trade is re-solved with the remaining pools.
4. **Pool cap**: A hard cap (`MAX_POOLS_PER_TRANSACTION = 350`) ensures the transaction stays within BCH's 100KB consensus size limit. If the allocation still exceeds the cap after elimination, the largest allocations are kept and the trade is re-solved with just those pools.

A sell never uses a pool it would leave below the dust limit, since such a pool output cannot be created.

The algorithm uses bigint arithmetic throughout to avoid floating-point rounding issues.

## Guanaco pools

Guanaco pools use the same formula with fees from 0.01% to 1%. To compare pools with different fees, each
pool's `K` is scaled by its fee relative to Cauldron's, so the split equalizes the marginal rate after fees.
Pool elimination also weighs the treasury output of at least 546 sats that every Guanaco pool requires, and
the result is compared with a split over only the Cauldron pools. Trades with Guanaco pools use at most 250 pools.

Guanaco pools are placed before Cauldron pools, and their treasury outputs come last in reverse order:

```
Inputs:  guanaco A | guanaco B | cauldron | user
Outputs: guanaco A | guanaco B | cauldron | user tokens | BCH change | treasury B | treasury A
```

## Key functions

- `computeOptimalBuy(pools, totalTokensToBuy, txFeePerByte, maxPools?)` — Returns a `PoolAllocation[]` with the optimal split for buying tokens.
- `computeOptimalSell(pools, totalTokensToSell, txFeePerByte, maxPools?)` — Returns a `PoolAllocation[]` with the optimal split for selling tokens.

Each `PoolAllocation` contains `{ pool, demandAmount, supplyAmount, feeAmount }`.

## Rate-targeted helpers

Two helpers let consumers query how much liquidity is available at a given price, without committing to a trade:

- `computeBuyAmountBelowRate(pools, maxSatsPerToken, includeFees?)` — How many tokens can be bought before the effective rate exceeds `maxSatsPerToken`.
- `computeSellAmountAboveRate(pools, minSatsPerToken, includeFees?)` — How many tokens can be sold before the effective rate drops below `minSatsPerToken`.

Both accept a `SatsPerTokenRate`: an integer `bigint`, a finite positive `number` (composing directly with `bestMarginalBuyRate` / `bestMarginalSellRate`), or an exact rational `{ sats: bigint; tokens: bigint }` for sub-satoshi high-decimal tokens. Both return a `bigint` amount that can be fed directly into `computeOptimalBuy` / `computeOptimalSell`. This enables limit-order-style workflows: query the available amount, let the user decide, then execute via the existing path.

By default (`includeFees = true`), the 0.3% swap fee is factored into the rate calculation so the returned amount reflects what the user would actually pay or receive. Pass `includeFees = false` to get the raw AMM amount without fee adjustment.

## Transaction layout

The Cauldron contract uses `OP_INPUTINDEX` to validate that its output matches its input position. So multi-pool transactions must place cauldron inputs/outputs first in 1:1 order:

```
Input 0:  cauldron pool A  →  Output 0: cauldron pool A (new state)
Input 1:  cauldron pool B  →  Output 1: cauldron pool B (new state)
Input 2+: user BCH/tokens  →  Output 2: user token output
                               Output 3: user BCH change
```
