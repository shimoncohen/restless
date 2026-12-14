// Stands in for a target Service and its environment's Prometheus in the e2e: one process, so the run's
// target is a Service the scan finds, and the metrics queries about it get recorded real answers.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const dir = process.env.STUB_DIR ?? '/stub';
const read = (name) => readFileSync(`${dir}/${name}`, 'utf8');
const empty = JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } });
// The restarts and limit queries also read process_resident_memory_bytes, and the 5xx query also reads the count, so order matters.
// The stub's pod has no limit and the e2e does not check per-pod series, so those queries get an empty answer.
const kinds = [
  [/kube_pod_container_status_restarts_total/, 'restarts'],
  [/kube_pod_container_resource_limits/, 'limits'],
  [/^sum by \(hostname\)/, 'pods'],
  [/histogram_quantile/, 'p95Ms'],
  [/status_code=~/, 'errors5xx'],
  [/process_cpu_seconds_total/, 'cpu'],
  [/process_resident_memory_bytes/, 'memory'],
  [/http_request_duration_seconds_count/, 'rate'],
];
// What the backend must have derived from the Service: its namespace and each selector key, sanitized.
const expected = ['namespace="restless-metrics"', 'app_kubernetes_io_name="metrics-stub"', 'app_kubernetes_io_instance="e2e"'];
let down = true;

const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);

createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const { pathname } = new URL(req.url, 'http://stub');
    if (pathname === '/__mode') {
      down = body === 'down';
      return json(res, 200, JSON.stringify({ down }));
    }
    if (pathname.startsWith('/api/v1/')) {
      if (down) return json(res, 503, 'unavailable');
      const query = new URLSearchParams(body).get('query') ?? '';
      const kind = kinds.find(([pattern]) => pattern.test(query))?.[1];
      console.log(`query ${kind ?? 'unknown'}: ${query}`);
      return json(res, 200, kind && kind !== 'limits' && kind !== 'pods' && expected.every((m) => query.includes(m)) ? read(`${kind}.json`) : empty);
    }
    if (pathname === '/docs/api.json') return json(res, 200, read('spec.json'));
    if (pathname === '/uuid') return json(res, 200, JSON.stringify({ uuid: '00000000-0000-4000-8000-000000000000' }));
    return json(res, 200, '{}');
  });
}).listen(8080);
