import type { Run, RunResults, RunState } from './api';

const ACTIVE: RunState[] = ['pending', 'starting', 'running', 'collecting'];

export const isActive = (state: RunState): boolean => ACTIVE.includes(state);

export const totalSec = (run: Run): number => Math.max(0, ...run.items.map((item) => item.durationSec));

export function elapsedSec(run: Run, now: number): number {
  if (!run.startedAt) return 0;
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  return Math.max(0, (end - Date.parse(run.startedAt)) / 1000);
}

export type Tone = 'success' | 'error' | 'warning' | 'info' | 'default';

export function stateTone(state: RunState): Tone {
  switch (state) {
    case 'passed':
      return 'success';
    case 'failed':
    case 'error':
      return 'error';
    case 'aborted':
      return 'warning';
    case 'finished':
      return 'default';
    default:
      return 'info';
  }
}

export interface Banner {
  tone: 'success' | 'error' | 'warning' | 'info';
  title: string;
  detail?: string;
}

export function banner(run: Run): Banner {
  const stopped = run.breakpointStoppedAt ? `Stopped at the breakpoint: ${run.reason?.replace(/^breakpoint: /, '') ?? 'its goals broke'}` : undefined;
  const notes = [stopped, run.incomplete ? 'Some pods sent no results, so this covers only the pods that did.' : undefined].filter(Boolean).join(' ') || undefined;
  switch (run.state) {
    case 'passed':
      return { tone: 'success', title: 'Passed: every goal was met', detail: notes };
    case 'failed':
      return { tone: 'error', title: 'Failed: a goal was not met', detail: notes };
    case 'error':
      return { tone: 'error', title: 'Error: the run did not complete', detail: stopped ?? run.reason ?? undefined };
    case 'aborted':
      return { tone: 'warning', title: 'Stopped before it finished', detail: stopped ?? run.reason ?? undefined };
    case 'finished':
      return { tone: 'info', title: 'Finished without a verdict', detail: stopped ?? run.reason ?? notes };
    default:
      return { tone: 'info', title: run.state };
  }
}

export function cleanupNotice(cleanup: RunResults['cleanup']): { tone: 'error' | 'warning'; text: string } | undefined {
  if (cleanup.status === 'failed') return { tone: 'error', text: `Cleanup failed: ${cleanup.message ?? 'no message'}` };
  if (cleanup.status === 'unconfirmed') return { tone: 'warning', text: 'Cleanup not confirmed' };
  return undefined;
}
