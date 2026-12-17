import { timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { AppConfig } from '@common/appConfig';
import { BYTES_PER_MB, SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { ArtifactKind, Prisma, PrismaClient, RunState } from '@src/db/prisma/generated/client/client';
import { ACTIVE_STATES, hashToken } from '@src/runs/models/runManager';

const GZIP_MAGIC = Buffer.from('1f8b', 'hex');
const BEARER = /^Bearer (\S+)$/;

// A pod uploads before it exits, so its run is still active, or collecting if the watcher saw the exit first.
const UPLOAD_STATES: RunState[] = [...ACTIVE_STATES, 'collecting'];

const CONFIRM_MAX_WAIT_MS = 10_000;
const CONFIRM_TIMEOUT_MS = 10_000;
const CONFIRM_TRANSACTION_OPTIONS = { maxWait: CONFIRM_MAX_WAIT_MS, timeout: CONFIRM_TIMEOUT_MS };
const PRISMA_TRANSACTION_TIMEOUT = 'P2028';

const isGzip = (body: Buffer): boolean => body.subarray(0, GZIP_MAGIC.length).equals(GZIP_MAGIC);

/** What the pod measured; a missing number is one the pod could not read, or the container has no limit. */
interface PodReport {
  peak?: number;
  limit?: number;
  vusMax?: number;
}

const MAX_SUMMARY_MB = 16;
const MAX_SUMMARY_BYTES = MAX_SUMMARY_MB * BYTES_PER_MB;

/** Returns false for a summary that is not a JSON object; throws 413 when it inflates past the cap. */
function isJsonObject(body: Buffer): boolean {
  let text: string;
  try {
    text = gunzipSync(body, { maxOutputLength: MAX_SUMMARY_BYTES }).toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new HttpStatusError(StatusCodes.REQUEST_TOO_LONG, `the summary is larger than ${MAX_SUMMARY_MB} MB once decompressed`);
    }
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

@injectable()
class UploadManager {
  public constructor(
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig
  ) {}

  public async storeArtifact(runId: string, pod: number, kind: ArtifactKind, body: Buffer): Promise<void> {
    if (!isGzip(body)) throw new HttpStatusError(StatusCodes.BAD_REQUEST, 'the body is not gzip-compressed');
    if (kind === 'summary' && !isJsonObject(body)) throw new HttpStatusError(StatusCodes.BAD_REQUEST, 'the summary is not gzip-compressed JSON');
    // The raw body parser's Buffer is never backed by a SharedArrayBuffer.
    const file = { gzip: body as Buffer<ArrayBuffer>, size: body.length, createdAt: new Date() };
    await this.storeThenConfirm(
      runId,
      async () =>
        this.prisma.runArtifact.upsert({
          // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
          where: { runId_pod_kind_part: { runId, pod, kind, part: 0 } },
          create: { runId, pod, kind, ...file },
          update: file,
        }),
      async () => this.prisma.runArtifact.deleteMany({ where: { runId, pod, kind, part: 0 } })
    );
  }

  public async storeRequestsPart(
    runId: string,
    pod: number,
    part: number,
    lines: number,
    body: Buffer,
    skipped: number | null = null
  ): Promise<void> {
    if (!isGzip(body)) throw new HttpStatusError(StatusCodes.BAD_REQUEST, 'the body is not gzip-compressed');
    const file = { gzip: body as Buffer<ArrayBuffer>, size: body.length, lines, skipped, createdAt: new Date() };
    const kind = 'requests' as const;
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
    const key = { runId_pod_kind_part: { runId, pod, kind, part } };
    const previous = await this.prisma.runArtifact.findUnique({
      where: key,
      select: { gzip: true, size: true, lines: true, skipped: true, createdAt: true },
    });
    try {
      await this.storeThenConfirm(
        runId,
        async () => this.prisma.runArtifact.upsert({ where: key, create: { runId, pod, kind, part, ...file }, update: file }),
        // A refused replacement must not cost the part that was already stored.
        async () =>
          previous
            ? this.prisma.runArtifact.update({ where: key, data: previous })
            : this.prisma.runArtifact.deleteMany({ where: { runId, pod, kind, part } }),
        // Concurrent parts are all stored before any checks, so every check sees their total and each of them can be refused.
        async (tx) => {
          if ((await this.requestsBytes(tx)) > this.requestsBudgetBytes()) throw this.budgetFull();
        }
      );
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === StatusCodes.REQUEST_TOO_LONG) await this.countRefused(runId);
      throw err;
    }
  }

  /** Runs before the body is read, from the declared size, so a full budget does not make the service buffer the part. */
  public async checkRequestsBudget(runId: string, pod: number, part: number, declaredBytes: number): Promise<void> {
    // A part sent again replaces the stored one, so the stored one does not count.
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
    const where = { runId_pod_kind_part: { runId, pod, kind: 'requests' as const, part } };
    const replaced = (await this.prisma.runArtifact.findUnique({ where, select: { size: true } }))?.size ?? 0;
    if ((await this.requestsBytes(this.prisma)) - replaced + declaredBytes <= this.requestsBudgetBytes()) return;
    await this.countRefused(runId);
    throw this.budgetFull();
  }

  public async completePod(runId: string, pod: number, exitCode: number, memory: PodReport = {}): Promise<void> {
    const completedAt = new Date();
    const bytes = (value: number | undefined): bigint | null => (value === undefined ? null : BigInt(value));
    const stored = {
      exitCode,
      memoryPeakBytes: bytes(memory.peak),
      memoryLimitBytes: bytes(memory.limit),
      vusMax: memory.vusMax ?? null,
      completedAt,
    };
    await this.storeThenConfirm(
      runId,
      async () =>
        this.prisma.runPod.upsert({
          // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
          where: { runId_pod: { runId, pod } },
          create: { runId, pod, ...stored },
          update: stored,
        }),
      async () => this.prisma.runPod.deleteMany({ where: { runId, pod } })
    );
  }

  /** Runs before the body is read. An unknown run answers like a wrong token, so run ids cannot be probed. */
  public async authorize(runId: string, pod: number, authorization: string | undefined): Promise<void> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { state: true, pods: true, uploadTokenHash: true } });
    const token = BEARER.exec(authorization ?? '')?.[1];
    const expected = Buffer.from(run?.uploadTokenHash ?? '', 'hex');
    const given = Buffer.from(token === undefined ? '' : hashToken(token), 'hex');
    // Comparing hashes keeps the comparison constant-time and the lengths equal.
    if (!run || expected.length === 0 || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpStatusError(StatusCodes.UNAUTHORIZED, "the upload token is missing or is not the run's");
    }
    if (!Number.isInteger(pod) || pod < 0 || pod >= run.pods)
      throw new HttpStatusError(StatusCodes.BAD_REQUEST, `run ${runId} has ${run.pods} pod${run.pods === 1 ? '' : 's'}`);
    if (!UPLOAD_STATES.includes(run.state)) throw new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} has already ended as ${run.state}`);
  }

  // The slow write runs without the run lock. The share lock then makes the collector's ending wait for the check, and a
  // check that starts after the end sees the new state and removes what was written, so nothing stays for an ended run.
  public async storeThenConfirm(
    runId: string,
    write: () => Promise<unknown>,
    undo: () => Promise<unknown>,
    check?: (tx: Prisma.TransactionClient) => Promise<void>
  ): Promise<void> {
    await write();
    try {
      await this.prisma.$transaction(async (tx) => {
        const [run] = await tx.$queryRaw<{ state: RunState }[]>`SELECT state::text AS state FROM restless.runs WHERE id = ${runId} FOR SHARE`;
        if (!run || !UPLOAD_STATES.includes(run.state)) throw new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} has already ended`);
        await check?.(tx);
      }, CONFIRM_TRANSACTION_OPTIONS);
    } catch (err) {
      await undo();
      // A lock wait that long means the collector holds the run row to end it.
      if ((err as { code?: string }).code === PRISMA_TRANSACTION_TIMEOUT)
        throw new HttpStatusError(StatusCodes.CONFLICT, `run ${runId} is ending; try again`);
      throw err;
    }
  }

  private requestsBudgetBytes(): number {
    return this.config.results.requestsBudgetMb * BYTES_PER_MB;
  }

  private async requestsBytes(db: Prisma.TransactionClient | PrismaClient): Promise<number> {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names an aggregate after its operator
    const { _sum } = await db.runArtifact.aggregate({ where: { kind: 'requests' }, _sum: { size: true } });
    return _sum.size ?? 0;
  }

  private budgetFull(): HttpStatusError {
    return new HttpStatusError(
      StatusCodes.REQUEST_TOO_LONG,
      `the request logs of all runs would pass results.requestsBudgetMb (${this.config.results.requestsBudgetMb} MB); this part is refused`
    );
  }

  private async countRefused(runId: string): Promise<void> {
    await this.prisma.run.updateMany({ where: { id: runId }, data: { requestsRefused: { increment: 1 } } });
  }
}

export { UploadManager, MAX_SUMMARY_BYTES, UPLOAD_STATES };
