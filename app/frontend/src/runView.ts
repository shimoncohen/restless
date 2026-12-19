import type { Environment, RequestsExport, Run, RunResult, Sampler } from './api';
import { formatCount, formatDuration } from './format';
import { isActive, stateTone, totalSec, type Tone } from './runState';

export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export function mixLine({ achieved, counts, discovery }: Sampler): string {
  const sent = counts.valid + counts.explore + counts.miss;
  const mix = sent === 0 ? 'No requests sent' : `Mix sent: ${achieved.valid}% valid, ${achieved.explore}% explore, ${achieved.miss}% miss`;
  const sources = Object.entries(discovery.sourceItems ?? {}).map(([name, { items, dropped }]) => ` · ${name}: ${items} items, ${dropped} dropped`);
  return `${mix} · discovery: ${discovery.probes} probes, ${discovery.valid} valid${sources.join('')}`;
}

export function pickedLine(run: Run, sampler: Sampler): string | null {
  if (Object.keys(sampler.discovery.sourceItems ?? {}).length === 0) return null;
  const picks = Object.entries(run.items[sampler.item]?.values ?? {}).filter(([, ids]) => ids.length > 0);
  return picks.length === 0 ? 'Items picked: random' : `Items picked: ${picks.map(([param, ids]) => `${param} ${ids.join(', ')}`).join('; ')}`;
}

export function runTitle(run: Run): string {
  const scenarios = [...new Set(run.items.map((i) => i.scenario))].join(', ');
  const profiles = [...new Set(run.items.map((i) => i.profile))];
  return profiles.length === 1 ? `${scenarios} ${profiles[0]} test` : `${scenarios} test`;
}

export interface Phase {
  label: string;
  detail?: string;
  /** Share of the strip: the phase's seconds, or its planned seconds while it has not happened. */
  weight: number;
  kind: 'done' | 'todo' | 'running' | 'current' | 'result';
  tone?: Tone;
}

const ms = (iso: string | null): number | null => (iso ? Date.parse(iso) : null);
const clock = (t: number): string => new Date(t).toLocaleTimeString();
const pods = (n: number): string => (n === 1 ? '1 pod' : `${n} pods`);

export function phases(run: Run, now: number): Phase[] {
  const created = Date.parse(run.createdAt);
  const started = ms(run.startedAt);
  const collecting = ms(run.collectingAt);
  const ended = ms(run.endedAt);
  const live = isActive(run.state);
  const planned = Math.max(1, totalSec(run));
  const sec = (from: number, to: number): number => Math.max(0, (to - from) / 1000);
  const out: Phase[] = [];

  const startEnd = started ?? ended;
  out.push(
    startEnd !== null
      ? { label: 'Starting', detail: formatDuration(sec(created, startEnd)), weight: sec(created, startEnd), kind: 'done' }
      : { label: 'Starting', detail: `since ${clock(created)}`, weight: sec(created, now), kind: 'current' }
  );

  if (started !== null) {
    const runEnd = collecting ?? ended;
    out.push(
      runEnd !== null
        ? { label: 'Running', detail: `${clock(started)} to ${clock(runEnd)}, ${formatDuration(sec(started, runEnd))} on ${pods(run.pods)}`, weight: sec(started, runEnd), kind: 'running' }
        : { label: 'Running', detail: `since ${clock(started)} on ${pods(run.pods)}`, weight: Math.max(planned, sec(started, now)), kind: 'current' }
    );
  } else if (live) {
    out.push({ label: 'Running', weight: planned, kind: 'todo' });
  }

  if (collecting !== null) {
    out.push(
      ended !== null
        ? { label: 'Collecting', detail: formatDuration(sec(collecting, ended)), weight: sec(collecting, ended), kind: 'done' }
        : { label: 'Collecting', detail: `since ${clock(collecting)}`, weight: sec(collecting, now), kind: 'current' }
    );
  } else if (live) {
    out.push({ label: 'Collecting', weight: planned * 0.1, kind: 'todo' });
  }

  out.push(
    live
      ? { label: 'Result', weight: planned * 0.06, kind: 'todo' }
      : { label: sentence(run.state), detail: ended !== null ? `at ${clock(ended)}` : undefined, weight: planned * 0.06, kind: 'result', tone: stateTone(run.state) }
  );
  return out;
}

export interface Check {
  tone: Tone;
  text: string;
}

/** What the browser can tell before a start; the API still decides and its message is shown as it is. */
export function preStartChecks(environment: Environment | undefined, scenarios: string[], targets: Record<string, string>, peak: number | undefined): Check[] {
  if (!environment) return [];
  const out: Check[] = scenarios.map((name) => {
    let host: string;
    try {
      host = new URL((targets[name] ?? '').trim()).hostname;
    } catch {
      return { tone: 'default', text: `No target for ${name} yet` };
    }
    return environment.allowedHosts.includes(host)
      ? { tone: 'success', text: `Host ${host} allowed` }
      : { tone: 'error', text: `Host ${host} not allowed in ${environment.name}` };
  });
  if (peak !== undefined && environment.maxRate !== undefined) {
    out.push(
      peak <= environment.maxRate
        ? { tone: 'success', text: `Under the limit of ${environment.maxRate} req/s` }
        : { tone: 'error', text: `Over the limit of ${environment.maxRate} req/s` }
    );
  }
  if (environment.isProd) out.push({ tone: 'warning', text: `${environment.name} is production` });
  return out;
}

const SATURATED_SHARE = 0.01;

export function saturated(result: Pick<RunResult, 'requests' | 'droppedIterations'>): boolean {
  const { requests, droppedIterations: dropped } = result;
  return dropped > 0 && dropped / (requests + dropped) >= SATURATED_SHARE;
}

export function requestsLine({ lines, missingPods, refused, truncatedPods, skippedLines }: RequestsExport): string {
  const why = [
    missingPods.length > 0 ? `${missingPods.length === 1 ? 'pod' : 'pods'} ${missingPods.join(', ')} missing` : '',
    truncatedPods.length > 0
      ? `${truncatedPods.length === 1 ? 'pod' : 'pods'} ${truncatedPods.join(', ')} hit the recording cap (${formatCount(skippedLines)} not recorded)`
      : '',
    refused > 0 ? 'storage budget was full' : '',
  ].filter(Boolean);
  return `${formatCount(lines)} ${lines === 1 ? 'request' : 'requests'} recorded${why.length > 0 ? `, incomplete: ${why.join(', ')}` : ''}`;
}

type PodResult = Run['podResults'][number];
const MEMORY_WARN_SHARE = 0.8;

export const memoryShare = ({ memoryPeakBytes: peak, memoryLimitBytes: limit }: PodResult): number | null =>
  peak === null || !limit ? null : peak / limit;

export function memoryWarning(run: Run): string | null {
  const near = run.podResults.flatMap((p) => {
    const share = memoryShare(p);
    return share !== null && share > MEMORY_WARN_SHARE ? [`${p.pod} (${Math.round(share * 100)}%)`] : [];
  });
  if (near.length === 0) return null;
  const one = near.length === 1;
  const pods = one ? near[0] : `${near.slice(0, -1).join(', ')} and ${near.at(-1)}`;
  return (
    `${one ? 'Pod' : 'Pods'} ${pods} used over ${MEMORY_WARN_SHARE * 100}% of ${one ? 'its' : 'their'} memory limit at ${one ? 'its' : 'their'} peak, ` +
    "so a longer or faster run may run out of memory: check the scenario's memoryPerVuMi against the memory per VU under Run pods."
  );
}
