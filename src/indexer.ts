import type { CauldronActivePool, CauldronNetwork } from './interfaces.js';

export const CAULDRON_INDEXER_URLS: Record<CauldronNetwork, string> = {
  mainnet: 'https://indexer.riften.net/cauldron',
  chipnet: 'https://indexer-chipnet.riften.net/cauldron',
};

type SerializedPool = Omit<CauldronActivePool, 'sats' | 'tokens'> & { sats: string; tokens: string };

// The amounts are JSON numbers of up to 64 bits, which JSON.parse rounds above 2^53. Turning them into
// strings first keeps every digit
function parseActivePools(json: string) {
  const exactJson = json.replace(/"(sats|tokens)"\s*:\s*(\d+)/g, '"$1":"$2"');
  const { active } = JSON.parse(exactJson) as { active: SerializedPool[] };
  return active.map((pool): CauldronActivePool => ({
    ...pool,
    sats: BigInt(pool.sats),
    tokens: BigInt(pool.tokens),
  }));
}

/**
 * Fetch all active Cauldron pools for a given token from the indexer.
 *
 * @param indexerUrl Optional base URL overriding `CAULDRON_INDEXER_URLS[network]`
 *   (e.g. a self-hosted Cauldron-compatible indexer).
 */
export async function getCauldronPools(
  tokenId: string,
  network: CauldronNetwork = 'mainnet',
  indexerUrl?: string,
) {
  const baseUrl = (indexerUrl ?? CAULDRON_INDEXER_URLS[network]).replace(/\/+$/, '');
  const result = await fetch(`${baseUrl}/pool/active?token=${tokenId}`);
  if (!result.ok) {
    throw new Error(`Cauldron indexer request failed (${result.status} ${result.statusText})`);
  }
  return parseActivePools(await result.text());
}
