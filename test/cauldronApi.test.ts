import { vi } from 'vitest';
import { CAULDRON_INDEXER_URLS, CauldronManager, getCauldronPools } from '../src/index.js';
import { MockNetworkProvider } from 'cashscript';

describe('Cauldron API Test', () => {
  it('defaults mainnet indexer to indexer.riften.net', () => {
    expect(CAULDRON_INDEXER_URLS.mainnet).toBe('https://indexer.riften.net/cauldron');
  });

  it('Get Active Furu pools', async() => {
    const furuTokenId = "d9ab24ed15a7846cc3d9e004aa5cb976860f13dac1ead05784ee4f4622af96ea"
    const cauldronPools = await getCauldronPools(furuTokenId)

    expect(Array.isArray(cauldronPools)).toBe(true)
  });

  it('Get Active chipnet pools', async() => {
    const chipnetTokenId = "53636bc8c1afbe35a7ba169eadfac0aebadeacf96954a9a066a483e885580ed4"
    const cauldronPools = await getCauldronPools(chipnetTokenId, 'chipnet')

    expect(Array.isArray(cauldronPools)).toBe(true)
  });

  it('uses custom indexerUrl override and strips trailing slashes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ active: [] }), { status: 200 }),
    );
    try {
      const pools = await getCauldronPools('abcd', 'mainnet', 'https://custom.example/cauldron///');
      expect(pools).toEqual([]);
      expect(fetchSpy).toHaveBeenCalledWith('https://custom.example/cauldron/pool/active?token=abcd');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps 64-bit token amounts exact', async () => {
    const response = '{"active":[{"owner_pkh":"ab","sats":280464,"tokens":5105848520609195501,"tx_pos":2},'
      + '{"owner_pkh":"cd", "sats": 1000, "tokens": 9223372036854775807, "tx_pos":0}]}';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(response));
    try {
      expect(await getCauldronPools('abcd')).toEqual([
        { owner_pkh: 'ab', sats: 280464n, tokens: 5105848520609195501n, tx_pos: 2 },
        { owner_pkh: 'cd', sats: 1000n, tokens: 9223372036854775807n, tx_pos: 0 },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('throws descriptive error on non-OK HTTP response', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' }),
    );
    try {
      await expect(getCauldronPools('abcd', 'mainnet', 'https://custom.example/cauldron'))
        .rejects.toThrow(/502 Bad Gateway/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('forwards custom indexerUrl from CauldronManager', async () => {
    const provider = new MockNetworkProvider();
    provider.network = 'mainnet';
    const manager = new CauldronManager({ provider, indexerUrl: 'https://my-indexer.example/cauldron/' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ active: [] }), { status: 200 }),
    );
    try {
      await manager.getCauldronPools('deadbeef');
      expect(fetchSpy).toHaveBeenCalledWith('https://my-indexer.example/cauldron/pool/active?token=deadbeef');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});