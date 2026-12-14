import { pipeline, Transform } from 'node:stream';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import type { Goals, GoalStats, GoalVerdict } from '@src/scenarios/scenarioSource';

const BUCKET_MS = 5000;
const MS_PER_SEC = 1000;
const BUCKET_SEC = BUCKET_MS / MS_PER_SEC;
// Must match ERROR_METRIC in scenarios/_lib/options.js.
const VERDICT_METRIC = 'restless_request_errors';
const ITEM_TAG = /^item(\d+)$/;
const COLUMNS = ['metric_name', 'timestamp', 'metric_value', 'expected_response', 'scenario'] as const;
const PERCENTILES = { p50Ms: 0.5, p90Ms: 0.9, p95Ms: 0.95, p99Ms: 0.99 };
const DECIMALS = 3;
const MIN_WINDOW_REQUESTS = 2;
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB;
// The spec's largest run is about 7.2M requests at about 150 bytes a row, 1.1 GB; this doubles that for room.
const MAX_DECOMPRESSED_MB = 2048;
const MAX_LINE_KB = 64;
const MAX_DECOMPRESSED_BYTES = MAX_DECOMPRESSED_MB * BYTES_PER_MB;
const MAX_LINE_BYTES = MAX_LINE_KB * BYTES_PER_KB;
const NEWLINE = 10;
const PARITY = 2;
const NOT_FOUND = -1;

interface SampleLimits {
  maxBytes: number;
  maxLineBytes: number;
}

interface Bucket {
  durations: number[];
  errors: number;
  checks: number;
  checkPasses: number;
  verdicts: number;
  verdictErrors: number;
  dropped: number;
  firstMs: number;
  lastMs: number;
}

interface ItemSamples {
  buckets: Map<number, Bucket>;
  firstMs: number;
  lastMs: number;
}

/** By item index. Holds every request's duration: about 8 bytes per request, plus 8 more while one item is sorted. */
type Samples = Map<number, ItemSamples>;

interface Stats extends GoalStats {
  requests: number;
  errors: number;
  p50Ms: number | null;
  p90Ms: number | null;
  maxMs: number | null;
  droppedIterations: number;
}

interface ResultRow extends Stats {
  item: number | null;
  breakpointRate: number | null;
  goals: GoalVerdict[];
}

interface TimeseriesRow {
  item: number | null;
  bucket: Date;
  rate: number;
  errors: number;
  p95Ms: number | null;
}

interface JudgedItem {
  profile: string;
  goals: Goals;
  /** The rate the backend stopped a multi-pod run at, from the merged live numbers its reason names. */
  stoppedAtRate?: number | null;
}

type Judge = (goals: Goals, stats: GoalStats) => GoalVerdict[];

interface MergedRun {
  results: ResultRow[];
  timeseries: TimeseriesRow[];
  passed: boolean;
  failures: string[];
}

const emptyBucket = (): Bucket => ({
  durations: [],
  errors: 0,
  checks: 0,
  checkPasses: 0,
  verdicts: 0,
  verdictErrors: 0,
  dropped: 0,
  firstMs: Infinity,
  lastMs: -Infinity,
});

