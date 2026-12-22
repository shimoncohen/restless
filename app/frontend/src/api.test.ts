import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi } from './api';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

describe('api', () => {
  it('should throw the API message with the status on a refusal', async () => {
    const api = createApi(vi.fn(() => Promise.resolve(json(400, { message: 'rate 1000 is over the cap of 100' }))));

    await expect(api.getRun('x')).rejects.toMatchObject({ status: 400, message: 'rate 1000 is over the cap of 100' });
    await expect(api.getRun('x')).rejects.toBeInstanceOf(ApiError);
  });

  it('should fall back to a status message when the error has no JSON body', async () => {
    const api = createApi(vi.fn(() => Promise.resolve(new Response('', { status: 502 }))));

    await expect(api.stopRun('x')).rejects.toThrow('status 502');
  });

  it('should send a DELETE for an API, encoding its environment and name, and accept the empty answer', async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(new Response(null, { status: 204 })));

    await expect(createApi(fetchFn).deleteApi('dev', 'my api')).resolves.toBeUndefined();

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/environments/dev/apis/my%20api');
    expect(fetchFn.mock.calls[0]?.[1]?.method).toBe('DELETE');
  });

  it('should skip empty filters when listing runs', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(json(200, { items: [], total: 0 })));

    await createApi(fetchFn).listRuns({ environment: 'local', state: '', limit: 20, offset: 0 });

    expect(fetchFn).toHaveBeenCalledWith('/runs?environment=local&limit=20&offset=0', undefined);
  });

  it('should send the cleanup filter when listing runs', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(json(200, { items: [], total: 0 })));

    await createApi(fetchFn).listRuns({ cleanup: 'problem', limit: 20, offset: 0 });

    expect(fetchFn).toHaveBeenCalledWith('/runs?cleanup=problem&limit=20&offset=0', undefined);
  });

  it('should send the restart rates and only a non-empty confirmation', async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(json(201, {})));
    const api = createApi(fetchFn);

    await api.restartRun('r1', [5, 6]);
    await api.restartRun('r1', [5], 'prod');

    expect(JSON.parse(fetchFn.mock.calls[0]?.[1]?.body as string)).toEqual({ rates: [5, 6] });
    expect(JSON.parse(fetchFn.mock.calls[1]?.[1]?.body as string)).toEqual({ rates: [5], confirmEnvironment: 'prod' });
  });

  it('should post a service metrics retry for the run and return the metrics', async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(json(200, [{ target: 't', status: 'ok' }])));

    await expect(createApi(fetchFn).retryServiceMetrics('r1')).resolves.toEqual([{ target: 't', status: 'ok' }]);

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/runs/r1/service-metrics/retry');
    expect(fetchFn.mock.calls[0]?.[1]?.method).toBe('POST');
  });

  it('should address the catalog by environment and API name, and post a scan and a new API', async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(json(200, [])));
    const api = createApi(fetchFn);

    await api.listApis('dev');
    await api.getApi('dev', 'orders-api');
    await api.scan('dev');
    await api.addApi('dev', { name: 'x', baseUrl: 'http://x.test' });

    expect(fetchFn.mock.calls.map((call) => [call[0], call[1]?.method ?? 'GET'])).toEqual([
      ['/environments/dev/apis', 'GET'],
      ['/environments/dev/apis/orders-api', 'GET'],
      ['/environments/dev/scan', 'POST'],
      ['/environments/dev/apis', 'POST'],
    ]);
    expect(JSON.parse(fetchFn.mock.calls[3]?.[1]?.body as string)).toEqual({ name: 'x', baseUrl: 'http://x.test' });
  });

  it('should read every page of the time series and join the points of an item', async () => {
    const point = (t: string): object => ({ t, rate: 1, errors: 0, p95Ms: 1 });
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(json(200, { bucketSec: 5, total: 3, series: [{ item: 0, points: [point('a'), point('b')] }] }))
      .mockResolvedValueOnce(json(200, { bucketSec: 5, total: 3, series: [{ item: 0, points: [point('c')] }] }));

    const result = await createApi(fetchFn).timeseries('r1');

    expect(fetchFn.mock.calls.map((call) => call[0])).toEqual(['/runs/r1/timeseries?limit=20000&offset=0', '/runs/r1/timeseries?limit=20000&offset=2']);
    expect(result.series).toHaveLength(1);
    expect(result.series[0]?.points.map((p) => p.t)).toEqual(['a', 'b', 'c']);
  });

  it('should stop on an empty page', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(json(200, { bucketSec: 5, total: 0, series: [] })));

    await createApi(fetchFn).timeseries('r1');

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('should list the items of a source with the target in the query, encoding every part', async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(json(200, [{ id: 'a', label: 'A' }])));

    await expect(createApi(fetchFn).sourceItems('dev', 'deliveries', 'zones', 'http://catalog.test:8080/x')).resolves.toEqual([{ id: 'a', label: 'A' }]);

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/environments/dev/scenarios/deliveries/sources/zones?target=http%3A%2F%2Fcatalog.test%3A8080%2Fx');
  });

  it("should read a scenario's targets, encoding the environment and the scenario", async () => {
    const fetchFn = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(json(200, { targets: { gateway: ['http://gw.test'] }, errors: [] })));

    await expect(createApi(fetchFn).scenarioTargets('my env', 'gateway-items')).resolves.toEqual({ targets: { gateway: ['http://gw.test'] }, errors: [] });

    expect(fetchFn.mock.calls[0]?.[0]).toBe('/environments/my%20env/scenarios/gateway-items/targets');
  });

  it('should throw the reason when a source cannot be listed', async () => {
    const api = createApi(vi.fn(() => Promise.resolve(json(502, { message: 'source "zones" cannot be read: no answer within 10000 ms' }))));

    await expect(api.sourceItems('dev', 'deliveries', 'zones', 'http://x')).rejects.toMatchObject({ status: 502, message: expect.stringContaining('no answer within 10000 ms') });
  });
});
