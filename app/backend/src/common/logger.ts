import type { RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { pino, type DestinationStream, type Logger } from 'pino';
import { pinoHttp } from 'pino-http';

const SECRET_HEADERS = [
  ...['authorization', 'cookie', 'x-api-key', 'proxy-authorization'].map((h) => `req.headers["${h}"]`),
  ...['set-cookie', 'www-authenticate'].map((h) => `res.headers["${h}"]`),
];

function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino({ level, formatters: { level: (label) => ({ level: label }) }, redact: { paths: SECRET_HEADERS, remove: true } }, destination);
}

function accessLog(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    customLogLevel: (req, res, err) => (err !== undefined || res.statusCode >= (StatusCodes.BAD_REQUEST as number) ? 'error' : 'info'),
  });
}

export { accessLog, createLogger };
