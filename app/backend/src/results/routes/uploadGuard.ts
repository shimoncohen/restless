import type { RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { HttpStatusError } from '@common/errors';
import type { UploadManager } from '../models/uploadManager';

const SETUP_PATH = '/runs/:runId/pods/:pod/setup';
const REQUESTS_PART_PATH = '/runs/:runId/pods/:pod/artifacts/requests/:part';
const UPLOAD_PATHS = [
  '/runs/:runId/pods/:pod/artifacts/:kind',
  REQUESTS_PART_PATH,
  '/runs/:runId/pods/:pod/complete',
  SETUP_PATH,
  '/runs/:runId/pods/:pod/load-done',
  '/runs/:runId/pods/:pod/teardown',
];

const authenticateUpload =
  (uploads: UploadManager): RequestHandler =>
  (req, _res, next) => {
    const { runId, pod } = req.params as { runId: string; pod: string };
    uploads.authorize(runId, Number(pod), req.headers.authorization).then(() => next(), next);
  };

const limitDeclaredSize =
  (maxBytes: number): RequestHandler =>
  (req, _res, next) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    next(declared > maxBytes ? new HttpStatusError(StatusCodes.REQUEST_TOO_LONG, `the file is larger than ${maxBytes} bytes`) : undefined);
  };

const limitRequestsBudget =
  (uploads: UploadManager): RequestHandler =>
  (req, _res, next) => {
    const { runId, pod, part } = req.params as { runId: string; pod: string; part: string };
    // Runs before the OpenAPI validator, which would refuse it.
    if (!/^\d+$/.test(part))
      return next(new HttpStatusError(StatusCodes.BAD_REQUEST, `part must be a non-negative integer, got ${JSON.stringify(part)}`));
    uploads.checkRequestsBudget(runId, Number(pod), Number(part), Number(req.headers['content-length'] ?? 0)).then(() => next(), next);
  };

export { SETUP_PATH, REQUESTS_PART_PATH, UPLOAD_PATHS, authenticateUpload, limitDeclaredSize, limitRequestsBudget };
