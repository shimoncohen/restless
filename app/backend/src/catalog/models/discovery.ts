import type { Logger } from 'pino';
import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig, EnvironmentConfig } from '@common/appConfig';
import { BYTES_PER_MB, SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { ApiSource, Prisma, PrismaClient } from '@src/db/prisma/generated/client/client';
import { kubeErrorMessage, type KubeClient, type ServiceTarget } from '@src/kube/kubeClient';
import { apiKey, findEnvironment, instanceKey, lastScans } from './environment';
import { isCurrent, newestVersion } from './instances';
import { endpointsOf, parseSpec, specHash } from './openapiSpec';
import { fetchSpecText } from './specFetcher';

type ScanResult = components['schemas']['scanResult'];
type ScanEntry = ScanResult['apis'][number];
type ApiRequest = components['schemas']['apiRequest'];

interface Instance {
  name: string;
  namespace: string | null;
  service: string | null;
}

interface Candidate {
  source: ApiSource;
  /** A manual API's name, or a scanned Service's label name (see scanApiName). */
  base: string;
  instance: Instance;
  /** Tried in order; the first that gives a valid spec wins. */
  specUrls: { baseUrl: string; specUrl: string }[];
}

interface Found {
  baseUrl: string;
  specUrl: string;
  spec: Record<string, unknown>;
}

const SPEC_PATH = '/docs/api.json';
const MANUAL_INSTANCE = 'manual';
const MS_PER_SEC = 1000;
const FETCH_CONCURRENCY = 8;
const MAX_NAME_LENGTH = 63;
const P2002 = 'P2002';
const API_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** A label that is not a valid API name (a label may hold dots, underscores or capitals) falls back to the Service name. */
const apiNameOf = (svc: ServiceTarget): string =>
  svc.appName !== undefined && svc.appName.length <= MAX_NAME_LENGTH && API_NAME.test(svc.appName) ? svc.appName : svc.name;

/**
 * Unrelated Services often share a label (several charts' nginx), while copies of one API in several namespaces share
 * the label and the spec title too. The name depends only on the instance itself, so it is the same on every scan.
 */
const scanApiName = (base: string, title: unknown): string => {
  const slug =
    typeof title === 'string'
      ? title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
      : '';
  if (slug === '') return base;
  const full = slug === base || slug.startsWith(`${base}-`) ? slug : `${base}-${slug}`;
  const name = full.slice(0, MAX_NAME_LENGTH).replace(/-+$/, '');
  return API_NAME.test(name) ? name : base;
};

const isUniqueViolation = (err: unknown): boolean => (err as { code?: unknown }).code === P2002;

/** A Service whose label changed leaves its old API, and an API left with no Service goes with its endpoints. */
async function dropMovedInstance(tx: Prisma.TransactionClient, environment: string, apiId: number, instance: string): Promise<void> {
  const moved = await tx.apiInstance.findMany({
    where: { name: instance, apiId: { not: apiId }, api: { environment, source: 'scan' } },
    select: { id: true, apiId: true },
  });
  if (moved.length === 0) return;
  await tx.apiInstance.deleteMany({ where: { id: { in: moved.map((m) => m.id) } } });
  await tx.api.deleteMany({ where: { id: { in: moved.map((m) => m.apiId) }, instances: { none: {} } } });
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

@injectable()
class Discovery {
  private readonly running = new Map<string, Promise<ScanResult>>();
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> = Promise.resolve();
  private stopped = true;

  public constructor(
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.KUBE) private readonly kube: KubeClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig
  ) {}

  /** Scans every environment now and then every discovery.scanIntervalSec; 0 leaves only "Scan now". */
  public start(): void {
    if (this.config.discovery.scanIntervalSec === 0) return;
    this.stopped = false;
    this.schedule(0);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.current;
  }

  public async scan(environment: string): Promise<ScanResult> {
    const env = findEnvironment(this.config, environment);
    const running = this.running.get(env.name);
    if (running) return running;
    const scan = this.scanOnce(env).finally(() => this.running.delete(env.name));
    this.running.set(env.name, scan);
    return scan;
  }

  public async deleteApi(environment: string, name: string): Promise<void> {
    const env = findEnvironment(this.config, environment);
    const api = await this.prisma.api.findUnique({ where: apiKey(env.name, name), select: { id: true, source: true } });
    if (!api) throw new HttpStatusError(StatusCodes.NOT_FOUND, `API ${name} not found in ${env.name}`);
    if (api.source !== 'manual')
      throw new HttpStatusError(StatusCodes.CONFLICT, `${name} in ${env.name} was found by a scan; only an API added by hand can be deleted`);
    await this.prisma.api.deleteMany({ where: { id: api.id, source: 'manual' } });
  }

  public async addApi(environment: string, request: ApiRequest): Promise<void> {
    const env = findEnvironment(this.config, environment);
    const { name, baseUrl, specUrl, specText } = request;
    if (specUrl !== undefined && specText !== undefined) throw badRequest('give a spec URL or a spec file, not both');
    if (specText !== undefined && Buffer.byteLength(specText) > maxSpecBytes(this.config))
      throw new HttpStatusError(StatusCodes.REQUEST_TOO_LONG, `the spec is over ${this.config.discovery.maxSpecMb} MB`);
    if (specUrl !== undefined) {
      const host = hostOf(specUrl);
      if (host === undefined) throw badRequest('the spec URL is not a valid URL');
      if (!env.allowedHosts.includes(host)) throw badRequest(`the spec URL's host ${host} is not one of the ${env.name} allowed hosts`);
    }
    const conflict = new HttpStatusError(StatusCodes.CONFLICT, `${env.name} already has an API named ${name}`);
    if (await this.prisma.api.findUnique({ where: apiKey(env.name, name), select: { id: true } })) throw conflict;

    const instance = { name: MANUAL_INSTANCE, namespace: null, service: null };
    if (specUrl === undefined && specText === undefined) {
      try {
        await this.prisma.api.create({
          data: { environment: env.name, name, source: 'manual', instances: { create: { ...instance, baseUrl, lastSeenAt: new Date() } } },
        });
      } catch (err) {
        throw isUniqueViolation(err) ? conflict : err;
      }
      return;
    }
    const text = specText ?? (await this.fetchText(specUrl as string));
    if (typeof text !== 'string') throw badRequest(`cannot fetch the spec: ${text.reason}`);
    const parsed = parseSpec(text);
    if ('reason' in parsed) throw badRequest(`the spec is not usable: ${parsed.reason}`);
    try {
      if ((await this.store(env.name, name, 'manual', { ...instance, baseUrl, specUrl: specUrl ?? null }, parsed.spec)) === 'skipped') throw conflict;
    } catch (err) {
      throw isUniqueViolation(err) ? conflict : err;
    }
    const [failed] = await this.refreshEndpoints(env, name);
    if (failed !== undefined) throw new Error(failed);
  }

  private async scanOnce(env: EnvironmentConfig): Promise<ScanResult> {
    const startedAt = new Date();
    const listed: string[] = [];
    const skipped: ScanEntry[] = [];
    const errors: string[] = [];
    const manual = await this.prisma.api.findMany({
      where: { environment: env.name, source: 'manual' },
      select: { name: true, instances: { select: { name: true, baseUrl: true, specUrl: true } } },
    });
    const manualNames = new Set(manual.map((a) => a.name));
    const candidates: Candidate[] = [];
    for (const api of manual)
      for (const i of api.instances)
        if (i.specUrl !== null) {
          // The allowlist may have changed since the API was added.
          const host = hostOf(i.specUrl);
          if (host === undefined || !env.allowedHosts.includes(host)) {
            skipped.push({
              api: api.name,
              instance: i.name,
              result: 'skipped',
              reason: `the spec URL's host ${host ?? i.specUrl} is not one of the ${env.name} allowed hosts`,
            });
            continue;
          }
          candidates.push({
            source: 'manual',
            base: api.name,
            instance: { name: i.name, namespace: null, service: null },
            specUrls: [{ baseUrl: i.baseUrl, specUrl: i.specUrl }],
          });
        }
    for (const namespace of env.scanNamespaces ?? []) {
      let services;
      try {
        services = await this.kube.listServices(namespace);
      } catch (err) {
        errors.push(`cannot list the Services of namespace ${namespace}: ${kubeErrorMessage(err)}`);
        continue;
      }
      listed.push(namespace);
      for (const svc of services)
        candidates.push({
          source: 'scan',
          base: apiNameOf(svc),
          instance: { name: `${namespace}/${svc.name}`, namespace, service: svc.name },
          specUrls: svc.ports.map(({ baseUrl }) => ({ baseUrl, specUrl: `${baseUrl}${SPEC_PATH}` })),
        });
    }
    // Instances of one API are stored one after another, so two of them never race to create the API.
    const chains = new Map<string, Promise<unknown>>();
    const inTurn = async <T>(api: string, fn: () => Promise<T>): Promise<T> => {
      const run = (chains.get(api) ?? Promise.resolve()).catch(() => undefined).then(fn);
      chains.set(api, run);
      return run;
    };
    let servicesWithoutSpec = 0;
    // Each spec is stored as soon as it is fetched, so at most FETCH_CONCURRENCY specs are held at once.
    const scanned = await mapLimit(candidates, FETCH_CONCURRENCY, async (c): Promise<ScanEntry[]> => {
      let api = c.base;
      try {
        let fetched: Found | { reason: string };
        try {
          fetched = await this.fetchSpec(c.specUrls);
        } catch (err) {
          fetched = { reason: `cannot fetch the spec: ${(err as Error).message}` };
        }
        if ('reason' in fetched) {
          const seen = await this.keepSeen(env.name, c, fetched.reason);
          if (seen === undefined && c.source === 'scan') servicesWithoutSpec++;
          return seen ? [seen] : [];
        }
        const { baseUrl, specUrl, spec } = fetched;
        if (c.source === 'scan')
          api = (await this.keptName(env.name, c)) ?? scanApiName(c.base, (spec.info as { title?: unknown } | null | undefined)?.title);
        if (c.source === 'scan' && manualNames.has(api))
          return [{ api, instance: c.instance.name, result: 'skipped', reason: `an API added by hand in ${env.name} is named ${api}` }];
        const result = await inTurn(api, async () => this.store(env.name, api, c.source, { ...c.instance, baseUrl, specUrl }, spec));
        return [
          { api, instance: c.instance.name, result, reason: result === 'skipped' ? `an API added by hand in ${env.name} is named ${api}` : null },
        ];
      } catch (err) {
        // The instance keeps its previous state; the other instances and the bookkeeping below must still run.
        this.logger.error({ msg: 'cannot save an instance', environment: env.name, api, instance: c.instance.name, err });
        return [{ api, instance: c.instance.name, result: 'error', reason: 'cannot store the instance' }];
      }
    });
    // Recorded only after every instance of the namespace was touched, so no instance looks gone in between.
    for (const namespace of listed)
      await this.prisma.namespaceScan.upsert({
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma names a compound key after its fields
        where: { environment_namespace: { environment: env.name, namespace } },
        create: { environment: env.name, namespace, scannedAt: startedAt },
        update: { scannedAt: startedAt },
      });
    errors.push(...(await this.refreshEndpoints(env)));
    const apis = [...scanned.flat(), ...skipped].sort((a, b) => a.api.localeCompare(b.api) || a.instance.localeCompare(b.instance));
    return { apis, errors, servicesWithoutSpec };
  }

  private async fetchSpec(specUrls: Candidate['specUrls']): Promise<Found | { reason: string }> {
    const reasons: string[] = [];
    for (const { baseUrl, specUrl } of specUrls) {
      const text = await this.fetchText(specUrl);
      const parsed = typeof text === 'string' ? parseSpec(text) : text;
      if ('spec' in parsed) return { baseUrl, specUrl, spec: parsed.spec };
      reasons.push(typeof text === 'string' ? `${specUrl}: ${parsed.reason}` : parsed.reason);
    }
    return { reason: reasons.join('; ') || 'the Service has no TCP port' };
  }

  /**
   * The Service is still there, so an instance stored before stays current with the spec it had. Found by instance
   * name, since the API name of a scanned Service comes from the spec that failed; only the newest row, as an older one
   * under another API is left from a label change.
   */
  private async keepSeen(environment: string, c: Candidate, reason: string): Promise<ScanEntry | undefined> {
    const api = c.source === 'manual' ? { environment, name: c.base } : { environment, source: c.source };
    const seen = await this.prisma.apiInstance.findFirst({
      where: { name: c.instance.name, api },
      orderBy: { lastSeenAt: 'desc' },
      select: { id: true, api: { select: { name: true } } },
    });
    if (!seen) return undefined;
    await this.prisma.apiInstance.update({ where: { id: seen.id }, data: { lastSeenAt: new Date() } });
    return { api: seen.api.name, instance: c.instance.name, result: 'noSpec', reason };
  }

  /** A stored instance keeps its API name while its label stays the same, so its scenarios stay bound when the spec title changes. */
  private async keptName(environment: string, c: Candidate): Promise<string | undefined> {
    const names = [{ name: c.base }, { name: { startsWith: `${c.base}-` } }];
    const seen = await this.prisma.apiInstance.findFirst({
      // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma's operator name
      where: { name: c.instance.name, api: { environment, source: 'scan', OR: names } },
      orderBy: { lastSeenAt: 'desc' },
      select: { api: { select: { name: true } } },
    });
    return seen?.api.name;
  }

  private async fetchText(url: string): Promise<string | { reason: string }> {
    const fetched = await fetchSpecText(url, this.config.discovery.fetchTimeoutSec * MS_PER_SEC, maxSpecBytes(this.config));
    return 'text' in fetched ? fetched.text : fetched;
  }

  /** An unchanged spec only moves lastSeenAt. 'skipped': the name belongs to an API of the other source. */
  private async store(
    environment: string,
    name: string,
    source: ApiSource,
    fields: Instance & { baseUrl: string; specUrl: string | null },
    spec: Record<string, unknown>
  ): Promise<'new' | 'changed' | 'unchanged' | 'skipped'> {
    const hash = specHash(spec);
    const lastSeenAt = new Date();
    return this.prisma.$transaction(async (tx) => {
      const api = await tx.api.upsert({
        where: apiKey(environment, name),
        create: { environment, name, source },
        update: {},
        select: { id: true, source: true },
      });
      // A manual add can land between a scan reading the manual names and storing here.
      if (api.source !== source) return 'skipped';
      const where = instanceKey(api.id, fields.name);
      const existing = await tx.apiInstance.findUnique({ where, select: { specHash: true } });
      if (source === 'scan') await dropMovedInstance(tx, environment, api.id, fields.name);
      if (existing?.specHash === hash) {
        await tx.apiInstance.update({ where, data: { ...fields, lastSeenAt } });
        return 'unchanged';
      }
      // A version another instance already runs keeps the time it was first seen, so an old release never counts as newest.
      const sameVersion = await tx.apiInstance.findFirst({ where: { apiId: api.id, specHash: hash }, select: { specFirstSeenAt: true } });
      const data = { ...fields, specHash: hash, specFirstSeenAt: sameVersion?.specFirstSeenAt ?? lastSeenAt, lastSeenAt };
      const { id } = await tx.apiInstance.upsert({ where, create: { apiId: api.id, ...data }, update: data, select: { id: true } });
      // Prisma's typed Json write rounds numbers to 16 significant digits, so the stored spec would no longer match specHash.
      // Drop this once a Prisma upgrade passes the 17-digit spec test.
      await tx.$executeRaw`UPDATE restless.api_instances SET spec = ${JSON.stringify(spec)}::jsonb WHERE id = ${id}`;
      return existing ? 'changed' : 'new';
    });
  }

  /** Keeps each API's endpoints on its newest spec version among the current instances. */
  private async refreshEndpoints(env: EnvironmentConfig, name?: string): Promise<string[]> {
    const errors: string[] = [];
    const scans = await lastScans(this.prisma, env.name);
    const current = (i: { name: string; namespace: string | null; lastSeenAt: Date }): boolean => isCurrent(i, env.scanNamespaces ?? [], scans);
    const apis = await this.prisma.api.findMany({
      where: { environment: env.name, ...(name === undefined ? {} : { name }) },
      select: {
        id: true,
        name: true,
        specHash: true,
        instances: { select: { id: true, name: true, namespace: true, lastSeenAt: true, specHash: true, specFirstSeenAt: true } },
      },
    });
    for (const api of apis) {
      try {
        const newest = newestVersion(api.instances, current);
        if (!newest || newest.specHash === api.specHash) continue;
        const { spec } = await this.prisma.apiInstance.findUniqueOrThrow({ where: { id: newest.id }, select: { spec: true } });
        await this.prisma.$transaction([
          this.prisma.api.update({ where: { id: api.id }, data: { specHash: newest.specHash } }),
          this.prisma.endpoint.deleteMany({ where: { apiId: api.id } }),
          this.prisma.endpoint.createMany({ data: endpointsOf(spec as Record<string, unknown>).map((e) => ({ ...e, apiId: api.id })) }),
        ]);
      } catch (err) {
        this.logger.error({ msg: 'cannot rebuild the endpoints', environment: env.name, api: api.name, err });
        errors.push(`cannot rebuild the endpoints of ${api.name}: database error`);
      }
    }
    return errors;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.current = this.scanAll().finally(() => {
        if (!this.stopped) this.schedule(this.config.discovery.scanIntervalSec * MS_PER_SEC);
      });
    }, delayMs);
  }

  private async scanAll(): Promise<void> {
    for (const { name } of this.config.environments) {
      try {
        const { apis, errors } = await this.scan(name);
        const changed = apis.filter((a) => a.result === 'new' || a.result === 'changed').map((a) => a.instance);
        this.logger.info({ msg: 'scan done', environment: name, instances: apis.length, changed, errors });
      } catch (err) {
        this.logger.error({ msg: 'scan failed', environment: name, err });
      }
    }
  }
}

const maxSpecBytes = (config: AppConfig): number => config.discovery.maxSpecMb * BYTES_PER_MB;

const hostOf = (url: string): string | undefined => {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
};

const badRequest = (message: string): HttpStatusError => new HttpStatusError(StatusCodes.BAD_REQUEST, message);

export { Discovery, mapLimit, scanApiName };
