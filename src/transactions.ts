import {
  ElectrumNetworkProvider,
  SignatureTemplate,
  TransactionBuilder,
  type Network,
  type NetworkProvider,
  type Recipient,
  type SpendableUtxo,
  type Unlocker,
} from 'cashscript';
import { binToHex, hash160, encodeCashAddress, CashAddressType, CashAddressNetworkPrefix } from '@bitauth/libauth'
import type {
  CauldronActivePool,
  CauldronNetwork,
  PrepareBuyTransactionResult,
  PrepareSellTransactionResult,
  TaggedUtxo,
  UserAddressConfig,
} from './interfaces.js';
import {
  cauldronPoolTokenAddress,
  createCauldronManagePoolUnlocker,
  createCauldronSwapUnlocker,
} from './contract.js';
import { convertPoolToUtxo, gatherBchUtxos, gatherTokenUtxos, validateTokenAddress } from './utils.js';
import { ceilDiv, computeOptimalBuy, computeOptimalSell } from './multipool.js';
import {
  addBchChangeOutput,
  assertValidFeeRate,
  BUILDER_MAX_FEE_SATS_PER_BYTE,
  calculateFeePerUserInput,
  calculateSelectionFeeReserve,
  DEFAULT_FEE_RATE_SATS_PER_BYTE,
} from './fees.js';
import {
  addHdUserInputs,
  resolveUserUtxos,
  toUserAddressConfig,
  validateUserAddressConfig,
} from './signing.js';

function buildCauldronInputsOutputs(
  allocations: { pool: CauldronActivePool; demandAmount: bigint }[],
  direction: 'buy' | 'sell',
  network: Network,
) {
  const cauldronInputs: { utxo: SpendableUtxo; unlocker: Unlocker }[] = [];
  const cauldronOutputs: Recipient[] = [];
  let totalUserReceive = 0n;

  for (const allocation of allocations) {
    const pool = allocation.pool
    const cauldronUtxo = convertPoolToUtxo(pool)
    const unlocker = createCauldronSwapUnlocker(pool.owner_pkh)
    const poolTokenAddress = cauldronPoolTokenAddress(pool.owner_pkh, network)

    // calculate new pool state after trade
    const poolConstantK = BigInt(pool.tokens) * BigInt(pool.sats)
    let newTokens:bigint
    let tradeValue:bigint
    if(direction === 'buy'){
      newTokens = BigInt(pool.tokens) - allocation.demandAmount
      tradeValue = ceilDiv(poolConstantK, newTokens) - BigInt(pool.sats)
    } else {
      newTokens = BigInt(pool.tokens) + allocation.demandAmount
      tradeValue = BigInt(pool.sats) - ceilDiv(poolConstantK, newTokens)
    }
    // apply 0.3% swap fee
    // For buys: the contract computes fee on the total sats delta (which includes the fee),
    // so we solve the circular dependency: fee = ceil(3 * tradeValue / 997)
    // For sells: tradeValue * 3 / 1000 is conservative (overpays slightly), which is fine
    const newSatsExclFee = ceilDiv(poolConstantK, newTokens)
    const feeAmount = direction === 'buy'
      ? ceilDiv(tradeValue * 3n, 997n)
      : tradeValue * 3n / 1000n
    const newSats = newSatsExclFee + feeAmount

    if (direction === 'sell') {
      totalUserReceive += tradeValue - feeAmount
    }

    cauldronInputs.push({ utxo: cauldronUtxo, unlocker })
    cauldronOutputs.push({
      to: poolTokenAddress,
      amount: newSats,
      token: {
        category: pool.token_id,
        amount: newTokens,
      },
    });
  }

  return { cauldronInputs, cauldronOutputs, totalUserReceive };
}

