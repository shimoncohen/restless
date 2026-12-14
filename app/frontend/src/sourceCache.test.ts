import { describe, expect, it, vi } from 'vitest';
import { sourceItemsCache } from './sourceCache';

describe('sourceItemsCache', () => {
  it('should ask once for the same source and target, however many fields read it', async () => {
    const load = vi.fn().mockResolvedValue([{ id: 'a', label: 'A' }]);
    const cached = sourceItemsCache(load);

    const [first, second] = await Promise.all([cached('dev', 's', 'products', 'http://x'), cached('dev', 's', 'products', 'http://x')]);

    expect(first).toBe(second);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another target', ['dev', 's', 'products', 'http://y']],
    ['another source', ['dev', 's', 'zones', 'http://x']],
    ['another scenario', ['dev', 't', 'products', 'http://x']],
    ['another environment', ['qa', 's', 'products', 'http://x']],
  ] as const)('should ask again for %s', async (_, args) => {
    const load = vi.fn().mockResolvedValue([]);
    const cached = sourceItemsCache(load);

    await cached('dev', 's', 'products', 'http://x');
    await cached(args[0], args[1], args[2], args[3]);

    expect(load).toHaveBeenCalledTimes(2);
  });

  it('should forget a failed answer so the next try asks again', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
    const cached = sourceItemsCache(load);

    await expect(cached('dev', 's', 'products', 'http://x')).rejects.toThrow('down');
    await cached('dev', 's', 'products', 'http://x');

    expect(load).toHaveBeenCalledTimes(2);
  });
});
