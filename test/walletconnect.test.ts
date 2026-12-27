import {
  deriveHdPath,
  deriveHdPrivateNodeFromSeed,
  encodeCashAddress,
  hash160,
  sha256,
  utf8ToBin,
} from '@bitauth/libauth';
import {
  isPlaceholderUnlocker,
  MockNetworkProvider,
  randomUtxo,
  SignatureTemplate,
  type SpendableUtxo,
  type TransactionBuilder,
} from 'cashscript';
import { vi } from 'vitest';
import {
  InsufficientFundsError,
  InsufficientTokensError,
  prepareBuyTransaction,
  prepareSellTransaction,
  signPreparedTransaction,
  toUserAddressConfig,
  type CauldronActivePool,
  type PrepareTransactionResult,
  type TaggedUtxo,
  type UserAddressConfig,
  type UserInputRef,
} from '../src/index.js';
import { cauldronLockingBytecodeHex, cauldronPoolTokenAddress } from '../src/contract.js';
import { convertPoolToUtxo } from '../src/utils.js';
import { expectFeeRate } from './utils.js';

const ACCOUNT_PATH = "m/44'/145'/0'";
const RECEIVE = 0;
const CHANGE = 1;

interface HdKey {
  path: string;
  template: SignatureTemplate;
}

/**
 * Test BIP44 HD wallet modeled on a WizardConnect session: every scanned receive and
 * change path is a funding address, `receive/0` receives tokens and token change, and
 * `change/0` receives BCH change and sell proceeds.
 */
class WizardWallet {
  private readonly keyByAddress = new Map<string, HdKey>();
  private readonly receiveAddresses: string[] = [];
  private readonly changeAddresses: string[] = [];
  private readonly plainChangeAddresses: string[] = [];

  constructor(
    seedLabel: string,
    prefix: 'bitcoincash' | 'bchtest' = 'bitcoincash',
    scanLimits = { receive: 6, change: 6 },
  ) {
    const rootNode = deriveHdPrivateNodeFromSeed(sha256.hash(utf8ToBin(seedLabel)));
    for (const [chain, count, addresses] of [
      [RECEIVE, scanLimits.receive, this.receiveAddresses],
      [CHANGE, scanLimits.change, this.changeAddresses],
    ] as const) {
      for (let index = 0; index < count; index++) {
        const path = `${ACCOUNT_PATH}/${chain}/${index}`;
        const node = deriveHdPath(rootNode, path);
        if (typeof node === 'string') throw new Error(node);
        const template = new SignatureTemplate(node.privateKey);
        const pkh = hash160(template.publicKey);
        const tokenAddress = encodeCashAddress({
          payload: pkh,
          type: 'p2pkhWithTokens',
          prefix,
        }).address;
        this.keyByAddress.set(tokenAddress, { path, template });
        addresses.push(tokenAddress);

        if (chain === CHANGE) {
          const plainAddress = encodeCashAddress({
            payload: pkh,
            type: 'p2pkh',
            prefix,
          }).address;
          this.keyByAddress.set(plainAddress, { path, template });
          this.plainChangeAddresses.push(plainAddress);
        }
      }
    }
  }

  receive(index: number): string {
    const address = this.receiveAddresses[index];
    if (!address) throw new Error(`receive/${index} is beyond the scan limit`);
    return address;
  }

  change(index: number): string {
    const address = this.changeAddresses[index];
    if (!address) throw new Error(`change/${index} is beyond the scan limit`);
    return address;
  }

  plainChange(index: number): string {
    const address = this.plainChangeAddresses[index];
    if (!address) throw new Error(`plainChange/${index} is beyond the scan limit`);
    return address;
  }

  templateOf(address: string): SignatureTemplate {
    const key = this.keyByAddress.get(address);
    if (!key) throw new Error(`Unknown address ${address}`);
    return key.template;
  }

  pathOf(address: string): string | undefined {
    return this.keyByAddress.get(address)?.path;
  }

  get addressConfig(): UserAddressConfig {
    return {
      fundingAddresses: [...this.receiveAddresses, ...this.changeAddresses],
      changeAddress: this.change(0),
      receiveAddress: this.receive(0),
    };
  }

