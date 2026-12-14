import type { LiveWindow, Run } from './api';
import { formatDuration } from './format';

export type LiveEvent =
  | { type: 'open' }
  | { type: 'error' }
  | { type: 'end' }
  | { type: 'closed' }
  | { type: 'windows'; data: LiveWindow[] }
  | { type: 'window'; data: LiveWindow }
  | { type: 'status'; data: { pod: number; message: string | null } };

export interface LiveState {
  windows: LiveWindow[];
  unavailable: Record<number, string>;
  reconnecting: boolean;
  closed: boolean;
  ended: boolean;
}

export interface LiveScope {
  item: number | null;
  current: { rate: number; errorPct: number | null; p95Ms: number | null; p99Ms: number | null };
  times: Date[];
  rate: number[];
  errorPct: (number | null)[];
  p95Ms: (number | null)[];
  p99Ms: (number | null)[];
}

// A run of hours would otherwise grow the page's memory without limit.
const MAX_WINDOWS_PER_SCOPE = 5000;

function capPerScope(windows: LiveWindow[]): LiveWindow[] {
  const counts = new Map<number | null, number>();
  for (const w of windows) counts.set(w.item, (counts.get(w.item) ?? 0) + 1);
  const drop = new Map([...counts].map(([item, n]) => [item, Math.max(0, n - MAX_WINDOWS_PER_SCOPE)]));
  return windows.filter((w) => {
    const left = drop.get(w.item) ?? 0;
    if (left === 0) return true;
    drop.set(w.item, left - 1);
    return false;
  });
}

export const initialLive: LiveState = { windows: [], unavailable: {}, reconnecting: false, closed: false, ended: false };

export function applyEvent(state: LiveState, event: LiveEvent): LiveState {
  switch (event.type) {
    case 'open':
      return { ...state, reconnecting: false };
    case 'error':
      return { ...state, reconnecting: !state.ended && !state.closed };
    case 'closed':
      return { ...state, closed: true, reconnecting: false };
    case 'end':
      return { ...state, ended: true, reconnecting: false };
    case 'windows':
      return { ...state, windows: capPerScope(event.data) };
    case 'window':
      return { ...state, windows: capPerScope([...state.windows, event.data]) };
    case 'status': {
      const { [event.data.pod]: _gone, ...rest } = state.unavailable;
      return { ...state, unavailable: event.data.message === null ? rest : { ...rest, [event.data.pod]: event.data.message } };
    }
  }
}

export function connectionMessage(state: LiveState): string | undefined {
  if (state.closed) return 'Live numbers unavailable: the connection to the backend was closed';
  return state.reconnecting ? 'Live numbers lost the connection, reconnecting…' : undefined;
}

export function unavailableMessages(state: LiveState): string[] {
  return Object.entries(state.unavailable)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([pod, message]) => `Live numbers unavailable for pod ${pod}: ${message}`);
}

const errorPct = (w: LiveWindow): number | null => (w.requests > 0 ? (w.failed / w.requests) * 100 : null);

/** The whole run first, then each item; every scope carries its latest values and its series. */
export function liveScopes(state: LiveState): LiveScope[] {
  const items = [...new Set(state.windows.map((w) => w.item))].sort((a, b) => (a === null ? -1 : b === null ? 1 : a - b));
  return items.map((item) => {
    const ws = state.windows.filter((w) => w.item === item).sort((a, b) => a.at - b.at);
    const last = ws[ws.length - 1] as LiveWindow;
    return {
      item,
      current: { rate: last.rate, errorPct: errorPct(last), p95Ms: last.p95Ms, p99Ms: last.p99Ms },
      times: ws.map((w) => new Date(w.at)),
      rate: ws.map((w) => w.rate),
      errorPct: ws.map(errorPct),
      p95Ms: ws.map((w) => w.p95Ms),
      p99Ms: ws.map((w) => w.p99Ms),
    };
  });
}

/** When load began: the earliest item window with requests. Undefined while the run is still in setup. */
export function loadStartedAt(state: LiveState): number | undefined {
  const starts = state.windows.filter((w) => w.item !== null && w.requests > 0).map((w) => w.at);
  return starts.length === 0 ? undefined : Math.min(...starts);
}

export function loadElapsedSec(state: LiveState, totalSec: number, now: number): number | undefined {
  const start = loadStartedAt(state);
  return start === undefined ? undefined : Math.min(totalSec, Math.max(0, (now - start) / 1000));
}

export function progressMessage(state: Run['state'], elapsed: number | undefined, total: number): string {
  if (state !== 'running') return 'Starting the pods…';
  if (elapsed === undefined) return 'Setting up: the pods are checking their inputs before the load starts.';
  if (elapsed >= total) return 'The load is done. The pods are finishing up…';
  return `${formatDuration(elapsed)} of ${formatDuration(total)}`;
}