async function buildBuyTransactionCore(
  pools: CauldronActivePool[],
  amountToBuy: bigint,
  userAddressConfig: UserAddressConfig,
  fundingAddresses: string[],
  provider: NetworkProvider,
  userUtxos: TaggedUtxo[] | undefined,
  feeRateSatsPerByte: number,
  localSigner?: string | Uint8Array,
) {
  assertValidFeeRate(feeRateSatsPerByte)
  if(amountToBuy <= 0n) throw new Error('amountToBuy must be a positive number')
  if(pools.length === 0) throw new Error('No pools provided')
  if(!pools.every(p => p.token_id === pools[0].token_id)) throw new Error('All pools must share the same token_id')

  const allocations = computeOptimalBuy(pools, amountToBuy, 2n);

  const { cauldronInputs, cauldronOutputs } = buildCauldronInputsOutputs(allocations, 'buy', provider.network)

  const { userUtxos: resolvedUserUtxos, utxoSourceAddress } = await resolveUserUtxos(
    fundingAddresses, provider, userUtxos, localSigner === undefined,
  )
  const userBchUtxos = resolvedUserUtxos.filter(utxo => !utxo.token)

  // calculate required bch input amount, the exact fee is settled by the change output
  const totalSupply = allocations.reduce((sum, allocation) => sum + allocation.supplyAmount, 0n)
  const tokenOutputDust = 1000n
  const feeReserve = calculateSelectionFeeReserve(allocations.length, feeRateSatsPerByte)
  // the trade cost and the token output have to be covered, the reserve on top is an over-estimate
  const requiredBchAmount = totalSupply + tokenOutputDust
  const feePerUserInput = calculateFeePerUserInput(feeRateSatsPerByte)
  const { bchInputUtxos } = gatherBchUtxos(
    userBchUtxos, requiredBchAmount + feeReserve, feePerUserInput, requiredBchAmount
  )

  const tokenId = allocations[0].pool.token_id

  const boughtTokensOutput:Recipient = {
    to: userAddressConfig.receiveAddress,
    amount: tokenOutputDust,
    token: {
      category: tokenId,
      amount: amountToBuy
    }
  }

  // build transaction — cauldron inputs/outputs first (OP_INPUTINDEX constraint)
  const transactionBuilder = new TransactionBuilder({ provider, maximumFeeSatsPerByte: BUILDER_MAX_FEE_SATS_PER_BYTE })
  for (const cauldronInput of cauldronInputs) {
    transactionBuilder.addInput(cauldronInput.utxo, cauldronInput.unlocker)
  }

  let userInputs: { inputIndex: number; address: string }[] = []
  if (localSigner !== undefined) {
    const userTemplate = new SignatureTemplate(localSigner)
    transactionBuilder.addInputs(bchInputUtxos, userTemplate.unlockP2PKH())
  } else {
    userInputs = addHdUserInputs(transactionBuilder, bchInputUtxos, utxoSourceAddress)
  }

  transactionBuilder.addOutputs([...cauldronOutputs, boughtTokensOutput])
  addBchChangeOutput(transactionBuilder, userAddressConfig.changeAddress, feeRateSatsPerByte)

  // all input utxos for external fee calculation
  const inputUtxos = [...cauldronInputs.map(cauldronInput => cauldronInput.utxo), ...bchInputUtxos]
  const totalFees = allocations.reduce((sum, allocation) => sum + allocation.feeAmount, 0n)
  return {
    transactionBuilder,
    inputUtxos,
    allocations,
    userInputs,
    totalSatsCost: totalSupply,
    totalFees,
    effectiveRate: Number(totalSupply) / Number(amountToBuy),
    /** @deprecated Truncates to `0n` for sub-sat tokens; use `effectiveRate` or `totalSatsCost` / `amountToBuy`. */
    effectivePricePerToken: totalSupply / amountToBuy,
  }
}

/**
 * Prepare a buy-tokens transaction signed with a local private key.
 *
 * @param userUtxos Pre-fetched UTXOs for `userTokenAddress`; skips the internal fetch.
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareBuyTokens(
  pools:CauldronActivePool[],
  amountToBuy:bigint,
  userTokenAddress:string,
  signer:string | Uint8Array,
  provider:NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  userUtxos?:SpendableUtxo[],
  feeRateSatsPerByte:number = DEFAULT_FEE_RATE_SATS_PER_BYTE
){
  validateTokenAddress(userTokenAddress)
  const userAddressConfig = toUserAddressConfig(userTokenAddress)
  const taggedUserUtxos = userUtxos?.map(utxo => ({ utxo, sourceAddress: userTokenAddress }))

  const {
    transactionBuilder,
    inputUtxos,
    totalSatsCost,
    totalFees,
    effectiveRate,
    effectivePricePerToken,
  } = await buildBuyTransactionCore(
    pools, amountToBuy, userAddressConfig, [userTokenAddress], provider, taggedUserUtxos, feeRateSatsPerByte, signer,
  )

  return {
    transactionBuilder,
    inputUtxos,
    totalSatsCost,
    totalFees,
    effectiveRate,
    /** @deprecated Truncates to `0n` for sub-sat tokens; use `effectiveRate` or `totalSatsCost` / `amountToBuy`. */
    effectivePricePerToken,
  }
}

