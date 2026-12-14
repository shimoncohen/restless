import { gzipSync } from 'node:zlib';
import { StatusCodes } from 'http-status-codes';
import { BYTES_PER_MB } from '@common/constants';
import { readAuthToken } from '@common/authToken';
import { HttpStatusError } from '@common/errors';
import type { LoadedSource, PreparedSources, RunConfig, RunItemConfig, ScenarioSource, SourceDef, SourceItem } from '@src/scenarios/scenarioSource';

const SOURCE_TIMEOUT_MS = 10_000;
const MAX_ANSWER_MB = 16;
// A ConfigMap holds at most 1 MiB; the rest of the room is for its metadata.
const MAX_SOURCES_BYTES = 1_000_000;

const notFound = (message: string): HttpStatusError => new HttpStatusError(StatusCodes.NOT_FOUND, message);

const causeOf = (err: unknown): string => {
  const { cause } = err as { cause?: { code?: string; message?: string } };
  return cause?.code ?? cause?.message ?? (err as Error).message;
};

function urlOf(base: string, source: SourceDef, token?: string): string {
  const url = new URL(base.replace(/\/$/, '') + source.path);
  for (const [key, value] of Object.entries(source.query ?? {})) url.searchParams.append(key, String(value));
  if (token !== undefined && source.auth?.in === 'query') url.searchParams.append(source.auth.name, token);
  return url.href;
}

