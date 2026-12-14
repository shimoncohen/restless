import { ApiError, type Api, type ApiRequest, type CoverageStatus, type ScanResult, type ScenarioRepo } from './api';
import type { Tone } from './runState';

export const STATUS_TONE: Record<CoverageStatus, Tone> = { ok: 'success', outdated: 'warning', missing: 'error' };
export const STATUS_LABEL: Record<CoverageStatus, string> = { ok: 'Up to date', outdated: 'Outdated', missing: 'Missing scenarios' };

/** The skill a developer runs in Claude Code to bring the API's scenarios up to date; none when they are. */
export function skillCommand(api: Pick<Api, 'name' | 'status'>): string | undefined {
  if (api.status === 'outdated') return `/update-stale-scenarios ${api.name}`;
  if (api.status === 'missing') return `/generate-scenarios ${api.name}`;
  return undefined;
}

type ScanEntry = ScanResult['apis'][number];

const RESULT_WORDS: [ScanEntry['result'], string][] = [
  ['new', 'new'],
  ['changed', 'changed'],
  ['unchanged', 'unchanged'],
  ['noSpec', 'whose spec failed to load'],
  ['skipped', 'skipped'],
  ['error', 'failed'],
];

export function scanSummary(result: ScanResult): string {
  const { servicesWithoutSpec: noSpec } = result;
  if (result.apis.length === 0 && noSpec === 0) return 'The scan found no APIs.';
  const parts = RESULT_WORDS.map(([key, word]) => [result.apis.filter((a) => a.result === key).length, word] as const)
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`);
  if (noSpec > 0) parts.push(`${noSpec} ${noSpec === 1 ? 'Service' : 'Services'} without a spec skipped`);
  return `Scan done: ${parts.join(', ')}.`;
}

/** One line per instance that failed, was skipped or had no usable spec for a stated reason. */
export function scanProblems(result: ScanResult): string[] {
  return result.apis
    .filter((a) => a.result === 'error' || a.result === 'skipped' || (a.result === 'noSpec' && a.reason !== null))
    .map((a) => `${a.api} ${a.instance}: ${a.reason ?? (a.result === 'error' ? 'failed' : 'skipped')}`);
}

export const ENDPOINT_LABEL: Record<CoverageStatus, string> = { ok: 'Covered', outdated: 'Outdated', missing: 'No scenario' };

const LIST_FAILED = /^cannot list the Services of namespace (\S+): HTTP (\d+)\b/;

export function scanError(raw: string): { short: string; raw?: string } {
  const m = LIST_FAILED.exec(raw);
  if (!m) return { short: raw };
  const [, namespace, code] = m;
  const why = code === '403' || code === '401' ? `: no permission (HTTP ${code})` : ` (HTTP ${code})`;
  return { short: `Cannot list Services in ${namespace}${why}`, raw };
}

export type AddApiField = 'name' | 'baseUrl' | 'specUrl' | 'specText';

export interface AddApiProblem {
  message: string;
  field?: AddApiField;
}

export function addApiProblem(err: unknown): AddApiProblem {
  if (err instanceof ApiError && err.status === 413) return { message: 'The spec file is too large. Use a smaller file, or give its URL instead.', field: 'specText' };
  if (err instanceof ApiError && err.status === 409) return { message: err.message, field: 'name' };
  return { message: err instanceof Error ? err.message : String(err) };
}

export type SpecSource = 'none' | 'url' | 'file';

export interface AddApiForm {
  name: string;
  baseUrl: string;
  source: SpecSource;
  specUrl: string;
  specText: string;
}

export const emptyAddApiForm = (): AddApiForm => ({ name: '', baseUrl: '', source: 'url', specUrl: '', specText: '' });

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAME = 63;
const MAX_URL = 2048;
const HTTP_URL = /^https?:\/\/\S+$/;

/** The message to show, or undefined when the form can be sent. */
export function checkAddApi(form: AddApiForm): AddApiProblem | undefined {
  const name = form.name.trim();
  const baseUrl = form.baseUrl.trim();
  const specUrl = form.specUrl.trim();
  if (!NAME.test(name)) return { field: 'name', message: 'The name must be lowercase letters, digits and dashes, starting with a letter or digit.' };
  if (name.length > MAX_NAME) return { field: 'name', message: `The name must be at most ${MAX_NAME} characters.` };
  if (!HTTP_URL.test(baseUrl)) return { field: 'baseUrl', message: 'The base URL must start with http:// or https://.' };
  if (baseUrl.length > MAX_URL) return { field: 'baseUrl', message: `The base URL must be at most ${MAX_URL} characters.` };
  if (form.source === 'url' && !HTTP_URL.test(specUrl)) return { field: 'specUrl', message: 'The spec URL must start with http:// or https://.' };
  if (form.source === 'url' && specUrl.length > MAX_URL) return { field: 'specUrl', message: `The spec URL must be at most ${MAX_URL} characters.` };
  if (form.source === 'file' && form.specText === '') return { field: 'specText', message: 'Choose a spec file.' };
  return undefined;
}

export const validateAddApi = (form: AddApiForm): string | undefined => checkAddApi(form)?.message;

export function buildApiRequest(form: AddApiForm): ApiRequest {
  const base = { name: form.name.trim(), baseUrl: form.baseUrl.trim() };
  if (form.source === 'url') return { ...base, specUrl: form.specUrl.trim() };
  if (form.source === 'file') return { ...base, specText: form.specText };
  return base;
}

export const shortHash = (hash: string | null): string => (hash === null ? '–' : hash.replace(/^sha256:/, '').slice(0, 12));

/** The stored spec of one instance, as the skills read it. */
export const specHref = (environment: string, api: string, instance: string): string =>
  `/environments/${encodeURIComponent(environment)}/apis/${encodeURIComponent(api)}/spec?instance=${encodeURIComponent(instance)}`;

/** Counts current instances only; gone ones are added as "K gone". */
export function instancesLabel(api: Pick<Api, 'instanceCount' | 'versionCount' | 'goneCount'>): string {
  const parts = [`${api.instanceCount} ${api.instanceCount === 1 ? 'instance' : 'instances'}`];
  if (api.versionCount > 1) parts.push(`${api.versionCount} spec versions`);
  if (api.goneCount > 0) parts.push(`${api.goneCount} gone`);
  return parts.join(', ');
}

/** A git URL that is not http(s), such as an ssh one, cannot open in a browser tab, so the repo shows as plain text. */
export function repoLinkTarget(repo: string | null, repos: ScenarioRepo[] | undefined): { name: string; href?: string } | null {
  if (repo === null) return null;
  const gitUrl = repos?.find((r) => r.name === repo)?.gitUrl;
  return gitUrl !== undefined && /^https?:\/\//.test(gitUrl) ? { name: repo, href: gitUrl } : { name: repo };
}

export const repoOfScenario = (scenario: string, repos: ScenarioRepo[] | undefined): string | null =>
  repos?.find((r) => r.scenarios.includes(scenario))?.name ?? null;

export const runLink = (scenario: string): string => `/new?scenario=${encodeURIComponent(scenario)}`;
