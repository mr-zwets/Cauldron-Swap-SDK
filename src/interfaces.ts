import type { TransactionCommon } from '@bitauth/libauth';
import type { SpendableUtxo, TransactionBuilder, WcSourceOutput } from 'cashscript';

/** The networks Cauldron runs an indexer for. */
export type CauldronNetwork = 'mainnet' | 'chipnet';

export interface CauldronGetActivePools {
  active: CauldronActivePool[]
}

export interface CauldronActivePool {
  owner_p2pkh_addr: string;
  owner_pkh: string;
  sats: number;
  token_id: string;
  tokens: number;
  tx_pos: number;
  txid: string;
}

export interface PoolAllocation {
  pool: CauldronActivePool;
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

export interface PrepareBuyTransactionResult extends PrepareTransactionResult {
  allocations: PoolAllocation[];
  totalSatsCost: bigint;
  totalFees: bigint;
  effectiveRate: number;
}

export interface PrepareSellTransactionResult extends PrepareTransactionResult {
  allocations: PoolAllocation[];
  totalSatsReceived: bigint;
  totalFees: bigint;
  effectiveRate: number;
}
