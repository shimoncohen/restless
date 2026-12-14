import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ksm,
  labelName,
  matchers,
  matrixPods,
  matrixPoints,
  averageLimitQueries,
  podLimitQueries,
  podUsageQueries,
  PrometheusClient,
  PrometheusError,
  rangeQueries,
  restartsQuery,
  stepFor,
  vectorValue,
} from '@src/results/models/prometheus';

describe('Prometheus queries', () => {
  describe('labelName', () => {
    it('should turn every character outside [a-zA-Z0-9_] into an underscore', () => {
      expect(labelName('app.kubernetes.io/name')).toBe('app_kubernetes_io_name');
      expect(labelName('example.io/part-of')).toBe('example_io_part_of');
      expect(labelName('already_ok9')).toBe('already_ok9');
    });
  });

  describe('matchers', () => {
    it('should match the namespace and each sanitized selector key', () => {
      expect(matchers('team-a', { 'app.kubernetes.io/name': 'orders-api', 'app.kubernetes.io/instance': 'orders' })).toBe(
        'namespace="team-a",app_kubernetes_io_name="orders-api",app_kubernetes_io_instance="orders"'
      );
    });

    it('should escape quotes and backslashes in a value', () => {
      expect(matchers('ns', { a: 'x"y\\z' })).toBe('namespace="ns",a="x\\"y\\\\z"');
    });
  });

  describe('rangeQueries', () => {
    const m = 'namespace="ns",app="a"';
    const queries = rangeQueries(m);

    it("should average, over the pods, each pod's summed CPU rate and memory", () => {
      expect(queries.cpu).toBe('avg(sum by (hostname) (rate(process_cpu_seconds_total{namespace="ns",app="a"}[1m])))');
      expect(queries.memory).toBe('avg(sum by (hostname) (process_resident_memory_bytes{namespace="ns",app="a"}))');
    });

    it('should take the p95 of the summed histogram in milliseconds', () => {
      expect(queries.p95Ms).toBe(
        'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{namespace="ns",app="a"}[1m]))) * 1000'
      );
    });

    it('should count requests from the histogram count', () => {
      expect(queries.rate).toBe('sum(rate(http_request_duration_seconds_count{namespace="ns",app="a"}[1m]))');
    });

    it('should make the 5xx rate zero, not a gap, when the service answered without any 5xx', () => {
      expect(queries.errors5xx).toBe(
        'sum(rate(http_request_duration_seconds_count{namespace="ns",app="a",status_code=~"5.."}[1m])) or (0 * sum(rate(http_request_duration_seconds_count{namespace="ns",app="a"}[1m])))'
      );
    });
  });

  describe('restartsQuery', () => {
    it('should count restarts once per pod and container, for the pods that published metrics in the window', () => {
      const query = restartsQuery('ns', 'namespace="ns",app="a"', 640.2);

      expect(query).toContain(
        'max by (pod, container) ((increase(kube_pod_container_status_restarts_total{exported_namespace="ns"}[641s]) or increase(kube_pod_container_status_restarts_total{namespace="ns",exported_namespace=""}[641s]))'
      );
      expect(query).toContain('count_over_time(process_resident_memory_bytes{namespace="ns",app="a"}[641s])');
      expect(query).toContain('"pod", "$1", "hostname", "(.+)"');
    });
  });

  describe('podUsageQueries', () => {
    it('should give each pod its own CPU rate and memory, keyed by hostname', () => {
      expect(podUsageQueries('namespace="ns"')).toEqual({
        cpu: 'sum by (hostname) (rate(process_cpu_seconds_total{namespace="ns"}[1m]))',
        memory: 'sum by (hostname) (process_resident_memory_bytes{namespace="ns"})',
      });
    });
  });

  describe('podLimitQueries', () => {
    const queries = podLimitQueries('ns', 'namespace="ns",app="a"');
    const limit = (resource: string): string =>
      `(kube_pod_container_resource_limits{exported_namespace="ns",resource="${resource}"} or kube_pod_container_resource_limits{namespace="ns",exported_namespace="",resource="${resource}"})`;
    const info = '(kube_pod_container_info{exported_namespace="ns"} or kube_pod_container_info{namespace="ns",exported_namespace=""})';
    const seen = 'label_replace(process_resident_memory_bytes{namespace="ns",app="a"}, "pod", "$1", "hostname", "(.+)")';

    it.each(['cpu', 'memory'] as const)(
      'should pin the %s per-pod limit query text (its PromQL behaviour is checked with promtool, not here)',
      (resource) => {
        expect(queries[resource]).toBe(
          `sum by (pod) ((max by (pod, container) (${limit(resource)}) and on (pod) ${seen}) unless on (pod) (max by (pod, container) (${info}) unless on (pod, container) ${limit(resource)}))`
        );
      }
    );
  });

  describe('averageLimitQueries', () => {
    it.each(['cpu', 'memory'] as const)('should average the %s pod limits only when every pod that published metrics has one', (resource) => {
      const limit = podLimitQueries('ns', 'namespace="ns",app="a"')[resource];

      expect(averageLimitQueries('ns', 'namespace="ns",app="a"')[resource]).toBe(
        `avg(${limit}) and on () (count(${limit}) == count(count by (hostname) (process_resident_memory_bytes{namespace="ns",app="a"})))`
      );
    });
  });

  describe('ksm', () => {
    it('should match the pod namespace in exported_namespace, or in namespace when the scrape kept it', () => {
      expect(ksm('kube_pod_container_info', 'ns', ',resource="cpu"')).toBe(
        '(kube_pod_container_info{exported_namespace="ns",resource="cpu"} or kube_pod_container_info{namespace="ns",exported_namespace="",resource="cpu"})'
      );
    });
  });

  describe('matrixPods', () => {
    type Reply = Parameters<typeof matrixPods>[0];
    const values: [number, string][] = [
      [1, '2'],
      [2, 'NaN'],
    ];

    it('should return every result series with its hostname or pod label and its finite points', () => {
      const reply: Reply = {
        data: {
          result: [
            { metric: { hostname: 'a-1' }, values },
            { metric: { pod: 'b-1' }, values },
          ],
        },
      };

      expect(matrixPods(reply)).toEqual([
        { pod: 'a-1', points: [[1, 2]] },
        { pod: 'b-1', points: [[1, 2]] },
      ]);
    });

    it('should drop a series without a pod label or without finite points', () => {
      const reply = {
        data: {
          result: [
            { metric: {}, values },
            { metric: { pod: 'c' } as Record<string, string>, values: [[1, 'NaN']] as [number, string][] },
          ],
        },
      };

      expect(matrixPods(reply)).toEqual([]);
    });

    it('should give nothing for an empty reply', () => {
      expect(matrixPods({})).toEqual([]);
    });
  });

  describe('replies', () => {
    it('should keep a range query points as numbers and drop the NaN gaps', () => {
      const reply = {
        data: {
          result: [
            {
              values: [
                [1, '2.5'],
                [2, 'NaN'],
                [3, '4'],
              ] as [number, string][],
            },
          ],
        },
      };

      expect(matrixPoints(reply)).toEqual([
        [1, 2.5],
        [3, 4],
      ]);
    });

    it('should return no points for an empty result', () => {
      expect(matrixPoints({ data: { result: [] } })).toEqual([]);
    });

    it('should read a single value, and nothing for an empty or NaN one', () => {
      expect(vectorValue({ data: { result: [{ value: [1, '7'] }] } })).toBe(7);
      expect(vectorValue({ data: { result: [] } })).toBeUndefined();
      expect(vectorValue({ data: { result: [{ value: [1, 'NaN'] }] } })).toBeUndefined();
    });
  });
});

