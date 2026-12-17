import type { V1Job } from '@kubernetes/client-node';
import type { RunState, Verdict } from '@src/db/prisma/generated/client/client';
import type { JobPod } from '@src/kube/kubeClient';

type TerminalState = Extract<RunState, 'aborted' | 'error'>;
type CollectedState = Extract<RunState, 'passed' | 'failed' | 'aborted' | 'error'>;

interface RunSnapshot {
  state: RunState;
  pods: number;
  createdAt: Date;
  startedAt: Date | null;
  stopRequestedAt: Date | null;
  setupError?: string | null;
}

/** A run that ends without results: it never started, or its Job vanished. */
interface RunEnd {
  state: TerminalState;
  reason: string | null;
  startedAt?: Date;
}

/** Every pod has ended: the run waits for their uploads, then is judged. The reason, if any, decides the end. */
interface RunCollect {
  reason: string | null;
  exitCodes: (number | null)[];
  oomKilledPods: number[];
  startedAt?: Date;
}

type Assessment =
  | { kind: 'running'; startedAt: Date }
  | ({ kind: 'end'; deleteJob: boolean } & RunEnd)
  | ({ kind: 'collect' } & RunCollect)
  | { kind: 'deleteJob' };

interface CollectedRun {
  pods: number;
  stopRequested: boolean;
  /** From the move to collecting: the Job's deadline passed. */
  reason: string | null;
  /** From Kubernetes; a pod's uploaded exit code wins. */
  exitCodes: (number | null)[];
  reported: Map<number, number>;
  /** Pods whose results are missing or unreadable. */
  missing: number[];
  /** Set when the backend stopped the run at its breakpoint: the stop is part of the test, so the pods' end by the stop is judged. */
  breakpointReason: string | null;
  /** A one-pod run that exited 99 broke a safety limit, by its summary, rather than a goal. */
  safetyTripped: boolean;
  verdict: Verdict | null;
  failures: string[];
}

interface CollectedEnd {
  state: CollectedState;
  reason: string | null;
  exitCodes: (number | null)[];
  incomplete: boolean;
}

const EXIT_OK = 0;
const EXIT_THRESHOLDS = 99;
const EXIT_SIGNAL = 105;
const MS_PER_SEC = 1000;
const STOPPED_BY_USER = 'stopped by user';
const DEADLINE_PASSED = 'the run passed its time limit';
// Kubernetes retries these forever without starting k6, so they end the run instead of waiting for the deadline.
const START_FAILURES = new Set(['InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError']);
// A pull that fails once is retried, so these end the run only after the pod has waited out the start grace period.
const PULL_FAILURES = new Set(['ErrImagePull', 'ImagePullBackOff']);
const OOM_KILLED = 'OOMKilled';
const LIVE_PHASES = new Set(['Pending', 'Running']);

interface PodOutcome {
  state: TerminalState | 'judged';
  reason: string | null;
  rank: number;
}

const JUDGED: PodOutcome = { state: 'judged', reason: null, rank: 0 };

function podOutcome(code: number | null, index: number, run: CollectedRun): PodOutcome {
  if (code === null) {
    if (run.breakpointReason !== null) return JUDGED;
    return run.stopRequested
      ? { state: 'aborted', reason: STOPPED_BY_USER, rank: 1 }
      : { state: 'error', reason: `pod ${index} ended without an exit code`, rank: 3 };
  }
  if (code === EXIT_OK) return JUDGED;
  // A broken goal and a safety abort both exit 99. Multi-pod runs carry only the safety limits; one pod's summary tells them apart.
  if (code === EXIT_THRESHOLDS) {
    return run.pods > 1 || run.safetyTripped ? { state: 'aborted', reason: `pod ${index} tripped a safety limit (exit 99)`, rank: 2 } : JUDGED;
  }
  if (code === EXIT_SIGNAL) {
    if (run.breakpointReason !== null) return JUDGED;
    return { state: 'aborted', reason: run.stopRequested ? STOPPED_BY_USER : `pod ${index} was stopped by a signal (exit 105)`, rank: 1 };
  }
  return { state: 'error', reason: `pod ${index} exited with code ${code}`, rank: 3 };
}

function collectedEnd(run: CollectedRun): CollectedEnd {
  const exitCodes = Array.from({ length: run.pods }, (_, i) => run.reported.get(i) ?? run.exitCodes[i] ?? null);
  const incomplete = run.missing.length > 0;
  if (run.reason !== null) return { state: 'error', reason: run.reason, exitCodes, incomplete };
  const worst = exitCodes
    .map((code, i) => {
      const outcome = podOutcome(code, i, run);
      return outcome.rank === 0 && run.missing.includes(i)
        ? { state: 'error' as const, reason: `pod ${i} did not upload its results`, rank: 3 }
        : outcome;
    })
    .reduce((a, b) => (b.rank > a.rank ? b : a), JUDGED);
  if (worst.state !== 'judged') return { state: worst.state, reason: worst.reason, exitCodes, incomplete };
  if (run.verdict === null) return { state: 'error', reason: 'no pod uploaded its results', exitCodes, incomplete };
  const failed = run.failures.length > 0 ? `failed goals: ${run.failures.join('; ')}` : null;
  const reason = [run.breakpointReason, failed].filter((part) => part !== null).join('; ') || null;
  return { state: run.verdict, reason, exitCodes, incomplete };
}

