import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ajv } from 'ajv';
import { parse } from 'yaml';
import type { SafetyLimits } from '@common/appConfig';
import { loadRepos, type ScenarioRepo } from './repos';

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Prisma accepts a type alias as a JSON value, not an interface
type Goals = {
  p95Ms?: number;
  p99Ms?: number;
  errorRate?: number;
  minRate?: number;
  checkRate?: number;
};

interface SourceDef {
  api: string;
  method?: 'GET' | 'POST';
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  auth?: { in: 'header' | 'query'; name: string };
  items: string;
  id: string;
  label?: string;
  fields?: Record<string, string>;
}

interface SourceItem {
  id: string | number;
  label: string;
}

interface TargetSelector {
  labels: Record<string, string>;
  name?: string;
  port?: string | number;
}

interface Manifest {
  name: string;
  service: string;
  specHash?: string;
  params?: Record<string, { type: string; source?: string; within?: string; from?: string }>;
  sources?: Record<string, SourceDef>;
  targets?: Record<string, TargetSelector>;
  endpoints: { method: string; path: string }[];
  writeEnabled?: string[];
  memoryPerVuMi?: number;
  goals: Goals;
}

interface RunItemConfig {
  scenario: string;
  profile: string;
  rate: number;
  durationSec: number;
  goals?: Goals;
  mix?: Mix;
  values?: Record<string, (string | number)[]>;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Prisma accepts a type alias as a JSON value, not an interface
type Mix = {
  valid?: number;
  explore?: number;
  miss?: number;
};

/** The `RESTLESS_RUN` config the k6 entry script reads. */
interface RunConfig {
  runId: string;
  items: RunItemConfig[];
  overall?: Goals;
  targets: Record<string, string>;
  safety: SafetyLimits;
  /** Set once the pods are planned; buildOptions then caps the run's maxVUs at pods * maxVusPerPod. */
  pods?: number;
  maxVusPerPod?: number;
}

interface K6Scenario {
  executor: string;
  rate?: number;
  startRate?: number;
  stages?: { duration: string; target: number }[];
  preAllocatedVUs?: number;
  gracefulStop?: string;
}

interface K6Options {
  scenarios: Record<string, K6Scenario>;
  setupTimeout?: string;
  teardownTimeout?: string;
}

interface BuildFlags {
  goals?: boolean;
  startGraceSec?: number;
}

type Registry = Record<string, { manifest: Manifest; module: object }>;

interface OptionsModule {
  buildOptions: (run: RunConfig, registry: Registry, flags?: BuildFlags) => K6Options;
  itemGoals: (item: RunItemConfig, manifest: Manifest) => Goals;
  safetyFor?: (safety: SafetyLimits, items: { profile: string }[]) => Record<string, ThresholdRule[]>;
}

/** The merged statistics goals are judged on; null where there were no samples. */
interface GoalStats {
  p95Ms: number | null;
  p99Ms: number | null;
  errorRate: number | null;
  achievedRate: number | null;
  checksRate: number | null;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- Prisma accepts a type alias as a JSON value, not an interface
type GoalVerdict = {
  goal: string;
  target: number;
  actual: number | null;
  ok: boolean;
};

interface ThresholdRule {
  threshold: string;
}

interface GoalsModule {
  judgeGoals: (goals: Goals, stats: GoalStats) => GoalVerdict[];
  safetyThresholds: (safety: SafetyLimits) => Record<string, ThresholdRule[]>;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- the export's name in goals.js
  ABORT_DELAY_SEC: number;
}

interface LoadedItem {
  id: string | number;
  label: unknown;
  fields: Record<string, unknown>;
}

interface LoadedSource {
  items: LoadedItem[];
  skipped: number;
}

interface PreparedSources {
  sources: Record<string, LoadedItem[]>;
  stats: Record<string, { items: number; dropped: number }>;
  droppedIds: Record<string, string[]>;
  /** Per source and footprint field, the box of each kept item's footprint, in item order. */
  boxes: Record<string, Record<string, unknown[]>>;
}

interface ItemsModule {
  itemsFrom: (answer: unknown, source: SourceDef) => LoadedSource;
  prepareSources: (manifest: Manifest, loaded: Record<string, LoadedSource>) => PreparedSources;
  checkValues: (manifest: Manifest, sources: Record<string, LoadedItem[]>, values: unknown, droppedIds: Record<string, string[]>) => void;
}

interface ProfilesModule {
  profiles: Record<string, unknown> | null;
}

// requests.js imports k6 modules, so Node cannot load it: here and in scripts/verify-scenarios.mjs validateRun
// sees a stub, and only k6 itself (the verify command's k6 inspect) loads the real module.
const MODULE_STUB = { iterate(): void {}, teardown(): void {} };
const noop = (): void => undefined;
const SAMPLER_STUB = { explore: noop, near: noop, miss: noop, classify: noop, send: noop };
// shortcut: only `export const sampler` is detected, so `export { sampler }` is not; keep in step with scripts/lib/manifests.mjs.
const SAMPLER_EXPORT = /^export\s+const\s+sampler\b/m;

const loadError = (dir: string, file: string, reason: string): Error => new Error(`scenarios dir ${dir}: cannot load ${file}: ${reason}`);

const messageOf = (error: unknown): string => (error as Error).message;

const targetNamesOf = (manifest: Manifest): string[] => [
  ...new Set([manifest.service, ...Object.values(manifest.sources ?? {}).map((source) => source.api)]),
];

// Same wording as scripts/lib/manifests.mjs, so scenarios:verify reports the problem once.
const unknownTargets = (manifest: Manifest): string[] =>
  Object.keys(manifest.targets ?? {})
    .filter((key) => !targetNamesOf(manifest).includes(key))
    .map((key) => `${manifest.name}/manifest.yaml: targets "${key}" is neither the service nor the api of a source`);

async function importFrom<T>(dir: string, file: string): Promise<T> {
  try {
    return (await import(pathToFileURL(join(dir, file)).href)) as T;
  } catch (error) {
    throw loadError(dir, file, messageOf(error));
  }
}

class ScenarioSource {
  private readonly registry: Registry;