  /**
   * Sign each placeholder user input with the key of its own derivation path, matching how
   * WizardConnect maps `userInputs` to BIP32 `inputPaths`.
   */
  sign(transactionBuilder: TransactionBuilder, userInputs: UserInputRef[]): TransactionBuilder {
    for (const { inputIndex, address } of userInputs) {
      const key = this.keyByAddress.get(address);
      if (!key) throw new Error(`Could not resolve derivation path for input address ${address}`);
      transactionBuilder.inputs[inputIndex].unlocker = key.template.unlockP2PKH();
    }
    return transactionBuilder;
  }
}

const TOKEN_ID = 'd9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea';

const poolA: CauldronActivePool = {
  owner_p2pkh_addr: 'bitcoincash:zr8g5yrw0vzdc2evjgpjfwlsrn67d5wtqcjhnwf345',
  owner_pkh: 'ce8a106e7b04dc2b2c920324bbf01cf5e6d1cb06',
  sats: 587_793_838n,
  token_id: TOKEN_ID,
  tokens: 4_363_102n,
  tx_pos: 0,
  txid: 'aa183eb292e7b0c733988e931286bb0f47cf01cec12bd1b6d9c850def024e4bb',
};

const poolB: CauldronActivePool = {
  owner_p2pkh_addr: 'bitcoincash:zps99uejnueu4dsv0dd2m9u9uzxntg66nymvueqaan',
  owner_pkh: '6052f3329f33cab60c7b5aad9785e08d35a35a99',
  sats: 260_000_000n,
  token_id: TOKEN_ID,
  tokens: 2_000_000n,
  tx_pos: 1,
  txid: 'bb294fc3a3f8c1d844099f042397cc1058d012dfd23ce2c7e0d961ef035f5cc0',
};

function setupMockProvider(
  pools: CauldronActivePool[],
  network: 'mainnet' | 'chipnet' = 'mainnet',
) {
  const provider = new MockNetworkProvider();
  provider.network = network;
  for (const pool of pools) {
    provider.addUtxo(cauldronLockingBytecodeHex(pool.owner_pkh), convertPoolToUtxo(pool));
  }
  return provider;
}

/**
 * Verifies every invariant a WalletConnect / WizardConnect connector relies on:
 * - WC payload has matching inputs & sourceOutputs (pool inputs unlocked, user inputs empty placeholder);
 * - `userInputs` lists every placeholder input and no pool inputs;
 * - each `userInputs` address owns that exact UTXO on the wallet/provider;
 * - exact fee rate holds BOTH before signing (placeholder sizing) and after per-path signing;
 * - after signing each input with its own derivation path key, `debug()` and `send()` pass VM validation.
 */
async function expectValidWcAndHdSignable(
  wallet: WizardWallet,
  provider: MockNetworkProvider,
  result: PrepareTransactionResult,
  poolInputCount: number,
  feeRate?: number,
) {
  const { decodedTransaction, wcSourceOutputs, transactionBuilder, userInputs, inputUtxos } = result;

  // WC payload structure
  expect(decodedTransaction.inputs).toHaveLength(transactionBuilder.inputs.length);
  expect(wcSourceOutputs).toHaveLength(transactionBuilder.inputs.length);
  expect(inputUtxos).toHaveLength(transactionBuilder.inputs.length);

  // Pool inputs come first and already carry their Cauldron swap unlocking bytecode;
  // user inputs follow with empty placeholder unlocking scripts for the wallet to sign.
  for (let i = 0; i < poolInputCount; i++) {
    expect(decodedTransaction.inputs[i].unlockingBytecode.byteLength).toBeGreaterThan(0);
    expect(isPlaceholderUnlocker(transactionBuilder.inputs[i].unlocker)).toBe(false);
  }
  const placeholderIndexes = transactionBuilder.inputs.flatMap((input, index) =>
    isPlaceholderUnlocker(input.unlocker) ? [index] : [],
  );
  expect(placeholderIndexes.length).toBeGreaterThan(0);
  expect(placeholderIndexes.every(i => i >= poolInputCount)).toBe(true);
  for (const idx of placeholderIndexes) {
    expect(decodedTransaction.inputs[idx].unlockingBytecode.byteLength).toBe(0);
  }

  // userInputs matches every placeholder input and points at an address that owns that UTXO
  expect(userInputs.map(u => u.inputIndex)).toEqual(placeholderIndexes);
  for (const { inputIndex, address } of userInputs) {
    expect(wallet.pathOf(address)).toBeDefined();
    const input = transactionBuilder.inputs[inputIndex];
    const utxosAtAddress = await provider.getUtxos(address);
    expect(utxosAtAddress.some(u => u.txid === input.txid && u.vout === input.vout)).toBe(true);
  }

  // Exact fee rate holds before signing (CashScript 0.14 placeholder sizing)
  expectFeeRate(transactionBuilder, feeRate);

  // Sign each user input with its own derivation-path key and verify full VM evaluation
  wallet.sign(transactionBuilder, userInputs);
  expectFeeRate(transactionBuilder, feeRate);
  expect(() => transactionBuilder.debug()).not.toThrow();
  await expect(transactionBuilder.send()).resolves.toMatchObject({ txid: expect.any(String) });
}