/** k6 quotes a field only when it holds a comma, quote or line break, and doubles quotes inside it. */
function splitQuoted(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (quoted && c === '"' && line.charAt(i + 1) === '"') {
      field += c;
      i++;
    } else if (c === '"') {
      quoted = !quoted;
    } else if (c === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  fields.push(field);
  return fields;
}

function columnIndexes(header: string[]): Record<(typeof COLUMNS)[number], number> {
  const missing = COLUMNS.filter((name) => !header.includes(name));
  if (missing.length > 0) throw new Error(`samples lack the columns ${missing.join(', ')}`);
  return Object.fromEntries(COLUMNS.map((name) => [name, header.indexOf(name)])) as Record<(typeof COLUMNS)[number], number>;
}

const toNumber = (field: string | undefined): number => (field === undefined || field === '' ? NaN : Number(field));

function itemOf(samples: Samples, item: number): ItemSamples {
  let entry = samples.get(item);
  if (!entry) {
    entry = { buckets: new Map(), firstMs: Infinity, lastMs: -Infinity };
    samples.set(item, entry);
  }
  return entry;
}

function bucketOf(entry: ItemSamples, ms: number): Bucket {
  const key = Math.floor(ms / BUCKET_MS) * BUCKET_MS;
  let bucket = entry.buckets.get(key);
  if (!bucket) {
    bucket = emptyBucket();
    entry.buckets.set(key, bucket);
  }
  return bucket;
}

/** Passes bytes through, failing once the total or one line grows past its cap, so a gzip bomb cannot exhaust memory. */
function limitSize({ maxBytes, maxLineBytes }: SampleLimits): Transform {
  let total = 0;
  let line = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done): void {
      total += chunk.length;
      if (total > maxBytes) return done(new Error(`samples file is larger than ${maxBytes / BYTES_PER_MB} MB once decompressed`));
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== NOT_FOUND; end = chunk.indexOf(NEWLINE, start)) {
        if (line + end - start > maxLineBytes) break;
        line = 0;
        start = end + 1;
      }
      line += chunk.length - start;
      if (line > maxLineBytes) return done(new Error(`samples file has a line longer than ${maxLineBytes / BYTES_PER_KB} KB`));
      done(null, chunk);
    },
  });
}

/** Rows of setup, teardown and other scenarios are skipped. */
async function addSamples(
  gzip: Uint8Array,
  samples: Samples,
  limits: SampleLimits = { maxBytes: MAX_DECOMPRESSED_BYTES, maxLineBytes: MAX_LINE_BYTES }
): Promise<void> {
  const gunzip = createGunzip();
  const input = limitSize(limits);
  pipeline(gunzip, input, () => undefined);
  gunzip.end(gzip);
  let col: Record<(typeof COLUMNS)[number], number> | undefined;
  let pending = '';
  for await (const physical of createInterface({ input, crlfDelay: Infinity })) {
    const line = pending === '' ? physical : `${pending}\n${physical}`;
    // An odd number of quotes means a quoted field runs on to the next line, which readline has split off.
    if (line.split('"').length % PARITY === 0) {
      if (line.length > limits.maxLineBytes) throw new Error(`samples file has a line longer than ${limits.maxLineBytes / BYTES_PER_KB} KB`);
      pending = line;
      continue;
    }
    pending = '';
    if (line === '') continue;
    const fields = line.includes('"') ? splitQuoted(line) : line.split(',');
    if (!col) {
      col = columnIndexes(fields);
      continue;
    }
    const item = ITEM_TAG.exec(fields[col.scenario] ?? '')?.[1];
    if (item === undefined) continue;
    const metric = fields[col.metric_name];
    const value = toNumber(fields[col.metric_value]);
    const ms = toNumber(fields[col.timestamp]);
    if (!Number.isFinite(value) || !Number.isFinite(ms)) continue;
    const entry = itemOf(samples, Number(item));
    if (metric === 'http_req_duration') {
      const bucket = bucketOf(entry, ms);
      bucket.durations.push(value);
      bucket.firstMs = Math.min(bucket.firstMs, ms);
      bucket.lastMs = Math.max(bucket.lastMs, ms);
      if (fields[col.expected_response] !== 'true') bucket.errors++;
      entry.firstMs = Math.min(entry.firstMs, ms);
      entry.lastMs = Math.max(entry.lastMs, ms);
    } else if (metric === 'checks') {
      const bucket = bucketOf(entry, ms);
      bucket.checks++;
      if (value > 0) bucket.checkPasses++;
    } else if (metric === VERDICT_METRIC) {
      const bucket = bucketOf(entry, ms);
      bucket.verdicts++;
      if (value > 0) bucket.verdictErrors++;
    } else if (metric === 'dropped_iterations') {
      bucketOf(entry, ms).dropped += value;
    }
  }
  if (!col) throw new Error('samples have no header');
}

