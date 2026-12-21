import type { CauldronGetActivePools, CauldronNetwork } from './interfaces.js';

export const CAULDRON_INDEXER_URLS: Record<CauldronNetwork, string> = {
  mainnet: 'https://indexer.riften.net/cauldron',
  chipnet: 'https://indexer-chipnet.riften.net/cauldron',
};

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
  const data = await result.json() as CauldronGetActivePools;
  return data.active;
}
