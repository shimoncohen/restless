import { readFileSync } from 'node:fs';
import type { Application } from 'express';
import { agent, type Response } from 'supertest';
import { parse } from 'yaml';
import type { operations } from '@openapi';
import type { ResponseBody } from '@common/typedRequestHandlers';

interface RequestOptions {
  pathParams?: Record<string, string | number>;
  queryParams?: object;
  requestBody?: unknown;
  headers?: Record<string, string>;
}

type RequestSender = {
  [Op in keyof operations]: (options?: RequestOptions) => Promise<Omit<Response, 'body'> & { body: ResponseBody<operations[Op]> }>;
};

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

// One method per operationId in the spec, sending through supertest; path params are filled in as given, unencoded.
function createRequestSender(specPath: string, app: Application): RequestSender {
  const spec = parse(readFileSync(specPath, 'utf8')) as { paths: Record<string, Record<string, { operationId?: string }>> };
  const sender: Record<string, (options?: RequestOptions) => Promise<Response>> = {};
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const operationId = item[method]?.operationId;
      if (operationId === undefined) {
        continue;
      }
      sender[operationId] = async ({ pathParams = {}, queryParams, requestBody, headers = {} } = {}): Promise<Response> => {
        const url = path.replace(/\{(\w+)\}/g, (_, name: string) => String(pathParams[name] ?? `{${name}}`));
        let request = agent(app)[method](url).set(headers).set('Content-Type', 'application/json');
        if (queryParams !== undefined) {
          request = request.query(queryParams);
        }
        if (requestBody !== undefined) {
          request = request.send(requestBody as object);
        }
        return request;
      };
    }
  }
  return sender as RequestSender;
}

export { createRequestSender };
export type { RequestSender };
