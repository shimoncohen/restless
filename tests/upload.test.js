import { describe, it, expect, vi, afterEach } from 'vitest';

const BASE = 'http://backend:8080/runs/r1/pods/2';
const FILES = { 'summary.json.gz': 'S', 'report.html.gz': 'R', 'samples.min.csv.gz': 'C' };

// Runs docker/upload.js the way k6 does: init code with __ENV and open(), then one iteration. statuses answer the
// requests in order; once used up, every request gets 200.
async function upload({ files = FILES, statuses = [], env = {} } = {}) {
  vi.resetModules();
  const http = await import('./stubs/k6-http.js');
  http.responses.push(...statuses);
  globalThis.__ENV = {
    RESTLESS_RESULTS_DIR: '/results',
    RESTLESS_BACKEND_URL: 'http://backend:8080',
    RESTLESS_RUN_ID: 'r1',
    RESTLESS_UPLOAD_TOKEN: 'tok',
    RESTLESS_EXIT_CODE: '99',
    RESTLESS_UPLOAD_BACKOFF_SEC: '0',
    JOB_COMPLETION_INDEX: '2',
    ...env,
  };
  globalThis.open = (path, mode) => {
    const name = path.replace('/results/', '');
    if ((mode === 'b') === (name === 'summary.json') || !(name in files)) throw new Error(`no such file ${path}`);
    return files[name];
  };
  const script = await import('../docker/upload.js');
  const logs = [];
  for (const method of ['log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation((...args) => logs.push(args.join(' ')));
  let result = 'done';
  try {
    script.default();
  } catch (err) {
    result = err.message;
  }
  const posted = http.calls.filter((c) => c.method === 'POST').map(({ args: [url, body, params] }) => ({ url, body, params }));
  return { result, logs, posted, summary: script.handleSummary(), paths: posted.map((p) => p.url.split('/').pop()) };
}

describe('upload.js', () => {
  afterEach(() => vi.restoreAllMocks());

  it('posts every file with the token, then the exit code', async () => {
    const { result, posted } = await upload();

    expect(result).toBe('done');
    expect(posted.map((p) => [p.url, p.body, p.params.headers['Content-Type']])).toEqual([
      [`${BASE}/artifacts/summary`, 'S', 'application/gzip'],
      [`${BASE}/artifacts/report`, 'R', 'application/gzip'],
      [`${BASE}/artifacts/samples`, 'C', 'application/gzip'],
      [`${BASE}/complete`, '{"exitCode":99}', 'application/json'],
    ]);
    expect(posted.every((p) => p.params.headers.Authorization === 'Bearer tok')).toBe(true);
  });

  describe('memory numbers on complete', () => {
    const completeBody = async (env) => JSON.parse((await upload({ env })).posted.at(-1).body);

    it('sends the peak and the limit when both are set', async () => {
      expect(await completeBody({ RESTLESS_MEMORY_PEAK_BYTES: '3000000000', RESTLESS_MEMORY_LIMIT_BYTES: '536870912' })).toEqual({
        exitCode: 99,
        memoryPeakBytes: 3000000000,
        memoryLimitBytes: 536870912,
      });
    });

    it('sends only the peak when the pod has no limit', async () => {
      expect(await completeBody({ RESTLESS_MEMORY_PEAK_BYTES: '1024' })).toEqual({ exitCode: 99, memoryPeakBytes: 1024 });
    });

    it('sends a zero', async () => {
      expect(await completeBody({ RESTLESS_MEMORY_PEAK_BYTES: '0' })).toEqual({ exitCode: 99, memoryPeakBytes: 0 });
    });

    it.each(['', 'max', '-5', '1.5', '12abc', ' 7'])('leaves out a value that is not a non-negative integer (%j)', async (value) => {
      expect(await completeBody({ RESTLESS_MEMORY_PEAK_BYTES: value, RESTLESS_MEMORY_LIMIT_BYTES: value })).toEqual({ exitCode: 99 });
    });
  });

  describe('vusMax on complete', () => {
    const summaryWith = (metrics) => ({ 'summary.json': JSON.stringify({ metrics }) });
    const completeBody = async (files) => JSON.parse((await upload({ files: { ...FILES, ...files } })).posted.at(-1).body);

    it('sends the highest VU count of the pod summary', async () => {
      expect(await completeBody(summaryWith({ vus_max: { values: { value: 90, min: 0, max: 94 } } }))).toEqual({ exitCode: 99, vusMax: 94 });
    });

    it('sends a zero', async () => {
      expect(await completeBody(summaryWith({ vus_max: { values: { max: 0 } } }))).toEqual({ exitCode: 99, vusMax: 0 });
    });

    it.each([
      ['no summary file', {}],
      ['a summary that is not JSON', { 'summary.json': 'not json' }],
      ['a summary without vus_max', summaryWith({})],
      ['a vus_max that is not an integer', summaryWith({ vus_max: { values: { max: 1.5 } } })],
      ['a negative vus_max', summaryWith({ vus_max: { values: { max: -1 } } })],
    ])('leaves it out for %s', async (_, files) => {
      expect(await completeBody(files)).toEqual({ exitCode: 99 });
    });
  });

  it('uploads only the files it names, not the unpacked sources next to them', async () => {
    const { posted } = await upload({ files: { ...FILES, 'sources.json': '{}' } });

    expect(posted.map((p) => p.url)).toEqual([`${BASE}/artifacts/summary`, `${BASE}/artifacts/report`, `${BASE}/artifacts/samples`, `${BASE}/complete`]);
  });

  it('skips a file the run did not write, such as the report of a short run', async () => {
    const { 'report.html.gz': _, ...rest } = FILES;
    const { result, paths } = await upload({ files: rest });

    expect(result).toBe('done');
    expect(paths).toEqual(['summary', 'samples', 'complete']);
  });

  it('retries a failed request or a server error three times', async () => {
    const { result, paths } = await upload({ statuses: [0, 500, 503] });

    expect(result).toBe('done');
    expect(paths).toEqual(['summary', 'summary', 'summary', 'summary', 'report', 'samples', 'complete']);
  });

  it('still tries the other files and the exit code after one file fails four times, then fails the run of the script', async () => {
    const { result, paths } = await upload({ statuses: [500, 500, 500, 500] });

    expect(result).toBe('aborted: results upload failed');
    expect(paths).toEqual(['summary', 'summary', 'summary', 'summary', 'report', 'samples', 'complete']);
  });

  it('does not retry a refusal, which would not change, and still sends the rest', async () => {
    const { result, paths } = await upload({ statuses: [200, 413] });

    expect(result).toBe('aborted: results upload failed');
    expect(paths).toEqual(['summary', 'report', 'samples', 'complete']);
  });

  it('does not log the token', async () => {
    const { logs } = await upload({ statuses: [401, 401, 401] });

    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('tok');
  });

  it('gives a request 30 s plus 2 s per MB of its body', async () => {
    const mb = (n) => ({ byteLength: n * 1024 * 1024 });
    const { posted } = await upload({ files: { 'summary.json.gz': 'S', 'report.html.gz': mb(10), 'samples.min.csv.gz': mb(2) } });

    expect(posted.map((p) => p.params.timeout)).toEqual([30000, 50000, 34000, 30000]);
  });

  it('skips the remaining files after the overall deadline but still sends the exit code', async () => {
    const { result, paths, logs } = await upload({ env: { RESTLESS_UPLOAD_DEADLINE_SEC: '0' } });

    expect(result).toBe('aborted: results upload failed');
    expect(paths).toEqual(['complete']);
    expect(logs.join('\n')).toContain('deadline');
  });

  describe('part mode', () => {
    const PART = '/results/requests-0003.ndjson.gz';
    const part = (env = {}, extra = {}) => upload({ files: { ...FILES, 'requests-0003.ndjson.gz': 'P' }, env: { RESTLESS_UPLOAD_PART: PART, RESTLESS_UPLOAD_PART_NUMBER: '3', RESTLESS_UPLOAD_PART_LINES: '42', ...env }, ...extra });

    it('posts only that part, with its line count, and no complete', async () => {
      const { result, posted } = await part();

      expect(result).toBe('done');
      expect(posted.map((p) => [p.url, p.body, p.params.headers['Content-Type'], p.params.headers['X-Restless-Lines']])).toEqual([[`${BASE}/artifacts/requests/3`, 'P', 'application/gzip', '42']]);
    });

    it('sends a zero line count, and no header without one', async () => {
      expect((await part({ RESTLESS_UPLOAD_PART_LINES: '0' })).posted[0].params.headers['X-Restless-Lines']).toBe('0');
      expect((await part({ RESTLESS_UPLOAD_PART_LINES: '' })).posted[0].params.headers).not.toHaveProperty('X-Restless-Lines');
    });

    it('sends the truncated count only when given, including a count that is not zero-length', async () => {
      expect((await part({ RESTLESS_UPLOAD_PART_TRUNCATED: '17' })).posted[0].params.headers['X-Restless-Truncated']).toBe('17');
      expect((await part()).posted[0].params.headers).not.toHaveProperty('X-Restless-Truncated');
      expect((await part({ RESTLESS_UPLOAD_PART_TRUNCATED: '' })).posted[0].params.headers).not.toHaveProperty('X-Restless-Truncated');
    });

    it('retries a server error and then gives up with an aborted run', async () => {
      const { result, paths } = await part({}, { statuses: [500, 500, 500, 500] });

      expect(result).toBe('aborted: part upload failed');
      expect(paths).toEqual(['3', '3', '3', '3']);
    });

    it('does not retry a refusal and marks it for the entrypoint through handleSummary', async () => {
      const { result, paths, summary } = await part({}, { statuses: [413] });

      expect(result).toBe('aborted: part upload failed');
      expect(paths).toEqual(['3']);
      expect(summary).toEqual({ '/results/part-refused': '1' });
    });

    it('marks only a 413, not another 4xx, as a refusal of the pod\'s remaining parts', async () => {
      const { result, summary } = await part({}, { statuses: [401] });

      expect(result).toBe('aborted: part upload failed');
      expect(summary).toEqual({});
    });

    it('leaves no marker after a success or a server error', async () => {
      expect((await part()).summary).toEqual({});
      expect((await part({}, { statuses: [500, 500, 500, 500] })).summary).toEqual({});
    });
  });

  describe('steps', () => {
    it('files posts the files and no complete', async () => {
      expect((await upload({ env: { RESTLESS_UPLOAD_STEP: 'files' } })).paths).toEqual(['summary', 'report', 'samples']);
    });

    it('complete posts only complete', async () => {
      expect((await upload({ env: { RESTLESS_UPLOAD_STEP: 'complete' } })).paths).toEqual(['complete']);
    });
  });
});
