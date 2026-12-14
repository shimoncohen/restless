import type { V1Job } from '@kubernetes/client-node';
import { describe, it, expect } from 'vitest';
import type { JobPod } from '@src/kube/kubeClient';
import { assessRun, collectedEnd, type CollectedRun, type RunSnapshot } from '@src/runs/models/runState';
import { jobPod } from '@tests/helpers/fakeKubeClient';

const NOW = new Date('2026-11-17T12:00:00Z');
const JOB_START = new Date('2026-11-17T11:59:00Z');
const GRACE_SEC = 120;

const run = (overrides: Partial<RunSnapshot> = {}): RunSnapshot => ({
  state: 'running',
  pods: 1,
  createdAt: new Date('2026-11-17T11:57:00Z'),
  startedAt: new Date('2026-11-17T11:59:10Z'),
  stopRequestedAt: null,
  ...overrides,
});

const job = (condition?: { type: 'Complete' | 'Failed'; reason?: string }): V1Job => ({
  metadata: { name: 'restless-a' },
  status: { startTime: JOB_START, conditions: condition ? [{ type: condition.type, status: 'True', reason: condition.reason }] : [] },
});

const exited = (...codes: (number | undefined)[]): JobPod[] =>
  codes.flatMap((code, index) => (code === undefined ? [] : [jobPod('a', index, code === 0 ? 'Succeeded' : 'Failed', { exitCode: code })]));

const assess = (snapshot: RunSnapshot, j: V1Job | undefined, pods: JobPod[] = []): ReturnType<typeof assessRun> =>
  assessRun(snapshot, j, pods, NOW, GRACE_SEC);

