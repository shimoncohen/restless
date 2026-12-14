import { readFileSync } from 'node:fs';
import path from 'node:path';

// Read on every call so a rotated Secret applies without a restart.
export function readAuthToken(environment: string, dir = process.env.RESTLESS_AUTH_DIR ?? '/etc/restless/auth'): string | undefined {
  try {
    return readFileSync(path.join(dir, environment, 'token'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}
