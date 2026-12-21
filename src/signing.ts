import {
  addressContentsToLockingBytecode,
  binToHex,
  CashAddressNetworkPrefix,
  decodeCashAddress,
  hash160,
  LockingBytecodeType,
} from '@bitauth/libauth';
import {
  isPlaceholderUnlocker,
  placeholderP2PKHUnlocker,
  type Network,
  type NetworkProvider,
  type SignatureTemplate,
  type SpendableUtxo,
  type TransactionBuilder,
  type UnlockableUtxo,
} from 'cashscript';
import type { TaggedUtxo, UserAddressConfig, UserInputRef } from './interfaces.js';

const P2PKH_ADDRESS_TYPES = ['p2pkh', 'p2pkhWithTokens'];
const TOKEN_ADDRESS_TYPES = ['p2pkhWithTokens', 'p2shWithTokens'];

function expectedPrefixForNetwork(network: Network): CashAddressNetworkPrefix {
  switch (network) {
    case 'mainnet':
      return CashAddressNetworkPrefix.mainnet;
    case 'regtest':
      return CashAddressNetworkPrefix.regtest;
    default:
      return CashAddressNetworkPrefix.testnet;
  }
}

/**
 * Build a {@link UserAddressConfig} for single-address wallets (such as WalletConnect)
 * where funding, change, and receive all resolve to the same token-aware CashAddress.
 */
export function toUserAddressConfig(address: string): UserAddressConfig {
  return { fundingAddresses: [address], changeAddress: address, receiveAddress: address };
}

/**
 * Sign a prepared WalletConnect transaction locally by replacing every placeholder P2PKH
 * unlocker with `userSignatureTemplate.unlockP2PKH()`. Useful for single-key local signers
 * and tests.
 *
 * Throws if any placeholder input's locking bytecode does not match `userSignatureTemplate`
 * (e.g. wrong private key or a multi-address HD transaction).
 */
export function signPreparedTransaction(
  transactionBuilder: TransactionBuilder,
  userSignatureTemplate: SignatureTemplate,
): TransactionBuilder {
  const signerLockingBytecode = binToHex(
    addressContentsToLockingBytecode({
      payload: hash160(userSignatureTemplate.publicKey),
      type: LockingBytecodeType.p2pkh,
    }),
  );

  // Validate all placeholder inputs before mutating so a mismatch never leaves a half-signed builder
  for (let i = 0; i < transactionBuilder.inputs.length; i++) {
    const input = transactionBuilder.inputs[i];
    if (!isPlaceholderUnlocker(input.unlocker)) continue;
    if (input.unlocker.lockingBytecode.toLowerCase() !== signerLockingBytecode) {
      throw new Error(
        `Signer public key does not match placeholder input #${i} ` +
        `(expected locking bytecode ${input.unlocker.lockingBytecode}, got ${signerLockingBytecode})`,
      );
    }
  }

  const userUnlocker = userSignatureTemplate.unlockP2PKH();
  for (const input of transactionBuilder.inputs) {
    if (isPlaceholderUnlocker(input.unlocker)) {
      input.unlocker = userUnlocker;
    }
  }
  return transactionBuilder;
}

/* Internal HD-wallet & address-validation helpers */

function utxoOutpointKey(utxo: { txid: string; vout: number }): string {
  return `${utxo.txid.toLowerCase()}:${utxo.vout}`;
}

function validateCashAddress(
  address: string,
  label: string,
  network: Network,
  opts: { requireTokenSupport?: boolean; requireP2pkh?: boolean } = {},
) {
  const decoded = decodeCashAddress(address);
  if (typeof decoded === 'string') {
    throw new Error(`Invalid ${label}: ${decoded}`);
  }
  const expectedPrefix = expectedPrefixForNetwork(network);
  if (decoded.prefix !== expectedPrefix) {
    throw new Error(
      `${label} has network prefix '${decoded.prefix}', expected '${expectedPrefix}' for network '${network}'`,
    );
  }
  if (opts.requireTokenSupport && !TOKEN_ADDRESS_TYPES.includes(decoded.type)) {
    throw new Error(`${label} is not a token-aware address`);
  }
  if (opts.requireP2pkh && !P2PKH_ADDRESS_TYPES.includes(decoded.type)) {
    throw new Error(`${label} must be a P2PKH address`);
  }
  return decoded;
}

/**
 * Validates `userAddressConfig` against `network` and returns funding addresses deduplicated
 * by public-key hash (so passing both `q...` and `z...` or mixed case for the same key only
 * fetches UTXOs once).
 * - `fundingAddresses`: non-empty, P2PKH addresses (since placeholder unlockers are P2PKH).
 * - `receiveAddress`: token-aware CashAddress (receives bought tokens and token change).
 * - `changeAddress`: any valid CashAddress on `network` (receives BCH change / sell proceeds).
 */