/**
 * Prepare a buy-tokens transaction for WalletConnect / WizardConnect or other external signers.
 * User inputs are wired with placeholder P2PKH unlockers and returned in `userInputs` so HD
 * wallets can sign each input with its corresponding derivation path.
 *
 * @param userAddressConfig Funding, change (BCH), and receive (tokens) addresses. Use
 *   {@link toUserAddressConfig} for single-address wallets.
 * @param userUtxos Pre-fetched user UTXOs tagged with their holding address; skips the internal fetch.
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareBuyTransaction(
  pools: CauldronActivePool[],
  amountToBuy: bigint,
  userAddressConfig: UserAddressConfig,
  provider: NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  userUtxos?: TaggedUtxo[],
  feeRateSatsPerByte: number = DEFAULT_FEE_RATE_SATS_PER_BYTE,
): Promise<PrepareBuyTransactionResult> {
  const fundingAddresses = validateUserAddressConfig(userAddressConfig, provider.network)
  const {
    transactionBuilder,
    inputUtxos,
    allocations,
    userInputs,
    totalSatsCost,
    totalFees,
    effectiveRate,
  } = await buildBuyTransactionCore(
    pools, amountToBuy, userAddressConfig, fundingAddresses, provider, userUtxos, feeRateSatsPerByte,
  )

  const { transaction: decodedTransaction, sourceOutputs: wcSourceOutputs } =
    transactionBuilder.generateWcTransactionObject()

  return {
    decodedTransaction,
    wcSourceOutputs,
    transactionBuilder,
    userInputs,
    inputUtxos,
    allocations,
    totalSatsCost,
    totalFees,
    effectiveRate,
  }
}

async function buildSellTransactionCore(
  pools: CauldronActivePool[],
  amountToSell: bigint,
  userAddressConfig: UserAddressConfig,
  fundingAddresses: string[],
  provider: NetworkProvider,
  userUtxos: TaggedUtxo[] | undefined,
  feeRateSatsPerByte: number,
  localSigner?: string | Uint8Array,
) {
  assertValidFeeRate(feeRateSatsPerByte)
  if(amountToSell <= 0n) throw new Error('amountToSell must be a positive number')
  if(pools.length === 0) throw new Error('No pools provided')
  if(!pools.every(p => p.token_id === pools[0].token_id)) throw new Error('All pools must share the same token_id')

  const allocations = computeOptimalSell(pools, amountToSell, 2n);
  const tokenId = allocations[0].pool.token_id;

  const { cauldronInputs, cauldronOutputs, totalUserReceive } = buildCauldronInputsOutputs(allocations, 'sell', provider.network)

  const { userUtxos: resolvedUserUtxos, utxoSourceAddress } = await resolveUserUtxos(
    fundingAddresses, provider, userUtxos, localSigner === undefined,
  )
  // an NFT on a token UTXO would be burned, so those are left alone
  const userTokenUtxos = resolvedUserUtxos.filter(
    utxo => utxo.token?.category === tokenId && !utxo.token.nft && utxo.token.amount > 0n
  )
  const userBchUtxos = resolvedUserUtxos.filter(utxo => !utxo.token)

  // select token inputs
  const { userTokenInputTotal, userTokenInputs } = gatherTokenUtxos(userTokenUtxos, amountToSell)

  // calculate required bch input amount, the exact fee is settled by the change output
  const tokenChangeAmount = userTokenInputTotal - amountToSell
  const tokenChangeDust = tokenChangeAmount > 0n ? 1000n : 0n
  const feeReserve = calculateSelectionFeeReserve(allocations.length, feeRateSatsPerByte, userTokenInputs.length)
  // the sale proceeds and the BCH sitting on the token inputs already cover part of the fee
  const bchOnTokenInputs = userTokenInputs.reduce((sum, utxo) => sum + utxo.satoshis, 0n)
  const bchAlreadyAvailable = totalUserReceive + bchOnTokenInputs
  const shortfall = (needed: bigint) => needed > bchAlreadyAvailable ? needed - bchAlreadyAvailable : 0n

  const feePerUserInput = calculateFeePerUserInput(feeRateSatsPerByte)
  const { bchInputUtxos } = gatherBchUtxos(
    userBchUtxos, shortfall(tokenChangeDust + feeReserve), feePerUserInput, shortfall(tokenChangeDust)
  )

  const tokenChangeOutput:Recipient = {
    to: userAddressConfig.receiveAddress,
    amount: tokenChangeDust,
    token: {
      category: tokenId,
      amount: tokenChangeAmount
    }
  }

  // build transaction — cauldron inputs/outputs first (OP_INPUTINDEX constraint).
  // The sale proceeds come back to the user in the BCH change output.
  const outputs:Recipient[] = [...cauldronOutputs]
  if(tokenChangeAmount > 0n) outputs.push(tokenChangeOutput)

  const transactionBuilder = new TransactionBuilder({ provider, maximumFeeSatsPerByte: BUILDER_MAX_FEE_SATS_PER_BYTE })
  for (const cauldronInput of cauldronInputs) {
    transactionBuilder.addInput(cauldronInput.utxo, cauldronInput.unlocker)
  }

  let userInputs: { inputIndex: number; address: string }[] = []
  if (localSigner !== undefined) {
    const userTemplate = new SignatureTemplate(localSigner)
    transactionBuilder.addInputs(userTokenInputs, userTemplate.unlockP2PKH())
      .addInputs(bchInputUtxos, userTemplate.unlockP2PKH())
  } else {
    userInputs = addHdUserInputs(transactionBuilder, [...userTokenInputs, ...bchInputUtxos], utxoSourceAddress)
  }

  transactionBuilder.addOutputs(outputs)
  addBchChangeOutput(transactionBuilder, userAddressConfig.changeAddress, feeRateSatsPerByte)

  // all input utxos for external fee calculation
  const inputUtxos = [...cauldronInputs.map(cauldronInput => cauldronInput.utxo), ...userTokenInputs, ...bchInputUtxos]
  const totalFees = allocations.reduce((sum, allocation) => sum + allocation.feeAmount, 0n)
  return {
    transactionBuilder,
    inputUtxos,
    allocations,
    userInputs,
    totalSatsReceived: totalUserReceive,
    totalFees,
    effectiveRate: Number(totalUserReceive) / Number(amountToSell),
    /** @deprecated Truncates to `0n` for sub-sat tokens; use `effectiveRate` or `totalSatsReceived` / `amountToSell`. */
    effectivePricePerToken: totalUserReceive / amountToSell,
  }
}

