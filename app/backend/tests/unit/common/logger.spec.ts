import { PassThrough } from 'node:stream';
import express from 'express';
import supertest from 'supertest';
import { describe, it, expect } from 'vitest';
import { accessLog, createLogger } from '@common/logger';

describe('access log', () => {
  it('should log the request without its credential headers or the credentials the response sets', async () => {
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
    const app = express()
      .use(accessLog(createLogger('info', output)))
      .get('/secret', (req, res) => {
        res.setHeader('set-cookie', 'session=response-cookie-value');
        res.setHeader('www-authenticate', 'Bearer realm="response-challenge-value"');
        res.status(401).end();
      });

    await supertest(app)
      .get('/secret')
      .set('authorization', 'Bearer request-token-value')
      .set('cookie', 'session=request-cookie-value')
      .set('x-api-key', 'request-api-key-value')
      .expect(401);

    const log = lines.join('');

    expect(log).toContain('"url":"/secret"');
    expect(log).toContain('"statusCode":401');

    for (const secret of [
      'request-token-value',
      'request-cookie-value',
      'request-api-key-value',
      'response-cookie-value',
      'response-challenge-value',
    ]) {
      expect(log).not.toContain(secret);
    }
  });
});