/** k6's method: linear interpolation between the two nearest ranks. */
function percentile(sorted: Float64Array, p: number): number {
  const rank = p * (sorted.length - 1);
  const low = sorted[Math.floor(rank)] ?? 0;
  const high = sorted[Math.ceil(rank)] ?? 0;
  return low + (high - low) * (rank - Math.floor(rank));
}

function statsOf(buckets: Bucket[], achievedRate: (requests: number) => number | null): Stats {
  const requests = buckets.reduce((n, b) => n + b.durations.length, 0);
  const sorted = new Float64Array(requests);
  let at = 0;
  for (const b of buckets) {
    sorted.set(b.durations, at);
    at += b.durations.length;
  }
  sorted.sort();
  // A sampler item's errors are its scenario's own verdicts; a bucket with none counts by status.
  const errors = buckets.reduce((n, b) => n + (b.verdicts > 0 ? b.verdictErrors : b.errors), 0);
  const checks = buckets.reduce((n, b) => n + b.checks, 0);
  const pick = (p: number): number | null => (requests === 0 ? null : percentile(sorted, p));
  return {
    requests,
    errors,
    errorRate: requests === 0 ? null : errors / requests,
    achievedRate: achievedRate(requests),
    p50Ms: pick(PERCENTILES.p50Ms),
    p90Ms: pick(PERCENTILES.p90Ms),
    p95Ms: pick(PERCENTILES.p95Ms),
    p99Ms: pick(PERCENTILES.p99Ms),
    maxMs: requests === 0 ? null : (sorted[requests - 1] ?? null),
    checksRate: checks === 0 ? null : buckets.reduce((n, b) => n + b.checkPasses, 0) / checks,
    droppedIterations: buckets.reduce((n, b) => n + b.dropped, 0),
  };
}

// The rate over the item's own active window, from its first to its last request: n requests span n - 1 gaps.
const windowRate =
  (firstMs: number, lastMs: number) =>
  (requests: number): number | null =>
    requests < MIN_WINDOW_REQUESTS || lastMs <= firstMs ? null : (requests - 1) / ((lastMs - firstMs) / MS_PER_SEC);

const bucketRate = (requests: number): number => requests / BUCKET_SEC;

/**
 * The rate of the first bucket, wholly after the abort delay, whose own numbers break a goal. A bucket's rate is taken over
 * its own first-to-last request span (at least a second), so a partial bucket is not diluted, and a bucket too thin to judge is skipped.
 */
function breakpointRate(entry: ItemSamples, goals: Goals, judge: Judge, abortDelaySec: number): number | null {
  const from = entry.firstMs + abortDelaySec * MS_PER_SEC;
  for (const [, bucket] of [...entry.buckets].sort(([a], [b]) => a - b)) {
    if (bucket.firstMs < from) continue;
    const stats = statsOf([bucket], windowRate(bucket.firstMs, Math.max(bucket.lastMs, bucket.firstMs + MS_PER_SEC)));
    if (stats.achievedRate === null) continue;
    if (judge(goals, stats).some((verdict) => !verdict.ok)) return stats.achievedRate;
  }
  return null;
}

function series(item: number | null, buckets: Map<number, Bucket[]>): TimeseriesRow[] {
  return [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([key, parts]) => {
      const stats = statsOf(parts, bucketRate);
      return { item, bucket: new Date(key), rate: stats.achievedRate ?? 0, errors: stats.errors, p95Ms: stats.p95Ms };
    });
}

const describeFailures = (where: string, verdicts: GoalVerdict[]): string[] =>
  verdicts.filter((v) => !v.ok).map((v) => `${where} ${v.goal} was ${Number(v.actual?.toFixed(DECIMALS))}, goal ${v.target}`);

