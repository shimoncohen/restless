import { readFileSync } from 'node:fs';

// Relative to the working directory: the build copies package.json into dist, where the app runs.
export const SERVICE_NAME = (JSON.parse(readFileSync('./package.json', 'utf8')) as { name?: string }).name ?? 'unknown_service';
export const DEFAULT_SERVER_PORT = 80;
export const BYTES_PER_MB = 1_048_576;

export const IGNORED_OUTGOING_TRACE_ROUTES = [/^.*\/v1\/metrics.*$/];
export const IGNORED_INCOMING_TRACE_ROUTES = [/^.*\/docs.*$/];

/* eslint-disable @typescript-eslint/naming-convention */
export const SERVICES = {
  LOGGER: Symbol('Logger'),
  CONFIG: Symbol('Config'),
  TRACER: Symbol('Tracer'),
  METRICS: Symbol('METRICS'),
  APP_CONFIG: Symbol('AppConfig'),
  SCENARIOS: Symbol('Scenarios'),
  PRISMA: Symbol('Prisma'),
  KUBE: Symbol('Kube'),
  WATCHER: Symbol('Watcher'),
  DISCOVERY: Symbol('Discovery'),
  LIVE: Symbol('Live'),
  BREAKPOINT: Symbol('Breakpoint'),
} satisfies Record<string, symbol>;
/* eslint-enable @typescript-eslint/naming-convention */