/**
 * Prepare a sell-tokens transaction signed with a local private key.
 *
 * `totalSatsReceived` is what the pools pay for the tokens, before the miner fee is deducted from it in
 * the BCH change output. On a trade small enough that the remainder is dust, that output is dropped and
 * the miner keeps it — compare against `transactionBuilder.calculateTransactionFee()` to see the net.
 *
 * @param userUtxos Pre-fetched UTXOs for `userTokenAddress`; skips the internal fetch.
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareSellTokens(
  pools:CauldronActivePool[],
  amountToSell:bigint,
  userTokenAddress:string,
  signer:string | Uint8Array,
  provider:NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  userUtxos?:SpendableUtxo[],
  feeRateSatsPerByte:number = DEFAULT_FEE_RATE_SATS_PER_BYTE
){
  validateTokenAddress(userTokenAddress)
  const userAddressConfig = toUserAddressConfig(userTokenAddress)
  const taggedUserUtxos = userUtxos?.map(utxo => ({ utxo, sourceAddress: userTokenAddress }))

  const {
    transactionBuilder,
    inputUtxos,
    totalSatsReceived,
    totalFees,
    effectiveRate,
    effectivePricePerToken,
  } = await buildSellTransactionCore(
    pools, amountToSell, userAddressConfig, [userTokenAddress], provider, taggedUserUtxos, feeRateSatsPerByte, signer,
  )

  return {
    transactionBuilder,
    inputUtxos,
    totalSatsReceived,
    totalFees,
    effectiveRate,
    /** @deprecated Truncates to `0n` for sub-sat tokens; use `effectiveRate` or `totalSatsReceived` / `amountToSell`. */
    effectivePricePerToken,
  }
}