describe('WalletConnect single-address transactions', () => {
  test('prepareBuyTransaction signs cleanly with signPreparedTransaction and passes VM validation', async () => {
    const wallet = new WizardWallet('wc-single-buy');
    const userAddress = wallet.receive(0);
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(userAddress, randomUtxo({ satoshis: 100_000_000n }));

    const result = await prepareBuyTransaction(
      [poolA], 1_000n, toUserAddressConfig(userAddress), provider,
    );

    expect(result.allocations).toHaveLength(1);
    expect(result.totalSatsCost).toBeGreaterThan(0n);
    expect(result.totalFees).toBeGreaterThan(0n);
    expect(result.effectiveRate).toBeCloseTo(Number(result.totalSatsCost) / 1000, 6);
    expect(result.userInputs).toEqual([{ inputIndex: 1, address: userAddress }]);
    expectFeeRate(result.transactionBuilder);

    signPreparedTransaction(result.transactionBuilder, wallet.templateOf(userAddress));
    expectFeeRate(result.transactionBuilder);
    expect(() => result.transactionBuilder.debug()).not.toThrow();
    await expect(result.transactionBuilder.send()).resolves.toMatchObject({ txid: expect.any(String) });
  });

  test('prepareSellTransaction funds fee from sale proceeds without a separate BCH input', async () => {
    const wallet = new WizardWallet('wc-single-sell');
    const userAddress = wallet.receive(0);
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(userAddress, randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 500n },
    }));

    const result = await prepareSellTransaction(
      [poolA], 100n, toUserAddressConfig(userAddress), provider,
    );

    expect(result.allocations).toHaveLength(1);
    expect(result.totalSatsReceived).toBeGreaterThan(0n);
    expect(result.effectiveRate).toBeCloseTo(Number(result.totalSatsReceived) / 100, 6);
    expect(result.userInputs).toEqual([{ inputIndex: 1, address: userAddress }]);
    expectFeeRate(result.transactionBuilder);

    signPreparedTransaction(result.transactionBuilder, wallet.templateOf(userAddress));
    expectFeeRate(result.transactionBuilder);
    expect(() => result.transactionBuilder.debug()).not.toThrow();
    await expect(result.transactionBuilder.send()).resolves.toMatchObject({ txid: expect.any(String) });
  });

  test('prepareSellTransaction handles exact token balance (no token change output)', async () => {
    const wallet = new WizardWallet('wc-single-sell-exact');
    const userAddress = wallet.receive(0);
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(userAddress, randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 200n },
    }));

    const result = await prepareSellTransaction(
      [poolA], 200n, toUserAddressConfig(userAddress), provider,
    );

    // Output 0 is pool, output 1 is BCH change (no token change output)
    expect(result.transactionBuilder.outputs).toHaveLength(2);
    expect(result.transactionBuilder.outputs[1].token).toBeUndefined();
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });
});

