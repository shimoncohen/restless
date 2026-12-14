import type { RequestHandler } from 'express';
import type { operations } from '@openapi';

// A response without a JSON body (an HTML report, a file) leaves the body untyped.
type JsonContent<T> = T extends { content: unknown } ? (T['content'] extends { 'application/json': infer J } ? J : unknown) : never;
type ResponseBody<T> = T extends { responses: unknown }
  ? { [S in keyof T['responses']]: JsonContent<T['responses'][S]> }[keyof T['responses']]
  : never;
type PathParams<T> = T extends { parameters: { path: unknown } } ? T['parameters']['path'] : undefined;
type QueryParams<T> = T extends { parameters: { query?: unknown } } ? T['parameters']['query'] : undefined;
type RequestBody<T> = T extends { requestBody: unknown }
  ? JsonContent<T['requestBody']>
  : T extends { requestBody?: unknown }
    ? JsonContent<T['requestBody']> | undefined
    : undefined;

type TypedRequestHandlers = {
  [Op in keyof operations]: RequestHandler<
    PathParams<operations[Op]>,
    ResponseBody<operations[Op]>,
    RequestBody<operations[Op]>,
    QueryParams<operations[Op]>
  >;
};

export type { ResponseBody, TypedRequestHandlers };
