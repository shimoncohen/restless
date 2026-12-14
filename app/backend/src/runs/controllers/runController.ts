import httpStatus from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { TypedRequestHandlers } from '@common/typedRequestHandlers';
import { RunManager } from '../models/runManager';

const DEFAULT_PAGE_SIZE = 20;

@injectable()
class RunController {
  public constructor(@inject(RunManager) private readonly manager: RunManager) {}

  public createRun: TypedRequestHandlers['createRun'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.CREATED).json(await this.manager.createRun(req.body));
    } catch (err) {
      return next(err);
    }
  };

  public listRuns: TypedRequestHandlers['listRuns'] = async (req, res, next) => {
    try {
      const { environment, state, cleanup, limit, offset } = req.query ?? {};
      return res
        .status(httpStatus.OK)
        .json(await this.manager.listRuns({ environment, state, cleanup, limit: limit ?? DEFAULT_PAGE_SIZE, offset: offset ?? 0 }));
    } catch (err) {
      return next(err);
    }
  };

  public stopRun: TypedRequestHandlers['stopRun'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.ACCEPTED).json(await this.manager.stopRun(req.params.runId));
    } catch (err) {
      return next(err);
    }
  };

  public restartRun: TypedRequestHandlers['restartRun'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.CREATED).json(await this.manager.restartRun(req.params.runId, req.body));
    } catch (err) {
      return next(err);
    }
  };

  public getRun: TypedRequestHandlers['getRun'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.manager.getRun(req.params.runId));
    } catch (err) {
      return next(err);
    }
  };
}

export { RunController };