function mergeRun(samples: Samples, items: JudgedItem[], overall: Goals | undefined, judge: Judge, abortDelaySec: number): MergedRun {
  const results: ResultRow[] = [];
  const timeseries: TimeseriesRow[] = [];
  const failures: string[] = [];
  const allBuckets = new Map<number, Bucket[]>();
  let firstMs = Infinity;
  let lastMs = -Infinity;

  items.forEach((item, index) => {
    const entry = samples.get(index) ?? { buckets: new Map<number, Bucket>(), firstMs: Infinity, lastMs: -Infinity };
    const stats = statsOf([...entry.buckets.values()], windowRate(entry.firstMs, entry.lastMs));
    // The judge passes a goal with no data; one request gives no rate, so a minRate goal must not pass on it.
    const unmeasured = (v: GoalVerdict): boolean => stats.requests === 1 && v.goal === 'minRate' && v.actual === null;
    const goals = judge(item.goals, stats).map((v) => (unmeasured(v) ? { ...v, ok: false } : v));
    const breakpoint = item.profile === 'breakpoint' ? (item.stoppedAtRate ?? breakpointRate(entry, item.goals, judge, abortDelaySec)) : null;
    results.push({ item: index, ...stats, breakpointRate: breakpoint, goals });
    if (stats.requests === 0) failures.push(`item ${index} produced no requests`);
    failures.push(
      ...describeFailures(
        `item ${index}`,
        goals.filter((v) => !unmeasured(v))
      ),
      ...goals.filter(unmeasured).map((v) => `item ${index} minRate ${v.target} could not be measured from one request`)
    );
    timeseries.push(...series(index, new Map([...entry.buckets].map(([key, bucket]) => [key, [bucket]]))));
    for (const [key, bucket] of entry.buckets) allBuckets.set(key, [...(allBuckets.get(key) ?? []), bucket]);
    firstMs = Math.min(firstMs, entry.firstMs);
    lastMs = Math.max(lastMs, entry.lastMs);
  });

  const stats = statsOf([...allBuckets.values()].flat(), windowRate(firstMs, lastMs));
  const goals = judge(overall ?? {}, stats);
  results.push({ item: null, ...stats, breakpointRate: null, goals });
  failures.push(...describeFailures('overall', goals));
  timeseries.push(...series(null, allBuckets));
  return { results, timeseries, passed: failures.length === 0, failures };
}

const KINDS = ['valid', 'explore', 'miss'] as const;
type Kind = (typeof KINDS)[number];

interface SamplerRow {
  item: number;
  discovery: { probes: number; valid: number; misses: number; errors: number; sourceItems?: Record<string, { items: number; dropped: number }> };
  requested: Record<Kind, number>;
  achieved: Record<Kind, number>;
  counts: Record<Kind, number>;
}

interface PodSummary {
  restless?: { samplers?: Record<string, Partial<Omit<SamplerRow, 'item'>>> };
}

const PERCENT = 100;
const PERCENT_DECIMALS = 10;

/** Request counts add up over the pods; discovery and the requested mix are shared setup data, so the first pod's stand for all. */
function mergeSamplers(summaries: PodSummary[]): SamplerRow[] {
  const rows = new Map<number, SamplerRow>();
  for (const summary of summaries) {
    for (const [key, sampler] of Object.entries(summary.restless?.samplers ?? {})) {
      const item = ITEM_TAG.exec(key)?.[1];
      if (item === undefined || !sampler.discovery || !sampler.requested) continue;
      const row = rows.get(Number(item)) ?? {
        item: Number(item),
        discovery: sampler.discovery,
        requested: sampler.requested,
        achieved: { valid: 0, explore: 0, miss: 0 },
        counts: { valid: 0, explore: 0, miss: 0 },
      };
      for (const kind of KINDS) row.counts[kind] += sampler.counts?.[kind] ?? 0;
      rows.set(row.item, row);
    }
  }
  for (const row of rows.values()) {
    const total = KINDS.reduce((sum, kind) => sum + row.counts[kind], 0);
    for (const kind of KINDS)
      row.achieved[kind] = total === 0 ? 0 : Math.round((row.counts[kind] / total) * PERCENT * PERCENT_DECIMALS) / PERCENT_DECIMALS;
  }
  return [...rows.values()].sort((a, b) => a.item - b.item);
}

export { addSamples, mergeRun, mergeSamplers };
export type { SamplerRow, PodSummary, Samples, ResultRow, TimeseriesRow, JudgedItem, MergedRun };