describe('assessRun', () => {
  describe('without a Job', () => {
    it('should wait for a starting run inside the grace period', () => {
      expect(assess(run({ state: 'starting', startedAt: null, createdAt: new Date('2026-11-17T11:59:00Z') }), undefined)).toBeUndefined();
    });

    it.each(['pending', 'starting'] as const)('should end a %s run past the grace period as error', (state) => {
      expect(assess(run({ state, startedAt: null }), undefined)).toEqual({
        kind: 'end',
        deleteJob: false,
        state: 'error',
        reason: 'no Job was created',
      });
    });

    it('should end a running run whose Job is gone as error at once', () => {
      expect(assess(run({ createdAt: NOW }), undefined)).toEqual({ kind: 'end', deleteJob: false, state: 'error', reason: 'the Job is gone' });
    });

    it('should end a stopped run that never ran as aborted by the user at once', () => {
      const stopped = run({ state: 'starting', createdAt: NOW, startedAt: null, stopRequestedAt: NOW });

      expect(assess(stopped, undefined)).toEqual({ kind: 'end', deleteJob: false, state: 'aborted', reason: 'stopped by user' });
    });
  });

  it('should wait while the Job is being deleted', () => {
    const deleting = { ...job(), metadata: { name: 'restless-a', deletionTimestamp: NOW } };

    expect(assess(run({ stopRequestedAt: NOW }), deleting, [jobPod('a', 0, 'Running')])).toBeUndefined();
  });

  it.each(['InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError'])(
    'should end the run as error and delete the Job when a pod waits with %s',
    (waitingReason) => {
      const pods = [jobPod('a', 0, 'Running'), jobPod('a', 1, 'Pending', { waitingReason })];

      expect(assess(run({ state: 'starting', startedAt: null, pods: 2 }), job(), pods)).toEqual({
        kind: 'end',
        deleteJob: true,
        state: 'error',
        reason: `pod 1 cannot start: ${waitingReason}`,
      });
    }
  );

  it('should end a starting run whose Job was never resumed past the grace period, and wait inside it', () => {
    const suspended = { ...job(), spec: { suspend: true, template: {} } };

    expect(assess(run({ state: 'starting', startedAt: null }), suspended)).toEqual({
      kind: 'end',
      deleteJob: true,
      state: 'error',
      reason: 'the Job was never resumed',
    });
    expect(assess(run({ state: 'starting', startedAt: null, createdAt: NOW }), suspended)).toBeUndefined();
  });

  it('should keep waiting while a container waits with ContainerCreating', () => {
    expect(
      assess(run({ state: 'starting', startedAt: null }), job(), [jobPod('a', 0, 'Pending', { waitingReason: 'ContainerCreating' })])
    ).toBeUndefined();
  });

  describe('when an image pull fails', () => {
    const podCreated = (ageSec: number): Date => new Date(NOW.getTime() - ageSec * 1000);
    const starting = run({ state: 'starting', startedAt: null });

    it.each(['ImagePullBackOff', 'ErrImagePull'])('should keep waiting on a young pod waiting with %s', (waitingReason) => {
      expect(assess(starting, job(), [jobPod('a', 0, 'Pending', { waitingReason }, podCreated(GRACE_SEC - 1))])).toBeUndefined();
    });

    it.each(['ImagePullBackOff', 'ErrImagePull'])(
      'should end the run as error once a pod waiting with %s is older than the grace',
      (waitingReason) => {
        expect(assess(starting, job(), [jobPod('a', 0, 'Pending', { waitingReason }, podCreated(GRACE_SEC + 1))])).toEqual({
          kind: 'end',
          deleteJob: true,
          state: 'error',
          reason: `pod 0 cannot start: ${waitingReason}`,
        });
      }
    );
  });

  it('should move a starting run to running when any pod runs', () => {
    const pods = [jobPod('a', 0, 'Pending'), jobPod('a', 1, 'Running')];

    expect(assess(run({ state: 'starting', startedAt: null, pods: 2 }), job(), pods)).toEqual({ kind: 'running', startedAt: NOW });
  });

  it('should change nothing for a running run whose pods still run', () => {
    expect(assess(run(), job(), [jobPod('a', 0, 'Running')])).toBeUndefined();
  });

  it('should wait for every pod to end even when the Job has failed', () => {
    const pods = [...exited(99), jobPod('a', 1, 'Running')];

    expect(assess(run({ pods: 2 }), job({ type: 'Failed', reason: 'BackoffLimitExceeded' }), pods)).toBeUndefined();
  });

  describe('when every pod has ended', () => {
    it.each([
      ['a completed one-pod run', 1, job({ type: 'Complete' }), [0]],
      ['a failed one-pod run', 1, job({ type: 'Failed', reason: 'BackoffLimitExceeded' }), [99]],
      ['a two-pod run with a missing pod', 2, job({ type: 'Failed' }), [0, undefined]],
    ])('should move %s to collecting with its exit codes', (_, pods, j, codes) => {
      expect(assess(run({ pods }), j, exited(...codes))).toEqual({
        kind: 'collect',
        reason: null,
        exitCodes: codes.map((c) => c ?? null),
        oomKilledPods: [],
      });
    });

    it('should collect a run past its deadline with that reason', () => {
      expect(assess(run(), job({ type: 'Failed', reason: 'DeadlineExceeded' }), exited(105))).toEqual({
        kind: 'collect',
        reason: 'the run passed its time limit',
        exitCodes: [105],
        oomKilledPods: [],
      });
    });

    it('should collect a completed run whose pods are gone, with unknown exit codes', () => {
      expect(assess(run({ pods: 2 }), job({ type: 'Complete' }), [])).toEqual({
        kind: 'collect',
        reason: null,
        exitCodes: [null, null],
        oomKilledPods: [],
      });
    });

    it('should take startedAt from the Job when the run never showed as running', () => {
      expect(assess(run({ state: 'starting', startedAt: null }), job({ type: 'Complete' }), exited(0))).toMatchObject({
        kind: 'collect',
        startedAt: JOB_START,
      });
    });
  });

  it('should collect a stopped run that ran once its Job is gone', () => {
    expect(assess(run({ stopRequestedAt: NOW }), undefined)).toEqual({ kind: 'collect', reason: null, exitCodes: [null], oomKilledPods: [] });
  });

  it('should ask to delete the Job again while a stopped run still runs', () => {
    expect(assess(run({ stopRequestedAt: NOW }), job(), [jobPod('a', 0, 'Running')])).toEqual({ kind: 'deleteJob' });
  });

  describe('when a container was killed for memory', () => {
    const killed = (index: number, memoryLimit: string | null = '512Mi'): JobPod =>
      jobPod('a', index, 'Failed', { exitCode: 137, terminatedReason: 'OOMKilled', memoryLimit: memoryLimit ?? undefined });

    it('should name the pod and its own limit in the reason, and list it', () => {
      expect(assess(run(), job({ type: 'Failed' }), [killed(0)])).toMatchObject({
        kind: 'collect',
        reason: 'pod 0 ran out of memory (limit 512Mi)',
        oomKilledPods: [0],
      });
    });

    it('should list the killed pods once each and in order, naming each', () => {
      const pods = [killed(2, '1Gi'), jobPod('a', 0, 'Succeeded', { exitCode: 0, terminatedReason: 'Completed' }), killed(1), killed(2, '1Gi')];

      expect(assess(run({ pods: 3 }), job({ type: 'Failed' }), pods)).toMatchObject({
        reason: 'pod 1 ran out of memory (limit 512Mi); pod 2 ran out of memory (limit 1Gi)',
        oomKilledPods: [1, 2],
      });
    });

    it('should fall back to OOMKilled when the pod spec has no limit', () => {
      expect(assess(run(), job({ type: 'Failed' }), [killed(0, null)])).toMatchObject({ reason: 'pod 0 ran out of memory (OOMKilled)' });
    });

    it('should keep the deadline as the reason when it passed too', () => {
      expect(assess(run(), job({ type: 'Failed', reason: 'DeadlineExceeded' }), [killed(0)])).toMatchObject({
        reason: 'the run passed its time limit',
        oomKilledPods: [0],
      });
    });

    it('should not list a pod that exited 137 for another reason', () => {
      const pods = [jobPod('a', 0, 'Failed', { exitCode: 137, terminatedReason: 'Error' })];

      expect(assess(run(), job({ type: 'Failed' }), pods)).toMatchObject({ kind: 'collect', reason: null, exitCodes: [137], oomKilledPods: [] });
    });
  });

  describe("when pod 0's setup failed", () => {
    it('should end the run as error naming the setup error, and delete its Job', () => {
      expect(assess(run({ pods: 2, setupError: 'boom' }), job(), [jobPod('a', 0, 'Running'), jobPod('a', 1, 'Running')])).toEqual({
        kind: 'end',
        deleteJob: true,
        state: 'error',
        reason: 'setup failed in pod 0: boom',
      });
    });

    it('should leave a Job whose pods all ended for its TTL', () => {
      expect(assess(run({ pods: 2, setupError: 'boom' }), job({ type: 'Failed' }), exited(107, 107))).toMatchObject({
        kind: 'end',
        deleteJob: false,
      });
    });
  });
});