const hasCondition = (job: V1Job, type: string, reason?: string): boolean =>
  job.status?.conditions?.some((c) => c.type === type && c.status === 'True' && (reason === undefined || c.reason === reason)) ?? false;

const jobFinished = (job: V1Job): boolean => hasCondition(job, 'Complete') || hasCondition(job, 'Failed');

function exitCodesOf(pods: JobPod[], count: number): (number | null)[] {
  return Array.from({ length: count }, (_, index) => {
    const codes = pods.filter((p) => p.index === index).flatMap((p) => p.containers.map((c) => c.exitCode));
    return codes.find((code) => code !== undefined) ?? null;
  });
}

function oomKilled(pods: JobPod[]): { index: number; limit: string | undefined }[] {
  const killed = new Map<number, string | undefined>();
  for (const pod of pods) {
    const container = pod.containers.find((c) => c.terminatedReason === OOM_KILLED);
    if (pod.index !== undefined && container) killed.set(pod.index, container.memoryLimit);
  }
  return [...killed].map(([index, limit]) => ({ index, limit })).sort((a, b) => a.index - b.index);
}

const oomReason = ({ index, limit }: { index: number; limit: string | undefined }): string =>
  `pod ${index} ran out of memory (${limit === undefined ? 'OOMKilled' : `limit ${limit}`})`;

function withoutJob(run: RunSnapshot, now: Date, startGraceSec: number): Assessment | undefined {
  if (run.stopRequestedAt) {
    // A stopped run that ran may have uploaded results; createRun deletes a Job created after its run ended.
    return run.startedAt
      ? { kind: 'collect', reason: null, exitCodes: Array.from({ length: run.pods }, () => null), oomKilledPods: [] }
      : { kind: 'end', deleteJob: false, state: 'aborted', reason: STOPPED_BY_USER };
  }
  const pastGrace = now.getTime() - run.createdAt.getTime() > startGraceSec * MS_PER_SEC;
  // A starting run has no Job for a moment between admission and Job creation.
  if (run.state !== 'running' && !pastGrace) return undefined;
  return { kind: 'end', deleteJob: false, state: 'error', reason: run.state === 'running' ? 'the Job is gone' : 'no Job was created' };
}

/** What the watcher and the sweep do next for one active run, from its Job and pods; undefined means nothing changed. */
function assessRun(run: RunSnapshot, job: V1Job | undefined, pods: JobPod[], now: Date, startGraceSec: number): Assessment | undefined {
  if (!job) return withoutJob(run, now, startGraceSec);
  // Foreground deletion keeps the Job until its pods are gone; the run moves on once the Job is gone.
  if (job.metadata?.deletionTimestamp) return undefined;

  // The other pods fail too once setup failed; the reason names the cause instead of their exit codes.
  if (run.setupError !== undefined && run.setupError !== null) {
    return { kind: 'end', deleteJob: !jobFinished(job), state: 'error', reason: `setup failed in pod 0: ${run.setupError}` };
  }

  const pastGrace = now.getTime() - run.createdAt.getTime() > startGraceSec * MS_PER_SEC;
  // createRun resumes the Job right after creating it; a crash in between leaves it suspended.
  if (job.spec?.suspend === true && pastGrace) return { kind: 'end', deleteJob: true, state: 'error', reason: 'the Job was never resumed' };

  const startedAt = run.startedAt ? {} : { startedAt: job.status?.startTime ?? now };
  for (const pod of pods) {
    const pullGivenUp = pod.createdAt !== undefined && now.getTime() - pod.createdAt.getTime() > startGraceSec * MS_PER_SEC;
    const failure = pod.containers.find(
      (c) => c.waitingReason !== undefined && (START_FAILURES.has(c.waitingReason) || (pullGivenUp && PULL_FAILURES.has(c.waitingReason)))
    );
    if (failure) {
      return { kind: 'end', deleteJob: true, state: 'error', reason: `pod ${pod.index ?? '?'} cannot start: ${failure.waitingReason}` };
    }
  }

  if (jobFinished(job) && !pods.some((p) => p.phase !== undefined && LIVE_PHASES.has(p.phase))) {
    const killed = oomKilled(pods);
    // A deadline that passed explains the kills too.
    const reason = hasCondition(job, 'Failed', 'DeadlineExceeded') ? DEADLINE_PASSED : killed.map(oomReason).join('; ') || null;
    return { kind: 'collect', reason, exitCodes: exitCodesOf(pods, run.pods), oomKilledPods: killed.map((k) => k.index), ...startedAt };
  }

  if (run.stopRequestedAt) return { kind: 'deleteJob' };
  if (run.state !== 'running' && pods.some((p) => p.phase === 'Running')) return { kind: 'running', startedAt: now };
  return undefined;
}

export { assessRun, collectedEnd, jobFinished, STOPPED_BY_USER };
export type { Assessment, CollectedEnd, CollectedRun, RunCollect, RunEnd, RunSnapshot, TerminalState };