describe('PrometheusClient', () => {
  let server: Server | undefined;

  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  const serve = async (reply: (url: string, body: string) => [number, unknown]): Promise<PrometheusClient> => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        const [status, json] = reply(req.url ?? '', body);
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    return new PrometheusClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  };

  it('should send the range query as a form and return its points', async () => {
    const seen: string[] = [];
    const client = await serve((url, body) => {
      seen.push(url, body);
      return [200, { status: 'success', data: { resultType: 'matrix', result: [{ metric: {}, values: [[10, '1']] }] } }];
    });

    await expect(client.queryRange('up', 10, 70, 30)).resolves.toEqual([[10, 1]]);
    expect(seen).toEqual(['/api/v1/query_range', 'query=up&start=10&end=70&step=30']);
  });

  it('should return the value of an instant query', async () => {
    const client = await serve(() => [200, { status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [10, '3'] }] } }]);

    await expect(client.queryValue('up', 10)).resolves.toBe(3);
  });

  it('should report only the status of a refused query, not the text Prometheus echoes', async () => {
    const client = await serve(() => [400, { status: 'error', errorType: 'bad_data', error: 'parse error' }]);

    await expect(client.queryValue('up{', 10)).rejects.toThrow(new PrometheusError('Prometheus refused the query: HTTP 400'));
  });

  it('should report the HTTP status when the answer is not Prometheus JSON', async () => {
    server = createServer((_req, res) => res.writeHead(503).end('<html>'));
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const client = new PrometheusClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);

    await expect(client.queryValue('up', 10)).rejects.toThrow('Prometheus refused the query: HTTP 503');
  });

  it('should say Prometheus cannot be reached when nothing listens', async () => {
    const client = new PrometheusClient('http://127.0.0.1:1');

    await expect(client.queryValue('up', 10)).rejects.toThrow(new PrometheusError('cannot reach Prometheus'));
  });

  it('should not put the address it tried into the message', async () => {
    const error = await new PrometheusClient('http://127.0.0.1:1').queryValue('up', 10).then(
      () => new Error('answered'),
      (err: Error) => err
    );

    expect(error.message).toBe('cannot reach Prometheus');
    expect(error.message).not.toMatch(/127\.0\.0\.1|:1\b|ECONNREFUSED/);
  });

  it('should report a body that stalls after the headers as a timeout, not as a refusal', async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":');
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const client = new PrometheusClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 200);

    await expect(client.queryValue('up', 10)).rejects.toThrow(new PrometheusError('Prometheus timed out'));
  });

  it('should refuse an answer over the size bound', async () => {
    const client = await serve(() => [200, { status: 'success', data: { resultType: 'vector', result: [], padding: 'x'.repeat(5_100_000) } }]);

    await expect(client.queryValue('up', 10)).rejects.toThrow(new PrometheusError('Prometheus answer is too large'));
  });
});

describe('stepFor', () => {
  it.each([
    [600, 30],
    [329_940, 30],
    [329_971, 60],
    [10 * 86_400, 90],
  ])('should step a %s s window by %s s so the series stays under 11000 points', (windowSec, step) => {
    expect(stepFor(windowSec)).toBe(step);
    expect(windowSec / step).toBeLessThanOrEqual(11_000);
  });
});