export function validateUserAddressConfig(config: UserAddressConfig, network: Network): string[] {
  if (config.fundingAddresses.length === 0) {
    throw new Error('userAddressConfig.fundingAddresses must not be empty');
  }
  const uniqueFundingAddresses: string[] = [];
  const seenPkh = new Set<string>();
  for (const address of config.fundingAddresses) {
    const decoded = validateCashAddress(address, 'fundingAddress', network, { requireP2pkh: true });
    const pkhHex = binToHex(decoded.payload);
    if (!seenPkh.has(pkhHex)) {
      seenPkh.add(pkhHex);
      uniqueFundingAddresses.push(address);
    }
  }
  validateCashAddress(config.receiveAddress, 'receiveAddress', network, { requireTokenSupport: true });
  validateCashAddress(config.changeAddress, 'changeAddress', network);
  return uniqueFundingAddresses;
}

function indexUtxosBySourceAddress(
  utxosPerAddress: SpendableUtxo[][],
  fundingAddresses: string[],
): { userUtxos: SpendableUtxo[]; utxoSourceAddress: Map<string, string> } {
  const utxoSourceAddress = new Map<string, string>();
  const userUtxos: SpendableUtxo[] = [];
  utxosPerAddress.forEach((utxos, i) => {
    const addr = fundingAddresses[i];
    for (const utxo of utxos) {
      const key = utxoOutpointKey(utxo);
      if (utxoSourceAddress.has(key)) continue;
      utxoSourceAddress.set(key, addr);
      userUtxos.push(utxo);
    }
  });
  return { userUtxos, utxoSourceAddress };
}

function indexTaggedUtxos(
  taggedUtxos: TaggedUtxo[],
  network?: Network,
): { userUtxos: SpendableUtxo[]; utxoSourceAddress: Map<string, string> } {
  const utxoSourceAddress = new Map<string, string>();
  const userUtxos: SpendableUtxo[] = [];
  for (const { utxo, sourceAddress } of taggedUtxos) {
    if (network !== undefined) {
      validateCashAddress(sourceAddress, 'sourceAddress', network, { requireP2pkh: true });
    }
    const key = utxoOutpointKey(utxo);
    if (utxoSourceAddress.has(key)) continue;
    utxoSourceAddress.set(key, sourceAddress);
    userUtxos.push(utxo);
  }
  return { userUtxos, utxoSourceAddress };
}

/**
 * Resolve user UTXOs either from caller-supplied `taggedUserUtxos` or by fetching all
 * deduplicated `fundingAddresses` from `provider` in parallel.
 */
export async function resolveUserUtxos(
  fundingAddresses: string[],
  provider: NetworkProvider,
  taggedUserUtxos?: TaggedUtxo[],
  validateTaggedSources = true,
): Promise<{ userUtxos: SpendableUtxo[]; utxoSourceAddress: Map<string, string> }> {
  if (taggedUserUtxos !== undefined) {
    return indexTaggedUtxos(taggedUserUtxos, validateTaggedSources ? provider.network : undefined);
  }
  const utxosPerAddress = await Promise.all(
    fundingAddresses.map(addr => provider.getUtxos(addr)),
  );
  return indexUtxosBySourceAddress(utxosPerAddress, fundingAddresses);
}

/**
 * Add selected funding UTXOs to `transactionBuilder` with placeholder P2PKH unlockers
 * bound to their owning addresses and return the `UserInputRef[]` mapping for each
 * placeholder input.
 */
export function addHdUserInputs(
  transactionBuilder: TransactionBuilder,
  utxos: SpendableUtxo[],
  utxoSourceAddress: Map<string, string>,
): UserInputRef[] {
  const userUnlockableUtxos: UnlockableUtxo[] = utxos.map(utxo => {
    const key = utxoOutpointKey(utxo);
    const sourceAddress = utxoSourceAddress.get(key);
    if (!sourceAddress) {
      throw new Error(`internal: selected UTXO ${key} missing source address mapping`);
    }
    return { ...utxo, unlocker: placeholderP2PKHUnlocker(sourceAddress) };
  });

  transactionBuilder.addInputs(userUnlockableUtxos);

  return transactionBuilder.inputs.flatMap((input, inputIndex) => {
    if (!isPlaceholderUnlocker(input.unlocker)) return [];
    const key = utxoOutpointKey(input);
    const address = utxoSourceAddress.get(key);
    if (!address) {
      throw new Error(`internal: placeholder input ${key} missing source address mapping`);
    }
    return [{ inputIndex, address }];
  });
}
