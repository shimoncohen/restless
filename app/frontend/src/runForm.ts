import type { Goals, Run, RunItem, RunRequest, Scenario, ScenarioTargets } from './api';

type Mix = NonNullable<RunItem['mix']>;

export interface GoalsForm {
  p95Ms: string;
  p99Ms: string;
  errorRatePct: string;
  minRate: string;
  checkRatePct: string;
}

export const DURATION_UNITS = { s: 1, m: 60, h: 3600 } as const;
export type DurationUnit = keyof typeof DURATION_UNITS;

export const MIX_KINDS = ['valid', 'explore', 'miss'] as const;
export type MixForm = Record<(typeof MIX_KINDS)[number], string>;

export interface ItemForm {
  scenario: string;
  profile: string;
  rate: string;
  duration: string;
  durationUnit: DurationUnit;
  goals: GoalsForm;
  mix: MixForm;
  values: Record<string, string[]>;
}

export interface RunForm {
  environment: string;
  items: ItemForm[];
  overall: GoalsForm;
  targets: Record<string, string>;
  startedBy: string;
  confirmEnvironment: string;
}

export const emptyGoals = (): GoalsForm => ({ p95Ms: '', p99Ms: '', errorRatePct: '', minRate: '', checkRatePct: '' });

export const emptyMix = (): MixForm => ({ valid: '', explore: '', miss: '' });

export const emptyItem = (scenario = '', profile = 'load'): ItemForm => ({ scenario, profile, rate: '', duration: '', durationUnit: 'm', goals: emptyGoals(), mix: emptyMix(), values: {} });

export const withScenario = (item: ItemForm, scenario: string): ItemForm => ({ ...item, scenario, mix: emptyMix(), values: {} });

export const durationSecOf = (item: Pick<ItemForm, 'duration' | 'durationUnit'>): number => Number(item.duration) * DURATION_UNITS[item.durationUnit];

function durationToForm(seconds: number): Pick<ItemForm, 'duration' | 'durationUnit'> {
  const unit: DurationUnit = seconds % 3600 === 0 ? 'h' : seconds % 60 === 0 ? 'm' : 's';
  return { duration: String(seconds / DURATION_UNITS[unit]), durationUnit: unit };
}

// A scenario's target is keyed by the scenario's name, a source's by its API, which several scenarios may read.
export function targetOptionsOf(scenarios: Pick<Scenario, 'name' | 'service' | 'sources'>[], found: Record<string, ScenarioTargets>): Record<string, string[]> {
  const options: Record<string, string[]> = {};
  for (const [name, { targets }] of Object.entries(found)) {
    const scenario = scenarios.find((s) => s.name === name);
    if (!scenario) continue;
    options[name] = targets[scenario.service] ?? [];
    for (const { api } of scenario.sources) options[api] = [...new Set([...(options[api] ?? []), ...(targets[api] ?? [])])];
  }
  return options;
}

// Only an unset target is filled: a cleared field holds '' and stays empty.
export function withSingleTargets(targets: Record<string, string>, optionsByName: Record<string, string[]>): Record<string, string> {
  const filled = Object.entries(optionsByName).filter(([name, options]) => targets[name] === undefined && options.length === 1);
  return filled.length === 0 ? targets : { ...targets, ...Object.fromEntries(filled.map(([name, options]) => [name, options[0] as string])) };
}

type WithSources = Pick<Scenario, 'name' | 'sources'>;

export const sourceApisOf = (form: RunForm, scenarios: WithSources[]): string[] => [
  ...new Set(form.items.flatMap((item) => scenarios.find((s) => s.name === item.scenario)?.sources.map((source) => source.api) ?? [])),
];

const num = (text: string): number | undefined => {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : Number(trimmed);
};

const fraction = (percent: number | undefined): number | undefined => (percent === undefined ? undefined : Number((percent / 100).toFixed(6)));

export function goalsFromForm(form: GoalsForm): Goals | undefined {
  const goals: Goals = {
    p95Ms: num(form.p95Ms),
    p99Ms: num(form.p99Ms),
    errorRate: fraction(num(form.errorRatePct)),
    minRate: num(form.minRate),
    checkRate: fraction(num(form.checkRatePct)),
  };
  const defined = Object.fromEntries(Object.entries(goals).filter(([, value]) => value !== undefined)) as Goals;
  return Object.keys(defined).length > 0 ? defined : undefined;
}

export function goalsToForm(goals: Goals | undefined): GoalsForm {
  const text = (value: number | undefined, scale = 1): string => (value === undefined ? '' : String(Number((value * scale).toFixed(6))));
  return {
    p95Ms: text(goals?.p95Ms),
    p99Ms: text(goals?.p99Ms),
    errorRatePct: text(goals?.errorRate, 100),
    minRate: text(goals?.minRate),
    checkRatePct: text(goals?.checkRate, 100),
  };
}

function mixFromForm(form: MixForm): Mix | undefined {
  const filled = MIX_KINDS.filter((kind) => form[kind].trim() !== '').map((kind) => [kind, Number(form[kind])]);
  return filled.length > 0 ? (Object.fromEntries(filled) as Mix) : undefined;
}