describe('WizardConnect HD wallet transactions', () => {
  test('HD buy pulls BCH from multiple non-zero paths and routes tokens to receive/0 and change to change/0', async () => {
    const wallet = new WizardWallet('hd-buy-multi-path');
    const provider = setupMockProvider([poolA]);
    // Nothing on receive/0 or change/0 — split BCH across receive/2 and change/3
    provider.addUtxo(wallet.receive(2), randomUtxo({ satoshis: 100_000n }));
    provider.addUtxo(wallet.change(3), randomUtxo({ satoshis: 100_000n }));

    const result = await prepareBuyTransaction(
      [poolA], 1_000n, wallet.addressConfig, provider,
    );

    // Both UTXOs were needed (~135k sats cost > 100k each)
    expect(result.userInputs).toHaveLength(2);
    expect(new Set(result.userInputs.map(u => u.address))).toEqual(
      new Set([wallet.receive(2), wallet.change(3)]),
    );

    // Bought tokens go to receive/0; BCH change goes to change/0
    const tokenOut = result.transactionBuilder.outputs[1];
    const changeOut = result.transactionBuilder.outputs[2];
    expect(tokenOut.to).toBe(wallet.receive(0));
    expect(tokenOut.token).toEqual({ category: TOKEN_ID, amount: 1_000n });
    expect(changeOut.to).toBe(wallet.change(0));
    expect(changeOut.token).toBeUndefined();

    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('HD buy accepts a non-token plain P2PKH changeAddress', async () => {
    const wallet = new WizardWallet('hd-buy-plain-change');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(1), randomUtxo({ satoshis: 500_000n }));

    const config: UserAddressConfig = {
      fundingAddresses: wallet.addressConfig.fundingAddresses,
      receiveAddress: wallet.receive(0),
      changeAddress: wallet.plainChange(0),
    };

    const result = await prepareBuyTransaction([poolA], 500n, config, provider);
    expect(result.transactionBuilder.outputs[2].to).toBe(wallet.plainChange(0));
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('HD multi-pool buy keeps pool inputs first and maps user inputs accurately', async () => {
    const wallet = new WizardWallet('hd-multipool-buy');
    const provider = setupMockProvider([poolA, poolB]);
    provider.addUtxo(wallet.change(2), randomUtxo({ satoshis: 20_000_000n }));
    provider.addUtxo(wallet.receive(4), randomUtxo({ satoshis: 20_000_000n }));

    const result = await prepareBuyTransaction(
      [poolA, poolB], 200_000n, wallet.addressConfig, provider,
    );

    expect(result.allocations).toHaveLength(2);
    expect(result.userInputs[0].inputIndex).toBe(2);
    await expectValidWcAndHdSignable(wallet, provider, result, 2);
  });

  test('HD sell pulls tokens from multiple paths, routes token change to receive/0 and proceeds to change/0', async () => {
    const wallet = new WizardWallet('hd-sell-multi-path');
    const provider = setupMockProvider([poolA]);
    // Tokens split across receive/2 and change/4, BCH reserve on change/1
    provider.addUtxo(wallet.receive(2), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 400n },
    }));
    provider.addUtxo(wallet.change(4), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 500n },
    }));
    // Hybrid FT+NFT UTXO with a LARGER fungible amount than either plain FT UTXO:
    // if `!utxo.token.nft` regressed, gatherTokenUtxos (descending sort) would pick it first
    provider.addUtxo(wallet.receive(5), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 1_000n, nft: { capability: 'none', commitment: '01' } },
    }));

    const result = await prepareSellTransaction(
      [poolA], 600n, wallet.addressConfig, provider,
    );

    expect(result.userInputs).toHaveLength(2);
    expect(new Set(result.userInputs.map(u => u.address))).toEqual(
      new Set([wallet.receive(2), wallet.change(4)]),
    );

    // Output 0 = pool, output 1 = token change to receive/0 (300 tokens), output 2 = BCH proceeds to change/0
    const tokenChangeOut = result.transactionBuilder.outputs[1];
    const proceedsOut = result.transactionBuilder.outputs[2];
    expect(tokenChangeOut.to).toBe(wallet.receive(0));
    expect(tokenChangeOut.token).toEqual({ category: TOKEN_ID, amount: 300n });
    expect(proceedsOut.to).toBe(wallet.change(0));
    expect(proceedsOut.token).toBeUndefined();

    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('HD sell pulls extra BCH from another path when proceeds do not cover fee', async () => {
    const dustPricedPool: CauldronActivePool = { ...poolA, sats: 100_000n, tokens: 100_000_000n };
    const wallet = new WizardWallet('hd-sell-extra-bch');
    const provider = setupMockProvider([dustPricedPool]);
    provider.addUtxo(wallet.receive(3), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 500n },
    }));
    provider.addUtxo(wallet.change(5), randomUtxo({ satoshis: 50_000n }));

    const result = await prepareSellTransaction(
      [dustPricedPool], 100n, wallet.addressConfig, provider,
    );

    expect(result.userInputs).toHaveLength(2);
    expect(result.userInputs.map(u => u.address)).toEqual([wallet.receive(3), wallet.change(5)]);
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('HD multi-pool sell signs cleanly across pools and paths', async () => {
    const wallet = new WizardWallet('hd-multipool-sell');
    const provider = setupMockProvider([poolA, poolB]);
    provider.addUtxo(wallet.receive(1), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 150_000n },
    }));
    provider.addUtxo(wallet.change(3), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 150_000n },
    }));

    const result = await prepareSellTransaction(
      [poolA, poolB], 200_000n, wallet.addressConfig, provider,
    );

    expect(result.allocations).toHaveLength(2);
    expect(result.userInputs[0].inputIndex).toBe(2);
    await expectValidWcAndHdSignable(wallet, provider, result, 2);
  });
  test('HD sell ignores hybrid FT+NFT UTXOs and throws InsufficientTokensError when no plain FT UTXOs exist', async () => {
    const wallet = new WizardWallet('hd-sell-nft-only');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(1), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 1_000n, nft: { capability: 'none', commitment: '01' } },
    }));

    const error = await prepareSellTransaction(
      [poolA], 100n, wallet.addressConfig, provider,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InsufficientTokensError);
    expect((error as InsufficientTokensError).shortfallTokens).toBe(100n);
  });

  test('HD buy and sell work end-to-end on chipnet', async () => {
    const wallet = new WizardWallet('hd-chipnet', 'bchtest');
    const buyProvider = setupMockProvider([poolA], 'chipnet');
    buyProvider.addUtxo(wallet.change(2), randomUtxo({ satoshis: 10_000_000n }));

    const buyResult = await prepareBuyTransaction([poolA], 500n, wallet.addressConfig, buyProvider);
    await expectValidWcAndHdSignable(wallet, buyProvider, buyResult, 1);

    const sellProvider = setupMockProvider([poolA], 'chipnet');
    sellProvider.addUtxo(wallet.receive(3), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 1_000n },
    }));

    const sellResult = await prepareSellTransaction([poolA], 500n, wallet.addressConfig, sellProvider);
    await expectValidWcAndHdSignable(wallet, sellProvider, sellResult, 1);
  });
});