/**
 * Prepare a sell-tokens transaction for WalletConnect / WizardConnect or other external signers.
 * User inputs are wired with placeholder P2PKH unlockers and returned in `userInputs` so HD
 * wallets can sign each input with its corresponding derivation path.
 *
 * Token change (if any) goes to `userAddressConfig.receiveAddress`; BCH sale proceeds and
 * change go to `userAddressConfig.changeAddress` after the miner fee is deducted.
 *
 * @param userAddressConfig Funding, change (BCH proceeds), and receive (token change) addresses.
 *   Use {@link toUserAddressConfig} for single-address wallets.
 * @param userUtxos Pre-fetched user UTXOs tagged with their holding address; skips the internal fetch.
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareSellTransaction(
  pools: CauldronActivePool[],
  amountToSell: bigint,
  userAddressConfig: UserAddressConfig,
  provider: NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  userUtxos?: TaggedUtxo[],
  feeRateSatsPerByte: number = DEFAULT_FEE_RATE_SATS_PER_BYTE,
): Promise<PrepareSellTransactionResult> {
  const fundingAddresses = validateUserAddressConfig(userAddressConfig, provider.network)
  const {
    transactionBuilder,
    inputUtxos,
    allocations,
    userInputs,
    totalSatsReceived,
    totalFees,
    effectiveRate,
  } = await buildSellTransactionCore(
    pools, amountToSell, userAddressConfig, fundingAddresses, provider, userUtxos, feeRateSatsPerByte,
  )

  const { transaction: decodedTransaction, sourceOutputs: wcSourceOutputs } =
    transactionBuilder.generateWcTransactionObject()

  return {
    decodedTransaction,
    wcSourceOutputs,
    transactionBuilder,
    userInputs,
    inputUtxos,
    allocations,
    totalSatsReceived,
    totalFees,
    effectiveRate,
  }
}

/**
 * Prepare a transaction that withdraws all BCH and tokens from a pool the signer owns.
 *
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareWithdrawAll(
  pool:CauldronActivePool,
  userTokenAddress:string,
  signer:string | Uint8Array,
  provider:NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  feeRateSatsPerByte:number = DEFAULT_FEE_RATE_SATS_PER_BYTE
){
  validateTokenAddress(userTokenAddress)
  assertValidFeeRate(feeRateSatsPerByte)

  // convert pool object to UTXO format
  const cauldronUtxo = convertPoolToUtxo(pool);

  const ownerTemplate = new SignatureTemplate(signer)
  const ownerPk = ownerTemplate.publicKey

  // Derive owner pkh from provided private key and compare to pool owner pkh
  const ownerPkh = binToHex(hash160((ownerPk)))
  if(pool.owner_pkh !== ownerPkh){
    throw new Error('Provided private key does not match pool owner')
  }

  const managePoolUnlocker = createCauldronManagePoolUnlocker(pool.owner_pkh, ownerTemplate)

  const userTokenOutput:Recipient = {
    to: userTokenAddress,
    amount: 1000n,
    token: {
      category: pool.token_id,
      amount: BigInt(pool.tokens)
    }
  }

  // the pool's BCH funds the fee, the remainder returns to the owner in the change output
  const transactionBuilder = new TransactionBuilder({ provider, maximumFeeSatsPerByte: BUILDER_MAX_FEE_SATS_PER_BYTE })
    .addInput(cauldronUtxo, managePoolUnlocker)
    .addOutput(userTokenOutput)
  addBchChangeOutput(transactionBuilder, userTokenAddress, feeRateSatsPerByte)

  // all input utxos for external fee calculation
  const inputUtxos = [cauldronUtxo]
  return { transactionBuilder, inputUtxos }
}

/**
 * Prepare a create-pool transaction.
 *
 * @param userUtxos Pre-fetched UTXOs for the owner's token address (derived from `signer`); skips the internal fetch.
 * @param feeRateSatsPerByte Miner fee rate the transaction targets exactly. Defaults to 1.2 sat/byte.
 */
