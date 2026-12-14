import type { NextFunction, Request, Response } from 'express';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpStatusError, errorHandler } from '@common/errors';

const send = (err: Error): { status: number; body: unknown; logged: unknown } => {
  const res = { err: undefined as unknown, statusCode: 0, body: undefined as unknown };
  const response = Object.assign(res, {
    status: (code: number) => {
      res.statusCode = code;
      return response;
    },
    json: (body: unknown) => {
      res.body = body;
      return response;
    },
  });
  errorHandler(err, {} as Request, response as unknown as Response, vi.fn() as NextFunction);
  return { status: res.statusCode, body: res.body, logged: res.err };
};

describe('errorHandler', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should answer with the error status and message, and leave a client error out of the request log', () => {
    expect(send(new HttpStatusError(404, 'run x not found'))).toEqual({ status: 404, body: { message: 'run x not found' }, logged: undefined });
    expect(send(Object.assign(new Error('bad'), { statusCode: 400, status: 409 })).status).toBe(400);
  });

  it('should answer 500 with the stack outside production, and hand the error to the request log', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const err = new Error('boom');

    expect(send(err)).toEqual({ status: 500, body: { message: 'boom', stacktrace: err.stack }, logged: err });
  });

  it('should hide the message and stack of a server error in production', () => {
    vi.stubEnv('NODE_ENV', 'production');

    expect(send(new HttpStatusError(503, 'db password wrong')).body).toEqual({ message: 'Internal Server Error' });
  });
});