/** Reads the answer with a size cap; a redirect is refused so it cannot lead past the allowed-host check. */
async function readAnswer(source: SourceDef, base: string, environment: string, timeoutMs: number): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const post = source.method === 'POST';
  const token = source.auth === undefined ? undefined : readAuthToken(environment);
  if (source.auth !== undefined && token === undefined) throw new Error(`no auth token is mounted for environment "${environment}"`);
  const headers = {
    accept: 'application/json',
    ...(post ? { 'content-type': 'application/json' } : {}),
    ...(token !== undefined && source.auth?.in === 'header' ? { [source.auth.name]: token } : {}),
  };
  try {
    const response = await fetch(urlOf(base, source, token), {
      method: post ? 'POST' : 'GET',
      headers,
      body: post ? JSON.stringify(source.body ?? {}) : undefined,
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${base} answered ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_ANSWER_MB * BYTES_PER_MB) throw new Error(`the answer is over ${MAX_ANSWER_MB} MB`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (err) {
    if (signal.aborted) throw new Error(`no answer within ${timeoutMs} ms`);
    const reason = causeOf(err);
    throw new Error(token === undefined ? reason : reason.replaceAll(token, '***'));
  }
}

function sourceOf(scenarios: ScenarioSource, scenario: string, name: string): SourceDef {
  if (!scenarios.manifests.some((m) => m.name === scenario)) throw notFound(`unknown scenario "${scenario}"`);
  const sources = scenarios.sourcesOf(scenario);
  if (!Object.hasOwn(sources, name)) throw notFound(`scenario ${scenario} has no source "${name}"`);
  return sources[name] as SourceDef;
}

async function fetchSource<T>(
  scenarios: ScenarioSource,
  scenario: string,
  name: string,
  base: string,
  environment: string,
  read: (answer: unknown, source: SourceDef) => T,
  timeoutMs = SOURCE_TIMEOUT_MS
): Promise<T> {
  const source = sourceOf(scenarios, scenario, name);
  try {
    const text = await readAnswer(source, base, environment, timeoutMs);
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new Error('the answer is not JSON');
    }
    return read(answer, source);
  } catch (err) {
    throw new HttpStatusError(StatusCodes.BAD_GATEWAY, `source "${name}" cannot be read: ${(err as Error).message}`);
  }
}

async function fetchSourceItems(
  scenarios: ScenarioSource,
  scenario: string,
  name: string,
  base: string,
  environment: string,
  timeoutMs = SOURCE_TIMEOUT_MS
): Promise<SourceItem[]> {
  return fetchSource(scenarios, scenario, name, base, environment, (answer, source) => scenarios.itemsOf(answer, source), timeoutMs);
}

const badRequest = (message: string): HttpStatusError => new HttpStatusError(StatusCodes.BAD_REQUEST, message);

/** Replaces each picked id the source no longer lists with an unpicked item it does list, in the same place. */
function replaceGone(
  scenarios: ScenarioSource,
  scenario: string,
  prepared: PreparedSources,
  item: RunItemConfig,
  at: number
): { values: RunItemConfig['values']; replaced: string[] } {
  const params = scenarios.manifests.find((m) => m.name === scenario)?.params ?? {};
  const values: Record<string, (string | number)[]> = {};
  const replaced: string[] = [];
  for (const [param, ids] of Object.entries(item.values ?? {})) {
    const name = params[param]?.source;
    const listed = name === undefined ? undefined : prepared.sources[name]?.map((i) => String(i.id));
    if (name === undefined || listed === undefined) {
      values[param] = ids;
      continue;
    }
    const present = new Set(listed);
    const gone = ids.filter((id) => !present.has(String(id)));
    if (gone.length === 0) {
      values[param] = ids;
      continue;
    }
    const picked = new Set(ids.map(String));
    const spare = listed.filter((id) => !picked.has(id));
    if (spare.length < gone.length) {
      throw badRequest(
        `items[${at}]: values.${param}: the source "${name}" no longer lists ${gone.join(', ')} and has no other usable item to take their place`
      );
    }
    values[param] = ids.map((id) => (present.has(String(id)) ? id : (spare.shift() as string)));
    replaced.push(`items[${at}] ${param}: ${gone.join(', ')}`);
  }
  return { values: item.values === undefined ? undefined : values, replaced };
}

interface RunSources {
  items: RunItemConfig[];
  /** The gzipped `{ "<scenario>/<source>": { items, stats, boxes } }` the run's pods read; undefined when no scenario has a source. */
  file: Buffer | undefined;
  replaced: string[];
}

// On a restart a picked item that is gone is replaced by another listed item instead of failing the run.
async function prepareRunSources(scenarios: ScenarioSource, run: RunConfig, restart: boolean, environment: string): Promise<RunSources> {
  const used = [...new Set(run.items.map((item) => item.scenario))].filter((s) => Object.keys(scenarios.sourcesOf(s)).length > 0);
  const prepared = new Map<string, PreparedSources>();
  await Promise.all(
    used.map(async (scenario) => {
      const entries = await Promise.all(
        Object.entries(scenarios.sourcesOf(scenario)).map(async ([name, def]) => {
          const base = run.targets[def.api];
          if (base === undefined) throw badRequest(`source "${name}" of ${scenario}: no target URL for api "${def.api}"`);
          const found = await fetchSource(scenarios, scenario, name, base, environment, (answer, source) => scenarios.loadedOf(answer, source));
          if (found.items.length === 0) {
            throw badRequest(
              `source "${name}" of ${scenario}: ${found.skipped > 0 ? `none of its ${found.skipped} items has a usable id` : 'lists no item'}`
            );
          }
          return [name, found] as const;
        })
      );
      const loaded: Record<string, LoadedSource> = Object.fromEntries(entries);
      try {
        prepared.set(scenario, scenarios.prepareSources(scenario, loaded));
      } catch (err) {
        throw badRequest(`${scenario}: ${(err as Error).message}`);
      }
    })
  );

  const replaced: string[] = [];
  const items = run.items.map((item, at) => {
    const ready = prepared.get(item.scenario);
    if (ready === undefined) return item;
    let current = item;
    if (restart) {
      const swap = replaceGone(scenarios, item.scenario, ready, item, at);
      replaced.push(...swap.replaced);
      current = { ...item, ...(swap.values === undefined ? {} : { values: swap.values }) };
    }
    try {
      scenarios.checkValues(item.scenario, ready, current.values);
    } catch (err) {
      throw badRequest(`items[${at}]: ${(err as Error).message}`);
    }
    return current;
  });

  if (prepared.size === 0) return { items, file: undefined, replaced };
  const out = Object.fromEntries(
    used.flatMap((scenario) => {
      const ready = prepared.get(scenario) as PreparedSources;
      return Object.keys(ready.sources).map((name) => [
        `${scenario}/${name}`,
        { items: ready.sources[name], stats: ready.stats[name], boxes: ready.boxes[name] },
      ]);
    })
  );
  const file = gzipSync(JSON.stringify(out));
  if (file.byteLength > MAX_SOURCES_BYTES) {
    throw badRequest(
      `sources of ${Object.keys(out).join(', ')} are ${file.byteLength} bytes compressed, over ${MAX_SOURCES_BYTES}; narrow the source query (its page size)`
    );
  }
  return { items, file, replaced };
}

export { fetchSourceItems, prepareRunSources, sourceOf, SOURCE_TIMEOUT_MS, MAX_SOURCES_BYTES };
export type { RunSources };
