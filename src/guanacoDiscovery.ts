import { binToHex, decodeTransaction, hexToBin } from '@bitauth/libauth';
import { ElectrumNetworkProvider, type NetworkProvider } from 'cashscript';
import { GUANACO_FEE_TIERS, guanacoLockingBytecodeHex, guanacoPoolTokenAddress } from './guanacoContract.js';
import type { GuanacoActivePool, GuanacoContract } from './interfaces.js';

export const GUANACO_CHAINGRAPH_URL = 'https://chaingraph.paryonusd.com/v1/graphql';

const ANNOUNCEMENT_PREFIX = '6a064755414e4143'; // OP_RETURN "GUANAC"
const ANNOUNCEMENT_PATTERN = /^6a064755414e414314([0-9a-f]{40})$/;
const PAGE_SIZE = 1000;
const CONCURRENT_UTXO_REQUESTS = 10;

const ANNOUNCEMENTS_QUERY = `query GuanacoPools($prefix: String!, $limit: Int!, $offset: Int!) {
  search_output_prefix(
    args: {locking_bytecode_prefix_hex: $prefix}
    where: {transaction: {_or: [
      {block_inclusions: {block: {accepted_by: {node: {name: {_regex: "mainnet"}}}}}}
      {_not: {block_inclusions: {}}}
    ]}}
    order_by: [{transaction: {hash: asc}}, {output_index: asc}]
    limit: $limit
    offset: $offset
  ) { transaction { encoded_hex } }
}`;

interface AnnouncementsResponse {
  data?: { search_output_prefix: { transaction: { encoded_hex: string } }[] };
  errors?: { message: string }[];
}

async function fetchAnnouncementPage(chaingraphUrl: string, offset: number) {
  const result = await fetch(chaingraphUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: ANNOUNCEMENTS_QUERY,
      variables: { prefix: ANNOUNCEMENT_PREFIX, limit: PAGE_SIZE, offset },
    }),
  });
  if (!result.ok) throw new Error(`Chaingraph request failed (${result.status} ${result.statusText})`);
  const { data, errors } = await result.json() as AnnouncementsResponse;
  if (!data) throw new Error(`Chaingraph query failed: ${errors?.[0]?.message ?? 'no data returned'}`);
  return data.search_output_prefix.map(output => output.transaction.encoded_hex.replace(/^\\x/, ''));
}

// Anyone can announce anything, so a contract only counts when the transaction funds an output whose
// locking bytecode matches the covenant rebuilt for the announced owner
function findAnnouncedContracts(transactionHex: string) {
  const transaction = decodeTransaction(hexToBin(transactionHex));
  if (typeof transaction === 'string') throw new Error(`Invalid announcement transaction: ${transaction}`);

  const lockingBytecodes = transaction.outputs.map(output => binToHex(output.lockingBytecode));
  const contracts: GuanacoContract[] = [];
  for (const lockingBytecode of lockingBytecodes) {
    const ownerPkh = lockingBytecode.match(ANNOUNCEMENT_PATTERN)?.[1];
    if (!ownerPkh) continue;
    for (const feeBps of GUANACO_FEE_TIERS) {
      if (lockingBytecodes.includes(guanacoLockingBytecodeHex(ownerPkh, feeBps))) {
        contracts.push({ owner_pkh: ownerPkh, fee_bps: feeBps });
      }
    }
  }
  return contracts;
}

/**
 * Find every announced Guanaco V1 pool contract on mainnet. One contract can hold pools of several
 * tokens, and the list only grows when a new owner or fee tier appears, so it is worth caching.
 */
export async function getGuanacoContracts(chaingraphUrl: string = GUANACO_CHAINGRAPH_URL) {
  const contracts = new Map<string, GuanacoContract>();
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const transactions = await fetchAnnouncementPage(chaingraphUrl, offset);
    for (const contract of [...new Set(transactions)].flatMap(findAnnouncedContracts)) {
      contracts.set(`${contract.owner_pkh}:${contract.fee_bps}`, contract);
    }
    if (transactions.length < PAGE_SIZE) return [...contracts.values()];
  }
}

/**
 * Fetch all active Guanaco V1 pools for a given token. Mainnet only.
 *
 * @param contracts Contracts from an earlier `getGuanacoContracts()` call; skips the discovery request.
 */
export async function getGuanacoPools(
  tokenId: string,
  provider: NetworkProvider = new ElectrumNetworkProvider('mainnet'),
  contracts?: GuanacoContract[],
) {
  if (provider.network !== 'mainnet') throw new Error('Guanaco pools can only be fetched on mainnet');
  const knownContracts = contracts ?? await getGuanacoContracts();

  const pools: GuanacoActivePool[] = [];
  for (let start = 0; start < knownContracts.length; start += CONCURRENT_UTXO_REQUESTS) {
    const batch = knownContracts.slice(start, start + CONCURRENT_UTXO_REQUESTS);
    const poolsPerContract = await Promise.all(batch.map(async contract => {
      const utxos = await provider.getUtxos(
        guanacoPoolTokenAddress(contract.owner_pkh, contract.fee_bps, provider.network)
      );
      return utxos.flatMap(({ txid, vout, satoshis, token }): GuanacoActivePool[] => {
        if (token?.category !== tokenId || token.nft || token.amount <= 0n) return [];
        return [{
          ...contract,
          protocol: 'guanaco',
          sats: satoshis,
          token_id: tokenId,
          tokens: token.amount,
          tx_pos: vout,
          txid,
        }];
      });
    }));
    pools.push(...poolsPerContract.flat());
  }
  return pools;
}
