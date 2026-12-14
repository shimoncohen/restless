import type { ErrorRequestHandler } from 'express';
import { StatusCodes, getReasonPhrase } from 'http-status-codes';

interface HttpError extends Error {
  status?: number;
  statusCode?: number;
}

class HttpStatusError extends Error implements HttpError {
  public constructor(
    public readonly status: StatusCodes,
    message: string
  ) {
    super(message);
  }
}

// Express tells an error handler apart from other middleware by its four parameters.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const errorHandler: ErrorRequestHandler = (err: HttpError, req, res, next) => {
  const status = err.statusCode ?? err.status ?? StatusCodes.INTERNAL_SERVER_ERROR;
  const body: { message: string; stacktrace?: string } = { message: err.message };
  if (status >= (StatusCodes.INTERNAL_SERVER_ERROR as number)) {
    // pino-http logs the error it finds here with the request.
    res.err = err;
    if (process.env.NODE_ENV === 'production') {
      body.message = getReasonPhrase(StatusCodes.INTERNAL_SERVER_ERROR);
    } else {
      body.stacktrace = err.stack;
    }
  }
  res.status(status).json(body);
};

export { HttpStatusError, errorHandler };