export async function prepareCreatePool(
  tokenId:string,
  satsAmount:bigint,
  tokenAmount:bigint,
  signer:string | Uint8Array,
  network:CauldronNetwork = 'mainnet',
  provider:NetworkProvider = new ElectrumNetworkProvider(network),
  userUtxos?:SpendableUtxo[],
  feeRateSatsPerByte:number = DEFAULT_FEE_RATE_SATS_PER_BYTE
){
  assertValidFeeRate(feeRateSatsPerByte)
  if(satsAmount <= 0n) throw new Error('satsAmount must be a positive number')
  if(tokenAmount <= 0n) throw new Error('tokenAmount must be a positive number')

  // Derive owner address and PKH from signer
  const signerTemplate = new SignatureTemplate(signer)
  const ownerPk = signerTemplate.publicKey
  const ownerPkh = binToHex(hash160(ownerPk))
  const addressPrefix = network === 'mainnet' ? CashAddressNetworkPrefix.mainnet : CashAddressNetworkPrefix.testnet;
  const userTokenAddress = encodeCashAddress({ prefix: addressPrefix, type: CashAddressType.p2pkhWithTokens, payload: hash160(ownerPk) }).address

  // Derive the Cauldron pool address for this owner
  const poolContractAddress = cauldronPoolTokenAddress(ownerPkh, network)

  const resolvedUserUtxos = userUtxos ?? await provider.getUtxos(userTokenAddress)
  const userBchUtxos = resolvedUserUtxos.filter(utxo => !utxo.token)
  // an NFT on a token UTXO would be burned, so those are left alone
  const userTokenUtxos = resolvedUserUtxos.filter(
    utxo => utxo.token?.category === tokenId && !utxo.token.nft && utxo.token.amount > 0n
  )

  // Select token inputs
  const { userTokenInputTotal, userTokenInputs } = gatherTokenUtxos(userTokenUtxos, tokenAmount)

  // Calculate required BCH, the exact fee is settled by the change output
  const tokenChangeAmount = userTokenInputTotal - tokenAmount
  const tokenChangeDust = tokenChangeAmount > 0n ? 1000n : 0n
  const feePerUserInput = calculateFeePerUserInput(feeRateSatsPerByte)
  // no cauldron inputs are spent, only the pool output is created
  const feeReserve = calculateSelectionFeeReserve(0, feeRateSatsPerByte, userTokenInputs.length)
  // BCH sitting on token input UTXOs already covers part of the fee
  const bchOnTokenInputs = userTokenInputs.reduce((sum, utxo) => sum + utxo.satoshis, 0n)
  const shortfall = (needed: bigint) => needed > bchOnTokenInputs ? needed - bchOnTokenInputs : 0n

  // Select BCH inputs, the reserve on top of the pool and dust amounts is an over-estimate
  const { bchInputUtxos } = gatherBchUtxos(
    userBchUtxos,
    shortfall(satsAmount + tokenChangeDust + feeReserve),
    feePerUserInput,
    shortfall(satsAmount + tokenChangeDust),
  )

  // Build outputs
  const poolOutput:Recipient = {
    to: poolContractAddress,
    amount: satsAmount,
    token: {
      category: tokenId,
      amount: tokenAmount,
    },
  }

  const changeOutputs:Recipient[] = []

  if(tokenChangeAmount > 0n){
    changeOutputs.push({
      to: userTokenAddress,
      amount: tokenChangeDust,
      token: {
        category: tokenId,
        amount: tokenChangeAmount,
      },
    })
  }

  // Build transaction: pool output → OP_RETURN → token change → BCH change
  const transactionBuilder = new TransactionBuilder({ provider, maximumFeeSatsPerByte: BUILDER_MAX_FEE_SATS_PER_BYTE })
  transactionBuilder.addInputs(userTokenInputs, signerTemplate.unlockP2PKH())
    .addInputs(bchInputUtxos, signerTemplate.unlockP2PKH())
    .addOutput(poolOutput)
    .addOpReturnOutput(['SUMMON', '0x' + ownerPkh])
    .addOutputs(changeOutputs)
  addBchChangeOutput(transactionBuilder, userTokenAddress, feeRateSatsPerByte)

  const inputUtxos = [...userTokenInputs, ...bchInputUtxos]
  return { transactionBuilder, inputUtxos, poolContractAddress, ownerPkh }
}
