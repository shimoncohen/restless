import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import { BYTES_PER_MB, SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import { Prisma, type PrismaClient } from '@src/db/prisma/generated/client/client';
import { UPLOAD_STATES, UploadManager } from './uploadManager';

const MAX_SETUP_BYTES = BYTES_PER_MB;
const MAX_MESSAGE_LENGTH = 1000;
const PRISMA_UNIQUE_VIOLATION = 'P2002';
const PRISMA_FOREIGN_KEY_VIOLATION = 'P2003';

const ended = (runId: string): HttpStatusError => new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} has already ended`);

// A run deleted after authorization fails the insert's foreign key.
const runGone =
  (runId: string) =>
  (err: unknown): never => {
    throw (err as { code?: string }).code === PRISMA_FOREIGN_KEY_VIOLATION ? ended(runId) : err;
  };

type SetupAnswer = { state: 'missing' } | { state: 'ready'; data: unknown } | { state: 'failed'; error: string };

const onlyPodZero = (pod: number): void => {
  if (pod !== 0) throw new HttpStatusError(StatusCodes.BAD_REQUEST, 'only pod 0 runs setup and teardown');
};

@injectable()
class Handoff {
  public constructor(
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(UploadManager) private readonly uploads: UploadManager
  ) {}

  public async storeSetup(runId: string, pod: number, setup: { data?: unknown; error?: string }): Promise<void> {
    onlyPodZero(pod);
    const error = setup.error?.slice(0, MAX_MESSAGE_LENGTH) ?? null;
    const data = error === null && setup.data !== undefined && setup.data !== null ? (setup.data as Prisma.InputJsonValue) : Prisma.JsonNull;
    await this.uploads.storeThenConfirm(
      runId,
      async () =>
        this.prisma.runSetup.create({ data: { runId, data, error } }).catch((err: unknown) => {
          if ((err as { code?: string }).code === PRISMA_UNIQUE_VIOLATION)
            throw new HttpStatusError(StatusCodes.CONFLICT, `pod 0 of run ${runId} already posted its setup`);
          return runGone(runId)(err);
        }),
      async () => this.prisma.runSetup.deleteMany({ where: { runId } })
    );
  }

  public async setup(runId: string): Promise<SetupAnswer> {
    const row = await this.prisma.runSetup.findUnique({ where: { runId } });
    if (!row) return { state: 'missing' };
    return row.error === null ? { state: 'ready', data: row.data } : { state: 'failed', error: row.error };
  }

  public async storeLoadDone(runId: string, pod: number): Promise<void> {
    let created = false;
    await this.uploads.storeThenConfirm(
      runId,
      async () => {
        const { count } = await this.prisma.runPodLoadDone.createMany({ data: { runId, pod }, skipDuplicates: true }).catch(runGone(runId));
        created = count === 1;
      },
      // Only this request's row: an earlier report of the same pod stays.
      async () => created && this.prisma.runPodLoadDone.deleteMany({ where: { runId, pod } })
    );
  }

  public async loadDone(runId: string, pod: number): Promise<{ done: number[]; stopping: boolean }> {
    onlyPodZero(pod);
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      select: { stopRequestedAt: true, loadDone: { select: { pod: true }, orderBy: { pod: 'asc' } } },
    });
    if (!run) throw ended(runId);
    return { done: run.loadDone.map((p) => p.pod), stopping: run.stopRequestedAt !== null };
  }

  public async storeTeardown(runId: string, pod: number, outcome: { ok: boolean; error?: string }): Promise<void> {
    onlyPodZero(pod);
    // The update takes the run's row lock, so it cannot land after the run ended.
    const { count } = await this.prisma.run.updateMany({
      where: { id: runId, state: { in: UPLOAD_STATES } },
      data: {
        teardownStatus: outcome.ok ? 'ok' : 'failed',
        teardownMessage: outcome.ok ? null : (outcome.error ?? 'teardown failed').slice(0, MAX_MESSAGE_LENGTH),
        teardownReportedAt: new Date(),
      },
    });
    if (count === 0) throw ended(runId);
  }
}

export { Handoff, MAX_SETUP_BYTES };
