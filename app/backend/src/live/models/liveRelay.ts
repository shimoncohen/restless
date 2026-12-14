import type { Logger } from 'pino';
import { inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { DashboardDecoder, type PodWindow } from './dashboardStream';
import { mergeWindows, type LiveWindow } from './mergeWindows';

const K6_DASHBOARD_PORT = 5665;
const RETRY_MS = 5000;
const IDLE_MS = 10_000;
// A pod that is slower than this to report a window is left out of that window.
const STRAGGLER_MS = 3000;
const FLUSH_INTERVAL_MS = 1000;
const KEEP_AFTER_END_MS = 600_000;

type LiveMessage = { type: 'window'; window: LiveWindow } | { type: 'status'; pod: number; message: string | null } | { type: 'end' };
type Listener = (message: LiveMessage) => void;
type RunListener = (runId: string, message: LiveMessage) => void;
type StreamOpener = (url: string, signal: AbortSignal) => AsyncIterable<string>;

interface LivePod {
  index: number;
  ip: string;
}

interface PodConnection {
  ip: string;
  abort: AbortController;
  /** The last window taken from this pod; a reconnect replays the pod's whole history, which is skipped up to here. */
  lastAt: number;
  lastKey: number | undefined;
  /** No stream is open: the pod sent its stop event or was missing from the running pods. */
  stopped: boolean;
  /** The pod sent its stop event, so it has nothing more to say. */
  finished: boolean;
  status: string | null;
}

interface Bucket {
  firstSeen: number;
  periodMs: number;
  pods: Map<number, PodWindow>;
}

interface RunLive {
  runId: string;
  windows: LiveWindow[];
  pods: Map<number, PodConnection>;
  buckets: Map<number, Bucket>;
  emittedUpTo: number;
  listeners: Set<Listener>;
  ended: boolean;
  flushTimer: NodeJS.Timeout | undefined;
}

async function* fetchStream(url: string, signal: AbortSignal): AsyncGenerator<string> {
  const res = await fetch(url, { signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok || res.body === null) throw new Error(`the dashboard answered ${res.status}`);
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) yield decoder.decode(chunk, { stream: true });
}

const aborted = (pod: PodConnection): boolean => pod.abort.signal.aborted;

const reasonOf = (err: unknown): string => {
  const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
  return cause?.code ?? (err instanceof Error ? err.message : String(err));
};

@injectable()
class LiveRelay {
  public opener: StreamOpener = fetchStream;

  private readonly runListeners = new Set<RunListener>();
  private readonly runs = new Map<string, RunLive>();
  private readonly dropTimers = new Map<string, NodeJS.Timeout>();

  public constructor(@inject(SERVICES.LOGGER) private readonly logger: Logger) {}

  public track(runId: string, pods: LivePod[]): void {
    const run = this.ensure(runId);
    if (run.ended) return;
    for (const { index, ip } of pods) {
      const known = run.pods.get(index);
      if (known === undefined) this.connect(runId, run, index, ip, -Infinity);
      else if (known.stopped && !known.finished) this.connect(runId, run, index, ip, known.lastAt, known.lastKey);
    }
    // A pod that is no longer running has no stream to retry.
    for (const [index, pod] of run.pods) {
      if (!pods.some((p) => p.index === index) && !pod.stopped) this.stopPod(run, index, pod);
    }
  }

  public sync(activeIds: Set<string>): void {
    for (const [runId, run] of this.runs) {
      if (!run.ended && !activeIds.has(runId)) this.finish(runId);
    }
  }

  public finish(runId: string): void {
    const run = this.runs.get(runId);
    if (run === undefined || run.ended) return;
    this.flush(run, true);
    run.ended = true;
    clearInterval(run.flushTimer);
    for (const pod of run.pods.values()) pod.abort.abort();
    this.emit(run, { type: 'end' });
    const timer = setTimeout(() => {
      this.runs.delete(runId);
      this.dropTimers.delete(runId);
    }, KEEP_AFTER_END_MS);
    timer.unref();
    this.dropTimers.set(runId, timer);
  }

  public snapshot(runId: string): { windows: LiveWindow[]; statuses: Map<number, string>; ended: boolean } {
    const run = this.runs.get(runId);
    const statuses = new Map<number, string>();
    for (const [index, pod] of run?.pods ?? []) {
      if (pod.status !== null) statuses.set(index, pod.status);
    }
    return { windows: [...(run?.windows ?? [])], statuses, ended: run?.ended ?? false };
  }

  public subscribe(runId: string, listener: Listener): () => void {
    const run = this.ensure(runId);
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  public listen(listener: RunListener): () => void {
    this.runListeners.add(listener);
    return () => this.runListeners.delete(listener);
  }

  public close(): void {
    for (const [runId, run] of this.runs) {
      clearInterval(run.flushTimer);
      for (const pod of run.pods.values()) pod.abort.abort();
      clearTimeout(this.dropTimers.get(runId));
    }
    this.runs.clear();
  }

  private ensure(runId: string): RunLive {
    let run = this.runs.get(runId);
    if (run === undefined) {
      run = {
        runId,
        windows: [],
        pods: new Map(),
        buckets: new Map(),
        emittedUpTo: -Infinity,
        listeners: new Set(),
        ended: false,
        flushTimer: undefined,
      };
      const created = run;
      run.flushTimer = setInterval(() => this.flush(created, false), FLUSH_INTERVAL_MS);
      run.flushTimer.unref();
      this.runs.set(runId, run);
    }
    return run;
  }

  private connect(runId: string, run: RunLive, index: number, ip: string, lastAt: number, lastKey?: number): void {
    const pod: PodConnection = { ip, abort: new AbortController(), lastAt, lastKey, stopped: false, finished: false, status: null };
    run.pods.set(index, pod);
    void this.read(runId, run, index, pod);
  }

  private async read(runId: string, run: RunLive, index: number, pod: PodConnection): Promise<void> {
    const url = `http://${pod.ip}:${K6_DASHBOARD_PORT}/events`;
    while (!aborted(pod)) {
      try {
        if (await this.readOnce(run, index, pod, url)) return;
        this.setStatus(run, index, pod, 'the stream closed');
      } catch (err) {
        if (aborted(pod)) return;
        this.setStatus(run, index, pod, reasonOf(err));
        this.logger.debug({ msg: 'live stream failed; retrying', runId, pod: index, err });
      }
      await this.sleep(RETRY_MS, pod.abort.signal);
    }
  }

  /** True when the pod sent its stop event. */
  private async readOnce(run: RunLive, index: number, pod: PodConnection, url: string): Promise<boolean> {
    const decoder = new DashboardDecoder();
    const idle = new AbortController();
    let silent: (err: Error) => void = () => undefined;
    const silence = new Promise<never>((_, reject) => (silent = reject));
    silence.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        idle.abort();
        silent(new Error('no data for 10 seconds'));
      }, IDLE_MS);
    };
    const iterator = this.opener(url, AbortSignal.any([pod.abort.signal, idle.signal]))[Symbol.asyncIterator]();
    try {
      arm();
      for (;;) {
        const next = await Promise.race([iterator.next(), silence]);
        if (next.done === true) return false;
        arm();
        for (const event of decoder.push(next.value)) {
          if (event.kind === 'stop') {
            // k6 keeps the stream open after its test and does not exit while a client is connected.
            this.stopPod(run, index, pod, true);
            return true;
          }
          this.setStatus(run, index, pod, null);
          this.accept(run, index, pod, event.window);
        }
      }
    } finally {
      clearTimeout(timer);
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    }
  }

  private stopPod(run: RunLive, index: number, pod: PodConnection, finished = false): void {
    pod.stopped = true;
    pod.finished = finished;
    pod.abort.abort();
    this.setStatus(run, index, pod, null);
    this.flush(run, false);
  }

  private accept(run: RunLive, index: number, pod: PodConnection, window: PodWindow): void {
    if (window.at <= pod.lastAt) return;
    // Each pod's windows follow one another, so a pod never lands two windows in one bucket whatever its offset.
    const key =
      pod.lastKey === undefined
        ? Math.round(window.at / window.periodMs)
        : pod.lastKey + Math.max(1, Math.round((window.at - pod.lastAt) / window.periodMs));
    pod.lastAt = window.at;
    pod.lastKey = key;
    if (key <= run.emittedUpTo) return;
    let bucket = run.buckets.get(key);
    if (bucket === undefined) {
      bucket = { firstSeen: Date.now(), periodMs: window.periodMs, pods: new Map() };
      run.buckets.set(key, bucket);
    }
    bucket.pods.set(index, window);
    this.flush(run, false);
  }

  /** Emits the oldest buckets that every pod still streaming has reported, or that waited long enough; all of them when forced. */
  private flush(run: RunLive, force: boolean): void {
    const waiting = [...run.pods].filter(([, pod]) => !pod.stopped).map(([index]) => index);
    for (const key of [...run.buckets.keys()].sort((a, b) => a - b)) {
      const bucket = run.buckets.get(key) as Bucket;
      const complete = waiting.every((index) => bucket.pods.has(index));
      if (!force && !complete && Date.now() - bucket.firstSeen < STRAGGLER_MS) return;
      run.buckets.delete(key);
      run.emittedUpTo = key;
      for (const window of mergeWindows(key * bucket.periodMs, [...bucket.pods.values()])) {
        run.windows.push(window);
        this.emit(run, { type: 'window', window });
      }
    }
  }

  private setStatus(run: RunLive, index: number, pod: PodConnection, reason: string | null): void {
    const message = reason === null ? null : `Live numbers unavailable for pod ${index}: ${reason}`;
    if (message === pod.status) return;
    pod.status = message;
    this.emit(run, { type: 'status', pod: index, message });
  }

  private emit(run: RunLive, message: LiveMessage): void {
    const listeners: Listener[] = [
      ...run.listeners,
      ...[...this.runListeners].map(
        (listener): Listener =>
          (m) =>
            listener(run.runId, m)
      ),
    ];
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (err) {
        this.logger.warn({ msg: 'a live subscriber failed', err });
      }
    }
  }

  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });
  }
}

export { LiveRelay, fetchStream, K6_DASHBOARD_PORT };
export type { LiveMessage, LivePod, StreamOpener, RunListener };