function mixProblem(form: MixForm): string | undefined {
  const given = MIX_KINDS.filter((kind) => form[kind].trim() !== '').map((kind) => Number(form[kind]));
  if (given.some((n) => !Number.isInteger(n) || n < 0 || n > 100)) return 'each mix share must be a whole number from 0 to 100.';
  const total = given.reduce((sum, n) => sum + n, 0);
  if (total > 100) return `the mix adds up to ${total}, over 100.`;
  if (given.length === MIX_KINDS.length && total !== 100) return `the mix must add up to 100 when all three shares are given, not ${total}.`;
  return undefined;
}

export function buildRunRequest(form: RunForm, isProd: boolean, scenarios: WithSources[]): RunRequest {
  const targets: Record<string, string> = {};
  for (const item of form.items) targets[item.scenario] = (form.targets[item.scenario] ?? '').trim();
  for (const api of sourceApisOf(form, scenarios)) targets[api] = (form.targets[api] ?? '').trim();
  const overall = goalsFromForm(form.overall);
  return {
    environment: form.environment,
    items: form.items.map((item) => {
      const goals = goalsFromForm(item.goals);
      const mix = mixFromForm(item.mix);
      const picked = Object.entries(item.values).filter(([, ids]) => ids.length > 0);
      return {
        scenario: item.scenario,
        profile: item.profile,
        rate: Number(item.rate),
        durationSec: durationSecOf(item),
        ...(goals ? { goals } : {}),
        ...(mix ? { mix } : {}),
        ...(picked.length > 0 ? { values: Object.fromEntries(picked) } : {}),
      };
    }),
    ...(overall ? { overall } : {}),
    targets,
    startedBy: form.startedBy.trim(),
    ...(isProd ? { confirmEnvironment: form.confirmEnvironment.trim() } : {}),
  };
}

/** The first problem the browser can see; the API still checks everything and its message is shown as it is. */
export function validateRunForm(form: RunForm, scenarios: WithSources[]): string | undefined {
  if (form.environment === '') return 'Choose an environment.';
  if (form.startedBy.trim() === '') return 'Enter who starts the run.';
  if (form.items.length === 0) return 'Add at least one item.';
  for (const [index, item] of form.items.entries()) {
    const label = `Item ${index + 1}`;
    if (item.scenario === '') return `${label}: choose a scenario.`;
    if (!Number.isInteger(Number(item.rate)) || Number(item.rate) < 1) return `${label}: the peak rate must be a whole number of at least 1.`;
    if (!Number.isInteger(Number(item.duration)) || Number(item.duration) < 1) return `${label}: the duration must be a whole number of at least 1.`;
    const mix = mixProblem(item.mix);
    if (mix) return `${label}: ${mix}`;
    if (!/^https?:\/\/\S+$/.test((form.targets[item.scenario] ?? '').trim())) return `${label}: the target must be an http or https URL.`;
  }
  for (const api of sourceApisOf(form, scenarios)) {
    if (!/^https?:\/\/\S+$/.test((form.targets[api] ?? '').trim())) return `The target of ${api}, where the scenario reads its values from, must be an http or https URL.`;
  }
  return undefined;
}

export function formFromRun(run: Run): RunForm {
  return {
    environment: run.environment,
    items: run.items.map((item) => ({
      scenario: item.scenario,
      profile: item.profile,
      rate: String(item.rate),
      ...durationToForm(item.durationSec),
      goals: goalsToForm(item.goals),
      mix: Object.fromEntries(MIX_KINDS.map((kind) => [kind, item.mix?.[kind] === undefined ? '' : String(item.mix[kind])])) as MixForm,
      values: Object.fromEntries(Object.entries(item.values ?? {}).map(([param, ids]) => [param, ids.map(String)])),
    })),
    overall: goalsToForm(run.overall),
    targets: { ...run.targets },
    startedBy: run.startedBy,
    confirmEnvironment: '',
  };
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const TARGETS_KEY = 'restless.targetsByEnvironment';
const STARTED_BY_KEY = 'restless.startedBy';

function read(key: string, storage?: Pick<Storage, 'getItem'>): string | null {
  try {
    return (storage ?? localStorage).getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string, storage?: Store): void {
  try {
    (storage ?? localStorage).setItem(key, value);
  } catch {
    // Remembering is a convenience; a blocked store must not stop a run.
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function loadAllTargets(storage?: Pick<Storage, 'getItem'>): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(read(TARGETS_KEY, storage) ?? '{}');
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function loadTargets(environment: string, storage?: Pick<Storage, 'getItem'>): Record<string, string> {
  const saved = loadAllTargets(storage)[environment];
  return isObject(saved) ? (saved as Record<string, string>) : {};
}

export const saveTargets = (environment: string, targets: Record<string, string>, storage?: Store): void =>
  write(TARGETS_KEY, JSON.stringify({ ...loadAllTargets(storage), [environment]: { ...loadTargets(environment, storage), ...targets } }), storage);

export const targetsForEnvironment = (environment: string, typed: Record<string, Record<string, string>>, storage?: Pick<Storage, 'getItem'>): Record<string, string> =>
  typed[environment] ?? loadTargets(environment, storage);

export const loadStartedBy = (storage?: Pick<Storage, 'getItem'>): string => read(STARTED_BY_KEY, storage) ?? '';

export const saveStartedBy = (name: string, storage?: Store): void => write(STARTED_BY_KEY, name, storage);
