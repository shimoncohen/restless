import type { Manifest } from '@src/scenarios/scenarioSource';

type ApiStatus = 'ok' | 'outdated' | 'missing';
type ScenarioStatus = 'ok' | 'outdated';

interface Coverage {
  status: ApiStatus;
  missingCount: number;
  scenarios: { name: string; specHash: string | null; status: ScenarioStatus }[];
  endpoints: { status: ApiStatus; scenarios: string[] }[];
}

const key = (e: { method: string; path: string }): string => `${e.method} ${e.path}`;

/**
 * A scenario is outdated when any instance of the API runs another spec version than the one it was generated from;
 * one without a spec hash (hand-written, or from cURL or HAR) never is. An endpoint is missing when no scenario covers it.
 * Outdated wins over missing on the API, because the update skill has to run before the generate skill.
 */
function coverage(api: { specHashes: string[]; endpoints: { method: string; path: string }[] }, manifests: Manifest[]): Coverage {
  const scenarios = manifests.map((m) => {
    const status: ScenarioStatus = m.specHash !== undefined && api.specHashes.some((hash) => hash !== m.specHash) ? 'outdated' : 'ok';
    return { name: m.name, specHash: m.specHash ?? null, status };
  });
  const statusOf = new Map(scenarios.map((s) => [s.name, s.status]));
  const endpoints = api.endpoints.map((e) => {
    const covering = manifests.filter((m) => m.endpoints.some((c) => key(c) === key(e))).map((m) => m.name);
    const status: ApiStatus = covering.length === 0 ? 'missing' : covering.some((name) => statusOf.get(name) === 'ok') ? 'ok' : 'outdated';
    return { status, scenarios: covering };
  });
  const missingCount = endpoints.filter((e) => e.status === 'missing').length;
  const status: ApiStatus =
    scenarios.length === 0 ? 'missing' : scenarios.some((s) => s.status === 'outdated') ? 'outdated' : missingCount > 0 ? 'missing' : 'ok';
  return { status, missingCount, scenarios, endpoints };
}

export { coverage };
export type { ApiStatus, Coverage };
