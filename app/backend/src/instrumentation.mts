// Loaded with node's --import flag so tracing starts before the app; no other file may import it.
import { isMainThread } from 'node:worker_threads';
import { startTracing } from './common/tracing.js';
import { getConfig, initConfig } from './common/config.js';

if (isMainThread) {
  initConfig();
  startTracing(getConfig().telemetry.tracing);
}