describe('TaggedUtxo pre-fetched UTXOs & deduplication', () => {
  test('uses caller-supplied TaggedUtxo[] without calling provider.getUtxos', async () => {
    const wallet = new WizardWallet('tagged-utxos-buy');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.change(2), randomUtxo({ satoshis: 1_000_000n }));
    const fetched = await provider.getUtxos(wallet.change(2));
    const tagged: TaggedUtxo[] = [
      { utxo: fetched[0], sourceAddress: wallet.change(2) },
      // Duplicate outpoint must be ignored rather than double-selected
      { utxo: { ...fetched[0] }, sourceAddress: wallet.change(2) },
    ];

    const getUtxosSpy = vi.spyOn(provider, 'getUtxos');
    const result = await prepareBuyTransaction(
      [poolA], 100n, wallet.addressConfig, provider, tagged,
    );
    expect(getUtxosSpy).not.toHaveBeenCalled();
    getUtxosSpy.mockRestore();

    expect(result.userInputs).toEqual([{ inputIndex: 1, address: wallet.change(2) }]);
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('deduplicates repeated and same-PKH fundingAddresses before fetching UTXOs', async () => {
    const wallet = new WizardWallet('dedup-funding-addrs');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.change(1), randomUtxo({ satoshis: 100_000n }));

    const getUtxosSpy = vi.spyOn(provider, 'getUtxos');
    // Same PKH passed as both token-aware (z...) and plain (q...) plus duplicate
    const config: UserAddressConfig = {
      fundingAddresses: [wallet.change(1), wallet.plainChange(1), wallet.change(1)],
      receiveAddress: wallet.receive(0),
      changeAddress: wallet.change(0),
    };

    const result = await prepareBuyTransaction([poolA], 100n, config, provider);
    expect(getUtxosSpy).toHaveBeenCalledTimes(1);
    getUtxosSpy.mockRestore();

    expect(result.userInputs).toEqual([{ inputIndex: 1, address: wallet.change(1) }]);
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('rejects TaggedUtxo when sourceAddress does not match utxo lockingBytecode', async () => {
    const wallet = new WizardWallet('tagged-mismatch');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(1), randomUtxo({ satoshis: 500_000n }));
    const [utxo] = await provider.getUtxos(wallet.receive(1));

    await expect(
      prepareBuyTransaction([poolA], 100n, wallet.addressConfig, provider, [
        { utxo, sourceAddress: wallet.change(2) },
      ]),
    ).rejects.toThrow();
  });
});

describe('Fee rates, typed errors, and validation', () => {
  test.each([1, 1.2, 2.5, 5])('prepareBuyTransaction targets exact fee rate %s sat/byte', async (feeRate) => {
    const wallet = new WizardWallet(`wc-fee-buy-${feeRate}`);
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.change(1), randomUtxo({ satoshis: 10_000_000n }));

    const result = await prepareBuyTransaction(
      [poolA], 500n, wallet.addressConfig, provider, undefined, feeRate,
    );
    await expectValidWcAndHdSignable(wallet, provider, result, 1, feeRate);
  });

  test.each([1, 1.2, 2.5, 5])('prepareSellTransaction targets exact fee rate %s sat/byte', async (feeRate) => {
    const wallet = new WizardWallet(`wc-fee-sell-${feeRate}`);
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(2), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 1_000n },
    }));

    const result = await prepareSellTransaction(
      [poolA], 500n, wallet.addressConfig, provider, undefined, feeRate,
    );
    await expectValidWcAndHdSignable(wallet, provider, result, 1, feeRate);
  });

  test('throws InsufficientFundsError with shortfallSats on buy', async () => {
    const wallet = new WizardWallet('wc-insufficient-bch');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(1), randomUtxo({ satoshis: 1_000n }));

    const error = await prepareBuyTransaction(
      [poolA], 100n, wallet.addressConfig, provider,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InsufficientFundsError);
    expect((error as InsufficientFundsError).shortfallSats).toBeGreaterThan(0n);
  });

  test('throws InsufficientTokensError with shortfallTokens on sell', async () => {
    const wallet = new WizardWallet('wc-insufficient-tokens');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(1), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 40n },
    }));

    const error = await prepareSellTransaction(
      [poolA], 100n, wallet.addressConfig, provider,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InsufficientTokensError);
    expect((error as InsufficientTokensError).shortfallTokens).toBe(60n);
  });

  test('validates UserAddressConfig, network prefixes, P2PKH funding, pools, and amounts', async () => {
    const wallet = new WizardWallet('wc-validation');
    const chipnetWallet = new WizardWallet('wc-validation-chipnet', 'bchtest');
    const provider = setupMockProvider([poolA]);
    const p2shAddress = cauldronPoolTokenAddress(poolA.owner_pkh, 'mainnet');

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [],
        changeAddress: wallet.change(0),
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/fundingAddresses must not be empty/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: ['not-a-cashaddr'],
        changeAddress: wallet.change(0),
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/Invalid fundingAddress/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [p2shAddress],
        changeAddress: wallet.change(0),
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/fundingAddress must be a P2PKH address/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [chipnetWallet.receive(0)],
        changeAddress: wallet.change(0),
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/network prefix 'bchtest', expected 'bitcoincash'/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [wallet.receive(0)],
        changeAddress: wallet.change(0),
        receiveAddress: wallet.plainChange(0), // not token-aware
      }, provider),
    ).rejects.toThrow(/receiveAddress is not a token-aware address/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [wallet.receive(0)],
        changeAddress: chipnetWallet.change(0),
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/changeAddress has network prefix 'bchtest'/);

    await expect(
      prepareBuyTransaction([poolA], 100n, {
        fundingAddresses: [wallet.receive(0)],
        changeAddress: 'not-a-cashaddr',
        receiveAddress: wallet.receive(0),
      }, provider),
    ).rejects.toThrow(/Invalid changeAddress/);

    await expect(
      prepareBuyTransaction([poolA], 100n, wallet.addressConfig, provider, [
        { utxo: { ...randomUtxo({ satoshis: 100_000n }), lockingBytecode: '00' }, sourceAddress: p2shAddress },
      ]),
    ).rejects.toThrow(/sourceAddress must be a P2PKH address/);

    await expect(
      prepareBuyTransaction([poolA], 100n, wallet.addressConfig, provider, [
        { utxo: { ...randomUtxo({ satoshis: 100_000n }), lockingBytecode: '00' }, sourceAddress: chipnetWallet.receive(0) },
      ]),
    ).rejects.toThrow(/sourceAddress has network prefix 'bchtest'/);

    await expect(
      prepareBuyTransaction([], 100n, wallet.addressConfig, provider),
    ).rejects.toThrow(/No pools provided/);

    await expect(
      prepareSellTransaction([poolA], 0n, wallet.addressConfig, provider),
    ).rejects.toThrow(/positive number/);

    await expect(
      prepareBuyTransaction([poolA], 100n, wallet.addressConfig, provider, undefined, 0.5),
    ).rejects.toThrow(/at least 1/);
  });

  test('signPreparedTransaction rejects mismatched keys and multi-key HD transactions without mutating', async () => {
    const wallet = new WizardWallet('wc-sign-mismatch');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(2), randomUtxo({ satoshis: 100_000n }));
    provider.addUtxo(wallet.change(3), randomUtxo({ satoshis: 100_000n }));

    const result = await prepareBuyTransaction([poolA], 1_000n, wallet.addressConfig, provider);
    expect(result.userInputs).toHaveLength(2);

    // Passing one path's key fails before mutating any placeholder input
    expect(() =>
      signPreparedTransaction(result.transactionBuilder, wallet.templateOf(wallet.receive(2))),
    ).toThrow(/Signer public key does not match placeholder input/);

    // Both user inputs remain untouched placeholders so HD signing still works afterwards
    expect(
      result.transactionBuilder.inputs.filter(i => isPlaceholderUnlocker(i.unlocker)),
    ).toHaveLength(2);
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });

  test('sub-sat token buy and sell report accurate effectiveRate and pass VM validation', async () => {
    const subSatPool: CauldronActivePool = {
      ...poolA,
      sats: 10_000_000n,
      tokens: 1_000_000_000n,
    };
    const wallet = new WizardWallet('wc-subsat');
    const provider = setupMockProvider([subSatPool]);
    provider.addUtxo(wallet.change(2), randomUtxo({ satoshis: 5_000_000n }));

    const buyResult = await prepareBuyTransaction(
      [subSatPool], 1_000_000n, wallet.addressConfig, provider,
    );
    expect(buyResult.effectiveRate).toBeGreaterThan(0.009);
    expect(buyResult.effectiveRate).toBeLessThan(0.012);
    await expectValidWcAndHdSignable(wallet, provider, buyResult, 1);

    // Now test sub-sat sell on a fresh provider
    const sellProvider = setupMockProvider([subSatPool]);
    sellProvider.addUtxo(wallet.receive(2), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 2_000_000n },
    }));
    const sellResult = await prepareSellTransaction(
      [subSatPool], 1_000_000n, wallet.addressConfig, sellProvider,
    );
    expect(sellResult.effectiveRate).toBeGreaterThan(0.009);
    expect(sellResult.effectiveRate).toBeLessThan(0.011);
    await expectValidWcAndHdSignable(wallet, sellProvider, sellResult, 1);
  });

  test('accepts pre-fetched TaggedUtxo[] in prepareSellTransaction from multiple funding paths', async () => {
    const wallet = new WizardWallet('wc-tagged-sell');
    const provider = setupMockProvider([poolA]);
    provider.addUtxo(wallet.receive(2), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 300n },
    }));
    provider.addUtxo(wallet.change(1), randomUtxo({
      satoshis: 1000n,
      token: { category: TOKEN_ID, amount: 300n },
    }));
    const u1: SpendableUtxo[] = await provider.getUtxos(wallet.receive(2));
    const u2: SpendableUtxo[] = await provider.getUtxos(wallet.change(1));
    const tagged: TaggedUtxo[] = [
      { utxo: u1[0], sourceAddress: wallet.receive(2) },
      { utxo: u2[0], sourceAddress: wallet.change(1) },
    ];

    const result = await prepareSellTransaction(
      [poolA], 500n, wallet.addressConfig, provider, tagged,
    );
    expect(result.userInputs).toHaveLength(2);
    await expectValidWcAndHdSignable(wallet, provider, result, 1);
  });
});
