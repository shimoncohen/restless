interface SeriesValues {
  requests: number;
  rate: number;
  failed: number;
  p95Ms: number | null;
  p99Ms: number | null;
  checksRate: number | null;
}

interface PodWindow {
  /** The window's end, in epoch milliseconds. */
  at: number;
  periodMs: number;
  run: SeriesValues;
  items: Map<number, SeriesValues>;
}

type StreamEvent = { kind: 'window'; window: PodWindow } | { kind: 'stop' };

type Aggregates = Record<string, string[] | undefined>;
type Values = number[] | undefined;

const ITEM_METRIC = /^item(\d+)_(requests|failed|checks|duration)$/;
const TIME_METRIC = 'time';

class DashboardDecoder {
  private pending = '';
  private periodMs: number | undefined;
  private aggregates: Aggregates = {};
  // The dashboard sends the values of a snapshot in alphabetical order of the metric names, whenever they appeared.
  private names: string[] = [];

  public push(chunk: string): StreamEvent[] {
    this.pending += chunk;
    const blocks = this.pending.split('\n\n');
    this.pending = blocks.pop() ?? '';
    return blocks.flatMap((block) => this.decode(block));
  }

  private decode(block: string): StreamEvent[] {
    let name: string | undefined;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) name = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) data.push(line.slice('data:'.length).trimStart());
    }
    if (name === undefined) return [];
    if (name === 'stop') return [{ kind: 'stop' }];
    if (data.length === 0) return [];
    const payload: unknown = JSON.parse(data.join('\n'));
    if (name === 'param') this.readParam(payload as { period: number; aggregates: Aggregates });
    else if (name === 'metric') this.names = [...new Set([...this.names, ...Object.keys(payload as object)])].sort();
    else if (name === 'snapshot') return this.readSnapshot(payload as Values[]);
    return [];
  }

  private readParam({ period, aggregates }: { period: number; aggregates: Aggregates }): void {
    this.periodMs = period;
    this.aggregates = aggregates;
  }

  private readSnapshot(values: Values[]): StreamEvent[] {
    const { periodMs } = this;
    const at = values[this.names.indexOf(TIME_METRIC)]?.[0];
    if (periodMs === undefined || at === undefined || values.length !== this.names.length) return [];
    const byName = new Map(this.names.map((n, i) => [n, values[i]]));
    const series = (reqs: string, failed: string, duration: string, checks: string): SeriesValues => {
      const requests = this.stat(byName.get(reqs), 'counter', 'count') ?? 0;
      const failedRate = this.stat(byName.get(failed), 'rate', 'rate') ?? 0;
      return {
        requests,
        rate: this.stat(byName.get(reqs), 'counter', 'rate') ?? 0,
        failed: Math.round(failedRate * requests),
        p95Ms: this.stat(byName.get(duration), 'trend', 'p(95)') ?? null,
        p99Ms: this.stat(byName.get(duration), 'trend', 'p(99)') ?? null,
        checksRate: this.stat(byName.get(checks), 'rate', 'rate') ?? null,
      };
    };
    const items = new Map<number, SeriesValues>();
    for (const metric of this.names) {
      const index = ITEM_METRIC.exec(metric)?.[1];
      if (index === undefined || items.has(Number(index))) continue;
      const key = `item${index}`;
      items.set(Number(index), series(`${key}_requests`, `${key}_failed`, `${key}_duration`, `${key}_checks`));
    }
    const run = series('load_requests', 'load_failed', 'load_duration', 'load_checks');
    return [{ kind: 'window', window: { at, periodMs, run, items } }];
  }

  private stat(values: Values, type: string, aggregate: string): number | undefined {
    const index = this.aggregates[type]?.indexOf(aggregate);
    return index === undefined || index < 0 ? undefined : values?.[index];
  }
}

export { DashboardDecoder };
export type { PodWindow, SeriesValues, StreamEvent };
