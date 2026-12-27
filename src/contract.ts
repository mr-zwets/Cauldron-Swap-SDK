import {
  addressContentsToLockingBytecode,
  binToHex,
  CashAddressNetworkPrefix,
  encodeDataPush,
  flattenBinArray,
  generateSigningSerializationBch,
  hexToBin,
  LockingBytecodeType,
  lockingBytecodeToCashAddress,
  OpcodesBch,
  sha256,
  SigningSerializationFlag,
} from '@bitauth/libauth';
import type { Network, SignatureTemplate, Unlocker } from 'cashscript';

const CAULDRON_SCRIPT_PREFIX = Uint8Array.from([
  OpcodesBch.OP_DEPTH,
  OpcodesBch.OP_IF,
  OpcodesBch.OP_DUP,
  OpcodesBch.OP_HASH160,
]);

const CAULDRON_SCRIPT_SUFFIX = Uint8Array.from([
  OpcodesBch.OP_EQUALVERIFY,
  OpcodesBch.OP_CHECKSIG,
  OpcodesBch.OP_ELSE,
  // Enforce same token category on output at the same index
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_OUTPUTTOKENCATEGORY,
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_UTXOTOKENCATEGORY,
  OpcodesBch.OP_EQUALVERIFY,
  // Require tx version 2
  OpcodesBch.OP_TXVERSION,
  OpcodesBch.OP_2,
  OpcodesBch.OP_EQUALVERIFY,
  // Enforce identical pool locking bytecode on output at the same index
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_OUTPUTBYTECODE,
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_UTXOBYTECODE,
  OpcodesBch.OP_EQUALVERIFY,
  // K = utxoValue * utxoTokenAmount
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_UTXOVALUE,
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_UTXOTOKENAMOUNT,
  OpcodesBch.OP_MUL,
  // fee = abs(utxoValue - outputValue) * 3 / 1000
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_UTXOVALUE,
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_OUTPUTVALUE,
  OpcodesBch.OP_SUB,
  OpcodesBch.OP_ABS,
  OpcodesBch.OP_3,
  OpcodesBch.OP_MUL,
  OpcodesBch.OP_PUSHBYTES_2, 0xe8, 0x03, // 1000
  OpcodesBch.OP_DIV,
  // Require (outputValue - fee) * outputTokenAmount >= K
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_OUTPUTVALUE,
  OpcodesBch.OP_SWAP,
  OpcodesBch.OP_SUB,
  OpcodesBch.OP_INPUTINDEX,
  OpcodesBch.OP_OUTPUTTOKENAMOUNT,
  OpcodesBch.OP_MUL,
  OpcodesBch.OP_SWAP,
  OpcodesBch.OP_GREATERTHANOREQUAL,
  OpcodesBch.OP_ENDIF,
]);

function hash256(data: Uint8Array): Uint8Array {
  return sha256.hash(sha256.hash(data));
}

function getNetworkPrefix(network: Network): CashAddressNetworkPrefix {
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
 * Build the 68-byte raw BCH Script redeemScript for a Cauldron constant-product pool
 * owned by `ownerPkh` (20-byte pubkey hash as 40 hex chars).
 */
export function buildCauldronRedeemScript(ownerPkh: string): Uint8Array {
  if (!/^[0-9a-fA-F]{40}$/.test(ownerPkh)) {
    throw new Error(`Invalid owner_pkh '${ownerPkh}': expected 20-byte hex string`);
  }
  return flattenBinArray([
    CAULDRON_SCRIPT_PREFIX,
    encodeDataPush(hexToBin(ownerPkh)),
    CAULDRON_SCRIPT_SUFFIX,
  ]);
}

/** Derive the P2SH32 locking bytecode (`aa20<hash256(redeemScript)>87`) for a Cauldron pool. */
export function cauldronLockingBytecode(ownerPkh: string): Uint8Array {
  const redeemScript = buildCauldronRedeemScript(ownerPkh);
  return addressContentsToLockingBytecode({
    payload: hash256(redeemScript),
    type: LockingBytecodeType.p2sh32,
  });
}

/** Derive the hex-encoded P2SH32 locking bytecode for a Cauldron pool. */
export function cauldronLockingBytecodeHex(ownerPkh: string): string {
  return binToHex(cauldronLockingBytecode(ownerPkh));
}

/** Derive the token-aware P2SH32 CashAddress for a Cauldron pool on `network`. */
export function cauldronPoolTokenAddress(ownerPkh: string, network: Network): string {
  return tokenAddressFromLockingBytecode(cauldronLockingBytecode(ownerPkh), network);
}

export function tokenAddressFromLockingBytecode(bytecode: Uint8Array, network: Network) {
  const result = lockingBytecodeToCashAddress({
    bytecode,
    prefix: getNetworkPrefix(network),
    tokenSupport: true,
  });
  if (typeof result === 'string') {
    throw new Error(`Failed to encode pool address: ${result}`);
  }
  return result.address;
}

/**
 * Custom CashScript `Unlocker` for the Cauldron swap branch.
 * Leaves the execution stack empty so `OP_DEPTH OP_IF` takes the `OP_ELSE` (AMM swap) path.
 */
export function createCauldronSwapUnlocker(ownerPkh: string): Unlocker {
  const unlockingBytecode = encodeDataPush(buildCauldronRedeemScript(ownerPkh));
  return {
    generateUnlockingBytecode: () => unlockingBytecode,
  };
}

/**
 * Custom CashScript `Unlocker` for the Cauldron owner management/withdraw branch.
 * Pushes `[signature, publicKey, redeemScript]` so `OP_DEPTH OP_IF` runs the P2PKH check.
 */
export function createCauldronManagePoolUnlocker(
  ownerPkh: string,
  ownerTemplate: SignatureTemplate,
): Unlocker {
  const redeemScript = buildCauldronRedeemScript(ownerPkh);
  const publicKey = ownerTemplate.publicKey;
  const signingSerializationType = new Uint8Array([
    ownerTemplate.sighashType | SigningSerializationFlag.forkId,
  ]);

  return {
    generateUnlockingBytecode: ({ transaction, sourceOutputs, inputIndex, usePlaceholderSignatures }) => {
      const signature = usePlaceholderSignatures
        ? ownerTemplate.generatePlaceholderSignature()
        : ownerTemplate.generateSignature(
            hash256(
              generateSigningSerializationBch(
                { transaction, sourceOutputs, inputIndex },
                { coveredBytecode: redeemScript, signingSerializationType },
              ),
            ),
          );
      return flattenBinArray([
        encodeDataPush(signature),
        encodeDataPush(publicKey),
        encodeDataPush(redeemScript),
      ]);
    },
  };
}
