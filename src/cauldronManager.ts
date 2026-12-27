import type { Network, NetworkProvider, SpendableUtxo } from 'cashscript';
import type { CauldronActivePool, CauldronNetwork, GuanacoContract, SwapPool, TaggedUtxo, UserAddressConfig } from './interfaces.js';
import { assertValidFeeRate, DEFAULT_FEE_RATE_SATS_PER_BYTE } from './fees.js';
import { getGuanacoPools } from './guanacoDiscovery.js';
import { getCauldronPools } from './indexer.js';
import {
  prepareBuyTokens,
  prepareBuyTransaction,
  prepareCreatePool,
  prepareSellTokens,
  prepareSellTransaction,
  prepareWithdrawAll,
} from './transactions.js';

/** Narrows a provider's network to the two Cauldron runs an indexer for. */
function toCauldronNetwork(network:Network):CauldronNetwork {
  if(network !== 'mainnet' && network !== 'chipnet'){
    throw new Error(`Unsupported network '${network}': Cauldron only has indexers for mainnet and chipnet`)
  }
  return network
}

export interface CauldronManagerConfig {
  /** Provider used for every call. Its network also decides which indexer pools are fetched from. */
  provider: NetworkProvider;
  /** Miner fee rate every prepared transaction targets. Defaults to 1.2 sats/byte. */
  feeRateSatsPerByte?: number;
  /** Optional base URL overriding the default Cauldron indexer for the provider's network. */
  indexerUrl?: string;
}

/**
 * Binds a provider and a fee rate so they do not have to be repeated on every call, and keeps the
 * indexer and the transactions on the same network. The standalone functions stay exported for
 * one-off use; every method here just forwards to one of them.
 */
export class CauldronManager {
  provider: NetworkProvider;
  feeRateSatsPerByte: number;
  network: CauldronNetwork;
  indexerUrl?: string;

  constructor(config:CauldronManagerConfig){
    this.provider = config.provider
    this.network = toCauldronNetwork(config.provider.network)
    this.feeRateSatsPerByte = config.feeRateSatsPerByte ?? DEFAULT_FEE_RATE_SATS_PER_BYTE
    this.indexerUrl = config.indexerUrl?.replace(/\/+$/, '')
    assertValidFeeRate(this.feeRateSatsPerByte)
  }

  getCauldronPools(tokenId:string){
    return getCauldronPools(tokenId, this.network, this.indexerUrl)
  }

  /** Guanaco pools can be passed to the buy and sell methods, on their own or mixed with Cauldron pools. */
  getGuanacoPools(tokenId:string, contracts?:GuanacoContract[]){
    return getGuanacoPools(tokenId, this.provider, contracts)
  }

  prepareBuyTokens(
    pools:SwapPool[],
    amountToBuy:bigint,
    userTokenAddress:string,
    signer:string | Uint8Array,
    userUtxos?:SpendableUtxo[]
  ){
    return prepareBuyTokens(
      pools, amountToBuy, userTokenAddress, signer, this.provider, userUtxos, this.feeRateSatsPerByte
    )
  }

  prepareBuyTransaction<Pool extends SwapPool>(
    pools: Pool[],
    amountToBuy: bigint,
    userAddressConfig: UserAddressConfig,
    userUtxos?: TaggedUtxo[],
  ){
    return prepareBuyTransaction(
      pools, amountToBuy, userAddressConfig, this.provider, userUtxos, this.feeRateSatsPerByte
    )
  }

  prepareSellTokens(
    pools:SwapPool[],
    amountToSell:bigint,
    userTokenAddress:string,
    signer:string | Uint8Array,
    userUtxos?:SpendableUtxo[]
  ){
    return prepareSellTokens(
      pools, amountToSell, userTokenAddress, signer, this.provider, userUtxos, this.feeRateSatsPerByte
    )
  }

  prepareSellTransaction<Pool extends SwapPool>(
    pools: Pool[],
    amountToSell: bigint,
    userAddressConfig: UserAddressConfig,
    userUtxos?: TaggedUtxo[],
  ){
    return prepareSellTransaction(
      pools, amountToSell, userAddressConfig, this.provider, userUtxos, this.feeRateSatsPerByte
    )
  }

  prepareWithdrawAll(
    pool:CauldronActivePool,
    userTokenAddress:string,
    signer:string | Uint8Array
  ){
    return prepareWithdrawAll(pool, userTokenAddress, signer, this.provider, this.feeRateSatsPerByte)
  }

  prepareCreatePool(
    tokenId:string,
    satsAmount:bigint,
    tokenAmount:bigint,
    signer:string | Uint8Array,
    userUtxos?:SpendableUtxo[]
  ){
    return prepareCreatePool(
      tokenId, satsAmount, tokenAmount, signer, this.network, this.provider, userUtxos, this.feeRateSatsPerByte
    )
  }
}