  private readonly repoByScenario: Map<string, string>;

  private constructor(
    public readonly manifests: Manifest[],
    private readonly samplers: Set<string>,
    public readonly profileNames: string[],
    public readonly problems: string[],
    private readonly options: OptionsModule,
    private readonly goals: GoalsModule,
    private readonly itemsModule: ItemsModule,
    public readonly repos: ScenarioRepo[]
  ) {
    this.repoByScenario = new Map(repos.flatMap((repo) => repo.scenarios.map((scenario): [string, string] => [scenario, repo.name])));
    this.registry = Object.fromEntries(
      manifests.map((manifest) => [
        manifest.name,
        { manifest, module: samplers.has(manifest.name) ? { ...MODULE_STUB, sampler: SAMPLER_STUB } : MODULE_STUB },
      ])
    );
  }

  /** The seconds at the start of a breakpoint item in which k6 does not abort on a goal. */
  public get abortDelaySec(): number {
    return this.goals.ABORT_DELAY_SEC;
  }

  public static async load(dir: string): Promise<ScenarioSource> {
    const repos = loadRepos(dir);
    const options = await importFrom<OptionsModule>(dir, '_lib/options.js');
    if (typeof options.buildOptions !== 'function') throw loadError(dir, '_lib/options.js', 'buildOptions is not a function');
    if (typeof options.itemGoals !== 'function') throw loadError(dir, '_lib/options.js', 'itemGoals is not a function');
    const goals = await importFrom<GoalsModule>(dir, '_lib/goals.js');
    if (typeof goals.judgeGoals !== 'function') throw loadError(dir, '_lib/goals.js', 'judgeGoals is not a function');
    const itemsModule = await importFrom<ItemsModule>(dir, '_lib/items.js');
    for (const fn of ['itemsFrom', 'prepareSources', 'checkValues'] as const) {
      if (typeof itemsModule[fn] !== 'function') throw loadError(dir, '_lib/items.js', `${fn} is not a function`);
    }
    const { profiles } = await importFrom<ProfilesModule>(dir, '_profiles/index.js');
    if (typeof profiles !== 'object' || profiles === null) throw loadError(dir, '_profiles/index.js', 'profiles is not an object');
    const schemaFile = '_schema/manifest.schema.json';
    let schema: object;
    try {
      schema = JSON.parse(readFileSync(join(dir, schemaFile), 'utf8')) as object;
    } catch (error) {
      throw loadError(dir, schemaFile, messageOf(error));
    }
    const validate = new Ajv({ allErrors: true }).compile<Manifest>(schema);

    const manifests: Manifest[] = [];
    const problems: string[] = [];
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => d.name)
      .sort();
    for (const name of names) {
      const file = join(dir, name, 'manifest.yaml');
      if (!existsSync(file)) {
        problems.push(`${name}: manifest.yaml is missing`);
        continue;
      }
      let manifest: unknown;
      try {
        manifest = parse(readFileSync(file, 'utf8'));
      } catch (error) {
        problems.push(`${name}/manifest.yaml: parse error: ${messageOf(error).split('\n')[0] ?? ''}`);
        continue;
      }
      if (!validate(manifest)) {
        problems.push(`${name}/manifest.yaml: ${(validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`).join('; ')}`);
      } else if (manifest.name !== name) {
        problems.push(`${name}/manifest.yaml: name "${manifest.name}" must match the folder name`);
      } else if (unknownTargets(manifest).length > 0) {
        problems.push(...unknownTargets(manifest));
      } else {
        manifests.push(manifest);
      }
    }
    const hasSamplerExport = (name: string): boolean => {
      const file = join(dir, name, 'requests.js');
      return existsSync(file) && SAMPLER_EXPORT.test(readFileSync(file, 'utf8'));
    };
    const samplers = new Set(manifests.filter((m) => hasSamplerExport(m.name)).map((m) => m.name));
    return new ScenarioSource(manifests, samplers, Object.keys(profiles).sort(), problems, options, goals, itemsModule, repos);
  }

  public repoOf(name: string): string | null {
    return this.repoByScenario.get(name) ?? null;
  }

  /** Whether the scenario exports a sampler, so a request mix applies to it. */
  public hasSampler(name: string): boolean {
    return this.samplers.has(name);
  }

  public sourcesOf(name: string): Record<string, SourceDef> {
    return this.manifests.find((m) => m.name === name)?.sources ?? {};
  }

  public loadedOf(answer: unknown, source: SourceDef): LoadedSource {
    return this.itemsModule.itemsFrom(answer, source);
  }

  public prepareSources(scenario: string, loaded: Record<string, LoadedSource>): PreparedSources {
    return this.itemsModule.prepareSources(this.manifestOf(scenario), loaded);
  }

  public checkValues(scenario: string, prepared: PreparedSources, values: RunItemConfig['values']): void {
    this.itemsModule.checkValues(this.manifestOf(scenario), prepared.sources, values, prepared.droppedIds);
  }

  public itemsOf(answer: unknown, source: SourceDef): SourceItem[] {
    return this.loadedOf(answer, source).items.map(({ id, label }) => ({
      id,
      label: typeof label === 'string' || typeof label === 'number' ? String(label) : String(id),
    }));
  }

  /** Validates the run with the scenarios' own rules and returns the k6 options; throws on an invalid run. */
  public buildOptions(run: RunConfig, flags?: BuildFlags): K6Options {
    return this.options.buildOptions(run, this.registry, flags);
  }

  /** The goals k6 would apply to this item: the manifest's, overridden by the item's. */
  public itemGoals(item: RunItemConfig): Goals {
    const entry = Object.hasOwn(this.registry, item.scenario) ? this.registry[item.scenario] : undefined;
    if (!entry) throw new Error(`unknown scenario "${item.scenario}"`);
    return this.options.itemGoals(item, entry.manifest);
  }

  public judgeGoals(goals: Goals, stats: GoalStats): GoalVerdict[] {
    return this.goals.judgeGoals(goals, stats);
  }

  /** The k6 thresholds of the safety limits, by metric; k6 keys each one's result in the summary by its expression. */
  public safetyThresholds(safety: SafetyLimits, items: { profile: string }[]): Record<string, ThresholdRule[]> {
    // An older runner image has no safetyFor and limits p99 on every item.
    return this.options.safetyFor ? this.options.safetyFor(safety, items) : this.goals.safetyThresholds(safety);
  }

  public memoryPerVuMiOf(name: string): number | undefined {
    return this.manifests.find((m) => m.name === name)?.memoryPerVuMi;
  }

  private manifestOf(scenario: string): Manifest {
    return this.manifests.find((m) => m.name === scenario) as Manifest;
  }
}

export { ScenarioSource, targetNamesOf };
export type {
  TargetSelector,
  Mix,
  Goals,
  SourceDef,
  SourceItem,
  LoadedItem,
  LoadedSource,
  PreparedSources,
  GoalStats,
  GoalVerdict,
  Manifest,
  RunItemConfig,
  RunConfig,
  K6Scenario,
  K6Options,
};
