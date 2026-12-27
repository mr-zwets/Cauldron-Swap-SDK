import {
  addressContentsToLockingBytecode,
  binToHex,
  encodeDataPush,
  flattenBinArray,
  hash256,
  hexToBin,
  LockingBytecodeType,
} from '@bitauth/libauth';
import type { Network, Unlocker } from 'cashscript';
import { tokenAddressFromLockingBytecode } from './contract.js';
import type { GuanacoFeeBps } from './interfaces.js';

// Production V1 redeem script around the creator PKH and the fee calculation, see
// https://github.com/guanaco-fi/docs/blob/main/contract/GuanacoV1-CashAssembly.md
const GUANACO_SCRIPT_PREFIX = hexToBin('746376a9');
const GUANACO_SCRIPT_BEFORE_FEE = hexToBin('88ac67c0d1c0ce88c25288c0cdc0c788c0c6c0cc9490');
const GUANACO_SCRIPT_SUFFIX = hexToBin(
  '765a96c48cc09476cc5279a269cd1976a914748e3dffdc1ab726e8d7d8d381e56034871fe62388ac8894c0c6c0d095c0cc527994c0d395a17768'
);

const GUANACO_FEE_SCRIPTS: Record<GuanacoFeeBps, string> = {
  1: '02102796',         // <10000> OP_DIV
  5: '559502102796',     // OP_5 OP_MUL <10000> OP_DIV
  10: '02e80396',        // <1000> OP_DIV
  20: '529502e80396',    // OP_2 OP_MUL <1000> OP_DIV
  30: '539502e80396',    // OP_3 OP_MUL <1000> OP_DIV
  50: '559502e80396',    // OP_5 OP_MUL <1000> OP_DIV
  100: '016496',         // <100> OP_DIV
};

export const GUANACO_FEE_TIERS = Object.keys(GUANACO_FEE_SCRIPTS).map(Number) as GuanacoFeeBps[];

/** Fixed P2PKH locking bytecode every Guanaco V1 swap pays 10% of the pool fee to. */
export const GUANACO_TREASURY_LOCKING_BYTECODE = hexToBin('76a914748e3dffdc1ab726e8d7d8d381e56034871fe62388ac');

/** Build the raw redeemScript of the Guanaco V1 pool owned by `ownerPkh` with a fee of `feeBps` basis points. */
export function buildGuanacoRedeemScript(ownerPkh: string, feeBps: GuanacoFeeBps) {
  if (!/^[0-9a-fA-F]{40}$/.test(ownerPkh)) {
    throw new Error(`Invalid owner_pkh '${ownerPkh}': expected 20-byte hex string`);
  }
  const feeScript = GUANACO_FEE_SCRIPTS[feeBps];
  if (feeScript === undefined) throw new Error(`Unsupported Guanaco fee of ${feeBps} basis points`);
  return flattenBinArray([
    GUANACO_SCRIPT_PREFIX,
    encodeDataPush(hexToBin(ownerPkh)),
    GUANACO_SCRIPT_BEFORE_FEE,
    hexToBin(feeScript),
    GUANACO_SCRIPT_SUFFIX,
  ]);
}

/** Derive the hex-encoded P2SH32 locking bytecode for a Guanaco pool. */
export function guanacoLockingBytecodeHex(ownerPkh: string, feeBps: GuanacoFeeBps) {
  return binToHex(addressContentsToLockingBytecode({
    payload: hash256(buildGuanacoRedeemScript(ownerPkh, feeBps)),
    type: LockingBytecodeType.p2sh32,
  }));
}

/** Derive the token-aware P2SH32 CashAddress for a Guanaco pool on `network`. */
export function guanacoPoolTokenAddress(ownerPkh: string, feeBps: GuanacoFeeBps, network: Network) {
  return tokenAddressFromLockingBytecode(hexToBin(guanacoLockingBytecodeHex(ownerPkh, feeBps)), network);
}

/** Custom CashScript `Unlocker` for the Guanaco swap branch, which like Cauldron runs on an empty stack. */
export function createGuanacoSwapUnlocker(ownerPkh: string, feeBps: GuanacoFeeBps): Unlocker {
  const unlockingBytecode = encodeDataPush(buildGuanacoRedeemScript(ownerPkh, feeBps));
  return { generateUnlockingBytecode: () => unlockingBytecode };
}