describe('collectedEnd', () => {
  const BREAKPOINT = 'breakpoint: p95Ms broke at about 480 req/s';
  const collected = (overrides: Partial<CollectedRun> = {}): CollectedRun => ({
    pods: 1,
    stopRequested: false,
    reason: null,
    exitCodes: [null],
    reported: new Map([[0, 0]]),
    missing: [],
    safetyTripped: false,
    breakpointReason: null,
    verdict: 'passed',
    failures: [],
    ...overrides,
  });
  const reported = (...codes: number[]): Map<number, number> => new Map(codes.map((code, pod) => [pod, code]));

  it.each<[string, Partial<CollectedRun>, string, string | null]>([
    ['a run whose goals were met', {}, 'passed', null],
    [
      'a run that broke a goal',
      { verdict: 'failed', failures: ['item 0 p95Ms was 300, goal 200'] },
      'failed',
      'failed goals: item 0 p95Ms was 300, goal 200',
    ],
    ['a one-pod run whose k6 stopped it on a goal (exit 99)', { reported: reported(99), verdict: 'failed' }, 'failed', null],
    [
      'a one-pod run that tripped a safety limit',
      { reported: reported(99), safetyTripped: true },
      'aborted',
      'pod 0 tripped a safety limit (exit 99)',
    ],
    ['a two-pod run that tripped a safety limit', { pods: 2, reported: reported(105, 99) }, 'aborted', 'pod 1 tripped a safety limit (exit 99)'],
    [
      'a multi-pod run stopped at its breakpoint, whose pods exited 105 and broke a goal',
      {
        pods: 2,
        stopRequested: true,
        breakpointReason: BREAKPOINT,
        reported: reported(105, 105),
        verdict: 'failed',
        failures: ['item 0 p95Ms was 300, goal 200'],
      },
      'failed',
      `${BREAKPOINT}; failed goals: item 0 p95Ms was 300, goal 200`,
    ],
    [
      'a run stopped at its breakpoint whose exact samples meet the goals',
      { pods: 2, stopRequested: true, breakpointReason: BREAKPOINT, reported: reported(105, 105) },
      'passed',
      BREAKPOINT,
    ],
    [
      'a run stopped at its breakpoint with pods that never reported an exit code but uploaded',
      {
        pods: 2,
        stopRequested: true,
        breakpointReason: BREAKPOINT,
        exitCodes: [null, null],
        reported: new Map(),
        verdict: 'failed',
        failures: ['f'],
      },
      'failed',
      `${BREAKPOINT}; failed goals: f`,
    ],
    [
      'a run stopped at its breakpoint with a pod that did not upload',
      { pods: 2, stopRequested: true, breakpointReason: BREAKPOINT, reported: reported(105, 105), missing: [1] },
      'error',
      'pod 1 did not upload its results',
    ],
    [
      'a run stopped at its breakpoint whose pod tripped a safety limit',
      { pods: 2, stopRequested: true, breakpointReason: BREAKPOINT, reported: reported(105, 99) },
      'aborted',
      'pod 1 tripped a safety limit (exit 99)',
    ],
    ['a pod stopped by a signal nobody asked for', { reported: reported(105) }, 'aborted', 'pod 0 was stopped by a signal (exit 105)'],
    ['a stopped run', { stopRequested: true, reported: reported(105) }, 'aborted', 'stopped by user'],
    ['a stopped run with a pod killed before it uploaded', { stopRequested: true, reported: new Map(), missing: [0] }, 'aborted', 'stopped by user'],
    ['a run that finished before the stop took effect', { stopRequested: true }, 'passed', null],
    ['a script error', { reported: reported(107) }, 'error', 'pod 0 exited with code 107'],
    ['an exit 137 the kernel did not report as a memory kill', { pods: 2, reported: reported(99, 137) }, 'error', 'pod 1 exited with code 137'],
    ['an out-of-memory kill next to a safety abort', { pods: 2, reported: reported(99, 137) }, 'error', 'pod 1 exited with code 137'],
    ['a pod without an exit code', { reported: new Map(), missing: [0] }, 'error', 'pod 0 ended without an exit code'],
    ['a pod that exited 0 but never uploaded', { exitCodes: [0], reported: new Map(), missing: [0] }, 'error', 'pod 0 did not upload its results'],
    ['a run past its deadline', { reason: 'the run passed its time limit', reported: reported(105) }, 'error', 'the run passed its time limit'],
    ['a run with nothing to judge', { verdict: null }, 'error', 'no pod uploaded its results'],
  ])('should end %s', (_, overrides, state, reason) => {
    expect(collectedEnd(collected(overrides))).toMatchObject({ state, reason });
  });

  it("should prefer each pod's uploaded exit code, and mark missing pods incomplete", () => {
    expect(collectedEnd(collected({ pods: 2, exitCodes: [null, 0], reported: reported(0), missing: [1] }))).toEqual({
      state: 'error',
      reason: 'pod 1 did not upload its results',
      exitCodes: [0, 0],
      incomplete: true,
    });
  });
});
