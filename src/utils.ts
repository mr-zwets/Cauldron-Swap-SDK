import type { SpendableUtxo, Utxo } from 'cashscript';
import { decodeCashAddress } from '@bitauth/libauth';
import { cauldronLockingBytecodeHex } from './contract.js';
import { guanacoLockingBytecodeHex } from './guanacoContract.js';
import type { SwapPool } from './interfaces.js';
import { calculateFeePerUserInput } from './fees.js';
import { InsufficientFundsError, InsufficientTokensError } from './errors.js';

export function validateTokenAddress(address:string):void {
  const decoded = decodeCashAddress(address)
  if(typeof decoded === 'string') throw new Error(`Invalid CashAddress: ${decoded}`)
  const tokenTypes = ['p2pkhWithTokens', 'p2shWithTokens']
  if(!tokenTypes.includes(decoded.type)){
    throw new Error('Address is not a token-aware address')
  }
}

/* UTXO Selection */

/**
 * Picks user BCH UTXOs (largest first) covering `requiredAmountSats` plus `feePerUserInput` per selected input.
 *
 * @param minimumAmountSats The amount that has to be covered for the transaction to be possible at all.
 *   Defaults to the full required amount. Pass a lower value when part of `requiredAmountSats` is the
 *   deliberately over-estimated fee reserve: coming up short of the reserve alone is not fatal, since the
 *   exact fee is settled afterwards from the serialized transaction size.
 */
export function gatherBchUtxos<T extends Utxo>(
  userBchUtxos: T[],
  requiredAmountSats: bigint,
  feePerUserInput: bigint = calculateFeePerUserInput(),
  minimumAmountSats: bigint = requiredAmountSats,
){
  // Sort in descending order (highest to lowest)
  userBchUtxos.sort((utxo1, utxo2) => (utxo2.satoshis > utxo1.satoshis ? 1 : utxo2.satoshis < utxo1.satoshis ? -1 : 0))

  const bchInputUtxos:T[] = []
  let targetAmountSats = requiredAmountSats
  let userBchInputTotal = 0n
  for(const userBchUtxo of userBchUtxos){
    if(userBchInputTotal >= targetAmountSats) break
    bchInputUtxos.push(userBchUtxo)
    userBchInputTotal += userBchUtxo.satoshis
    targetAmountSats += feePerUserInput
  }
  if(userBchInputTotal < minimumAmountSats){
    // report the shortfall against the full target rather than the bare minimum, so that topping the
    // wallet up by `shortfallSats` is enough to also cover the miner fee
    throw new InsufficientFundsError(
      `Insufficient BCH to cover the required amount: needs ${targetAmountSats} sats, ` +
      `only ${userBchInputTotal} sats available`,
      targetAmountSats - userBchInputTotal,
    )
  }
  return { userBchInputTotal, bchInputUtxos }
}

export function gatherTokenUtxos<T extends Utxo>(userTokenUtxos: T[], requiredAmountTokens: bigint){
  // Sort in descending order (highest to lowest)
  userTokenUtxos.sort((utxo1, utxo2) => {
    const a = utxo1!.token!.amount
    const b = utxo2!.token!.amount
    return b > a ? 1 : b < a ? -1 : 0
  })

  const userTokenInputs:T[] = []
  let userTokenInputTotal = 0n
  for(const utxo of userTokenUtxos){
    if(userTokenInputTotal >= requiredAmountTokens) break
    userTokenInputTotal += utxo!.token!.amount
    userTokenInputs.push(utxo)
  }
  if(userTokenInputTotal < requiredAmountTokens){
    throw new InsufficientTokensError(
      `Insufficient tokens to cover the required amount: needs ${requiredAmountTokens}, ` +
      `only ${userTokenInputTotal} available`,
      requiredAmountTokens - userTokenInputTotal,
    )
  }
  return { userTokenInputTotal, userTokenInputs }
}

export function convertPoolToUtxo(pool: SwapPool): SpendableUtxo {
  return {
    txid: pool.txid,
    vout: pool.tx_pos,
    satoshis: pool.sats,
    lockingBytecode: pool.protocol === 'guanaco'
      ? guanacoLockingBytecodeHex(pool.owner_pkh, pool.fee_bps)
      : cauldronLockingBytecodeHex(pool.owner_pkh),
    token: {
      category: pool.token_id,
      amount: pool.tokens
    }
  }
}