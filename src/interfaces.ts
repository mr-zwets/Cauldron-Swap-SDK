import type { TransactionCommon } from '@bitauth/libauth';
import type { SpendableUtxo, TransactionBuilder, WcSourceOutput } from 'cashscript';

/** The networks Cauldron runs an indexer for. */
export type CauldronNetwork = 'mainnet' | 'chipnet';

export interface CauldronActivePool {
  /** Absent on indexer responses: a pool without a protocol is a Cauldron pool. */
  protocol?: 'cauldron';
  owner_p2pkh_addr: string;
  owner_pkh: string;
  sats: bigint;
  token_id: string;
  /** Token amount in base units, up to the 64-bit maximum of 2^63 - 1. */
  tokens: bigint;
  tx_pos: number;
  txid: string;
}

/** Guanaco V1 fee tiers in basis points: 0.01%, 0.05%, 0.1%, 0.2%, 0.3%, 0.5% and 1%. */
export type GuanacoFeeBps = 1 | 5 | 10 | 20 | 30 | 50 | 100;

/** The owner and fee tier, which together determine a Guanaco pool's contract address. */
export interface GuanacoContract {
  owner_pkh: string;
  fee_bps: GuanacoFeeBps;
}

export interface GuanacoActivePool extends GuanacoContract {
  protocol: 'guanaco';
  sats: bigint;
  token_id: string;
  tokens: bigint;
  tx_pos: number;
  txid: string;
}

/** Any pool the trading functions accept; pools of both protocols can be mixed in one array. */
export type SwapPool = CauldronActivePool | GuanacoActivePool;

export interface PoolAllocation<Pool extends SwapPool = CauldronActivePool> {
  pool: Pool;
  demandAmount: bigint;
  supplyAmount: bigint;
  feeAmount: bigint;
}

/**
 * Describes where the user's funds come from and where outputs go for WalletConnect /
 * WizardConnect transaction builders.
 *
 * `fundingAddresses` lists the addresses to draw UTXOs from (e.g. all scanned receive and
 * change paths of an HD wallet), `changeAddress` receives BCH change and sell proceeds, and
 * `receiveAddress` receives bought tokens and token change.
 *
 * Single-address callers can use {@link toUserAddressConfig} to build this from one address.
 */
export interface UserAddressConfig {
  fundingAddresses: string[];
  changeAddress: string;
  receiveAddress: string;
}

/**
 * Identifies a placeholder-unlocked input that the user's wallet must sign, paired with
 * the funding address that owns it. HD wallets map `address` to a BIP32 derivation path.
 */
export interface UserInputRef {
  inputIndex: number;
  address: string;
}

/**
 * A pre-fetched user UTXO paired with the address that holds it. `sourceAddress` is
 * authoritative for HD placeholder unlocker wiring and `userInputs` attribution.
 */
export interface TaggedUtxo {
  utxo: SpendableUtxo;
  sourceAddress: string;
}

/**
 * WalletConnect / WizardConnect transaction payload returned by `prepare*Transaction`
 * functions. User inputs use placeholder P2PKH unlockers so private keys stay in the wallet.
 */
export interface PrepareTransactionResult {
  decodedTransaction: TransactionCommon;
  wcSourceOutputs: WcSourceOutput[];
  transactionBuilder: TransactionBuilder;
  userInputs: UserInputRef[];
  /** All input UTXOs (pool + user), in transaction order. */
  inputUtxos: SpendableUtxo[];
}

export interface PrepareBuyTransactionResult<Pool extends SwapPool = CauldronActivePool> extends PrepareTransactionResult {
  allocations: PoolAllocation<Pool>[];
  totalSatsCost: bigint;
  totalFees: bigint;
  effectiveRate: number;
}

export interface PrepareSellTransactionResult<Pool extends SwapPool = CauldronActivePool> extends PrepareTransactionResult {
  allocations: PoolAllocation<Pool>[];
  totalSatsReceived: bigint;
  totalFees: bigint;
  effectiveRate: number;
}
