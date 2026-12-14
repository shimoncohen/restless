import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import httpStatus from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { TypedRequestHandlers } from '@common/typedRequestHandlers';
import { Handoff } from '../models/handoff';
import { ResultsReader } from '../models/resultsReader';
import { ServiceMetrics } from '../models/serviceMetrics';
import { UploadManager } from '../models/uploadManager';

// 17,280 five-second buckets are 24 hours of one series, so a whole long item fits one page.
const MAX_POINTS = 20_000;

// The router sets req.params again after the validator checked them, so the integer arrives as a string.
const podIndex = (pod: number | string): number => Number(pod);

@injectable()
class ResultsController {
  public constructor(
    @inject(UploadManager) private readonly uploads: UploadManager,
    @inject(ResultsReader) private readonly reader: ResultsReader,
    @inject(Handoff) private readonly handoff: Handoff,
    @inject(ServiceMetrics) private readonly serviceMetrics: ServiceMetrics
  ) {}

  public getRunResults: TypedRequestHandlers['getRunResults'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.reader.results(req.params.runId));
    } catch (err) {
      return next(err);
    }
  };

  public retryServiceMetrics: TypedRequestHandlers['retryServiceMetrics'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.serviceMetrics.retry(req.params.runId));
    } catch (err) {
      return next(err);
    }
  };

  public getRunTimeseries: TypedRequestHandlers['getRunTimeseries'] = async (req, res, next) => {
    try {
      const { limit, offset } = req.query ?? {};
      return res.status(httpStatus.OK).json(await this.reader.timeseries(req.params.runId, limit ?? MAX_POINTS, offset ?? 0));
    } catch (err) {
      return next(err);
    }
  };

  public getPodReport: TypedRequestHandlers['getPodReport'] = async (req, res, next) => {
    try {
      const pod = podIndex(req.params.pod);
      const report = await this.reader.report(req.params.runId, pod);
      // k6's report runs inline scripts: as an attachment it never renders on this origin. Stored compressed, so
      // it is sent as it is; the compression middleware leaves an encoded body alone.
      return res
        .status(httpStatus.OK)
        .type('html')
        .vary('Accept-Encoding')
        .set({
          'Content-Encoding': 'gzip',
          'Content-Disposition': `attachment; filename="${req.params.runId}-pod-${pod}-report.html"`,
          'X-Content-Type-Options': 'nosniff',
        })
        .send(report);
    } catch (err) {
      return next(err);
    }
  };

  public getRunRequests: TypedRequestHandlers['getRunRequests'] = async (req, res, next) => {
    try {
      const { runId } = req.params;
      const ids = await this.reader.requestsPartIds(runId);
      // Gzip members back to back are one valid gzip file, so the stored parts are sent as they are. no-transform keeps
      // the compression middleware from compressing them again.
      res.status(httpStatus.OK).set({
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="restless-run-${runId}-requests.ndjson.gz"`,
        'Cache-Control': 'no-transform',
        'X-Content-Type-Options': 'nosniff',
      });
      await pipeline(Readable.from(this.parts(ids), { objectMode: false }), res);
      return undefined;
    } catch (err) {
      // Past the headers an error, or a client that left, can only end the download early.
      if (res.headersSent) return undefined;
      return next(err);
    }
  };

  public uploadRequestsPart: TypedRequestHandlers['uploadRequestsPart'] = async (req, res, next) => {
    try {
      const { runId, pod, part } = req.params;
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const truncated = req.headers['x-restless-truncated'];
      await this.uploads.storeRequestsPart(
        runId,
        podIndex(pod),
        podIndex(part),
        Number(req.headers['x-restless-lines']),
        body,
        truncated === undefined ? null : Number(truncated)
      );
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public uploadArtifact: TypedRequestHandlers['uploadArtifact'] = async (req, res, next) => {
    try {
      const { runId, kind } = req.params;
      // The raw body parser leaves a Buffer for application/gzip; anything else is refused as not gzip.
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      await this.uploads.storeArtifact(runId, podIndex(req.params.pod), kind, body);
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public completePod: TypedRequestHandlers['completePod'] = async (req, res, next) => {
    try {
      const { exitCode, memoryPeakBytes, memoryLimitBytes, vusMax } = req.body;
      await this.uploads.completePod(req.params.runId, podIndex(req.params.pod), exitCode, {
        peak: memoryPeakBytes,
        limit: memoryLimitBytes,
        vusMax,
      });
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public reportSetup: TypedRequestHandlers['reportSetup'] = async (req, res, next) => {
    try {
      await this.handoff.storeSetup(req.params.runId, podIndex(req.params.pod), req.body);
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public getSetup: TypedRequestHandlers['getSetup'] = async (req, res, next) => {
    try {
      const setup = await this.handoff.setup(req.params.runId);
      if (setup.state === 'missing') return res.status(httpStatus.ACCEPTED).send();
      if (setup.state === 'failed') return res.status(httpStatus.CONFLICT).json({ error: setup.error });
      return res.status(httpStatus.OK).json({ data: setup.data });
    } catch (err) {
      return next(err);
    }
  };

  public reportLoadDone: TypedRequestHandlers['reportLoadDone'] = async (req, res, next) => {
    try {
      await this.handoff.storeLoadDone(req.params.runId, podIndex(req.params.pod));
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public getLoadDone: TypedRequestHandlers['getLoadDone'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.handoff.loadDone(req.params.runId, podIndex(req.params.pod)));
    } catch (err) {
      return next(err);
    }
  };

  public reportTeardown: TypedRequestHandlers['reportTeardown'] = async (req, res, next) => {
    try {
      await this.handoff.storeTeardown(req.params.runId, podIndex(req.params.pod), req.body);
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  // One part is read at a time, and pipeline stops the loop when the client goes.
  private async *parts(ids: number[]): AsyncGenerator<Buffer> {
    for (const id of ids) {
      const part = await this.reader.requestsPart(id);
      if (part) yield part;
    }
  }
}

export { ResultsController };
