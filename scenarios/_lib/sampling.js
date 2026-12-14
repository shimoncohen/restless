import { newRequest, drawnIds, tagsAllowed } from './values.js';

const MIN_PROBES = 100;
const MAX_PROBES = 300;
export const TARGET_VALID = 30;
const PROBE_GAP_MS = 100;
// The cap plus one probe's timeout must stay under the chart's startGraceSec, or the other pods stop waiting for pod 0's setup data.
export const DISCOVERY_CAP_MS = 60000;
export const PROBE_TIMEOUT_MS = 10000;

// Any kind of request can land on a miss, so k6 must not count the declared miss statuses as failed.
export const probeContext = (ctx, sampler) => ctx.as('explore', sampler.missStatuses ?? [], { timeout: PROBE_TIMEOUT_MS });

// Spaces probe starts PROBE_GAP_MS apart (10 req/s); a slow probe is not followed by extra waiting.
export function discover({ sampler, ctx, params, rng, sleep, now }) {
  const probe = probeContext(ctx, sampler);
  const found = { pool: [], poolItems: [], probes: 0, valid: 0, misses: 0, errors: 0 };
  const begun = now();
  // The wall-time cap wins over the minimum, so setup always ends within its timeout.
  while (now() - begun < DISCOVERY_CAP_MS && found.probes < MAX_PROBES && (found.probes < MIN_PROBES || found.pool.length < TARGET_VALID)) {
    const started = now();
    let input;
    let res;
    let verdict = 'error';
    try {
      newRequest(params);
      input = sampler.explore(rng, params);
      res = sampler.send(probe, input, 'explore');
      verdict = sampler.classify(res);
    } catch {
      // a sampler that throws counts as an error, like a failed answer
    }
    found.probes += 1;
    if (verdict === 'valid') {
      if (found.pool.length < TARGET_VALID) {
        found.pool.push(sampler.keep ? sampler.keep(input, res) : input);
        found.poolItems.push(drawnIds(params));
      }
      found.valid += 1;
    } else if (verdict === 'miss') found.misses += 1;
    else found.errors += 1;
    const rest = PROBE_GAP_MS - (now() - started);
    if (rest > 0) sleep(rest / 1000);
  }
  return found;
}

export function pickKind(rng, mix, poolSize) {
  const r = rng() * 100;
  const kind = r < mix.valid ? 'valid' : r < mix.valid + mix.explore ? 'explore' : 'miss';
  return kind === 'valid' && poolSize === 0 ? 'explore' : kind;
}

// poolItems[i] names the source items pool[i] was drawn with; a run item that picked other items cannot reuse it.
export function sampleRequest({ sampler, ctx, params, rng, pool, poolItems = [], mix }) {
  const usable = pool.map((value, i) => [value, poolItems[i]]).filter(([, tags]) => tagsAllowed(params, tags));
  const kind = pickKind(rng, mix, usable.length);
  let input;
  let res;
  let error = true;
  try {
    const [value, tags] = kind === 'valid' ? usable[Math.floor(rng() * usable.length)] : [];
    newRequest(params, tags);
    input = kind === 'valid' ? sampler.near(rng, value, params) : kind === 'explore' ? sampler.explore(rng, params) : sampler.miss(rng, params);
    res = sampler.send(ctx.as(kind, sampler.missStatuses ?? []), input, kind);
    error = sampler.classify(res) === 'error';
  } catch {
    // a sampler that throws counts as an error
  }
  return { kind, input, res, error };
}
