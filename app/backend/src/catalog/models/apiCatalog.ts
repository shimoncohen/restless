import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { Api, ApiInstance, Endpoint, PrismaClient } from '@src/db/prisma/generated/client/client';
import type { Manifest, ScenarioSource } from '@src/scenarios/scenarioSource';
import { coverage } from './coverage';
import { apiKey, findEnvironment, lastScans } from './environment';
import { isCurrent } from './instances';

type ApiView = components['schemas']['api'];
type ApiDetailView = components['schemas']['apiDetail'];
type InstanceSpecView = components['schemas']['instanceSpec'];
type ApiRow = Api & { instances: Omit<ApiInstance, 'spec'>[]; endpoints: Endpoint[] };

const withRelations = {
  instances: { omit: { spec: true }, orderBy: { name: 'asc' } },
  endpoints: { orderBy: { id: 'asc' } },
} as const;

@injectable()
class ApiCatalog {
  public constructor(
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource
  ) {}

  public async listApis(environment: string): Promise<ApiView[]> {
    const env = findEnvironment(this.config, environment);
    const [rows, scans] = await Promise.all([
      this.prisma.api.findMany({ where: { environment: env.name }, include: withRelations, orderBy: { name: 'asc' } }),
      lastScans(this.prisma, env.name),
    ]);
    return Promise.all(rows.map(async (row) => (await this.detail(row, env.scanNamespaces ?? [], scans)).summary));
  }

  public async getApi(environment: string, name: string): Promise<ApiDetailView> {
    const env = findEnvironment(this.config, environment);
    const [row, scans] = await Promise.all([
      this.prisma.api.findUnique({ where: apiKey(env.name, name), include: withRelations }),
      lastScans(this.prisma, env.name),
    ]);
    if (!row) throw notFound(env.name, name);
    const { summary, ...rest } = await this.detail(row, env.scanNamespaces ?? [], scans);
    return { ...summary, ...rest };
  }

  /** Without an instance name, the spec of the newest version, which the endpoints are built from. */
  public async getSpec(environment: string, name: string, instance: string | undefined): Promise<InstanceSpecView> {
    const env = findEnvironment(this.config, environment);
    const api = await this.prisma.api.findUnique({ where: apiKey(env.name, name), select: { id: true, specHash: true } });
    if (!api) throw notFound(env.name, name);
    const noSpec = new HttpStatusError(
      StatusCodes.NOT_FOUND,
      `${name} in ${env.name} has no spec${instance === undefined ? '' : ` for ${instance}`}`
    );
    const which = instance !== undefined ? { name: instance } : api.specHash !== null ? { specHash: api.specHash } : undefined;
    if (!which) throw noSpec;
    const row = await this.prisma.apiInstance.findFirst({
      where: { apiId: api.id, ...which },
      orderBy: { name: 'asc' },
      select: { name: true, specHash: true, spec: true },
    });
    if (!row) throw new HttpStatusError(StatusCodes.NOT_FOUND, `${name} in ${env.name} has no instance ${instance ?? ''}`);
    if (row.specHash === null || row.spec === null) throw noSpec;
    return { instance: row.name, specHash: row.specHash, spec: row.spec as Record<string, unknown> };
  }

  /** Status, counts and versions use the current instances only; a gone instance stays listed for history. */
  private async detail(
    row: ApiRow,
    scanNamespaces: string[],
    scans: Map<string, Date>
  ): Promise<{ summary: ApiView } & Pick<ApiDetailView, 'endpoints' | 'scenarios'>> {
    const manifests = this.scenarios.manifests.filter((m) => m.service === row.name);
    const instances = row.instances.map((i) => ({
      name: i.name,
      namespace: i.namespace,
      service: i.service,
      baseUrl: i.baseUrl,
      specUrl: i.specUrl,
      specHash: i.specHash,
      lastSeenAt: i.lastSeenAt.toISOString(),
      current: isCurrent(i, scanNamespaces, scans),
      differs: i.specHash !== null && row.specHash !== null && i.specHash !== row.specHash,
    }));
    const current = instances.filter((i) => i.current);
    const specHashes = [...new Set(current.flatMap((i) => (i.specHash === null ? [] : [i.specHash])))];
    const cover = coverage({ specHashes, endpoints: row.endpoints }, manifests);
    const lastSeen = Math.max(...row.instances.map((i) => i.lastSeenAt.getTime()));
    const summary: ApiView = {
      name: row.name,
      environment: row.environment,
      source: row.source,
      specHash: row.specHash,
      lastSeenAt: new Date(lastSeen).toISOString(),
      status: cover.status,
      instances,
      instanceCount: current.length,
      versionCount: specHashes.length,
      goneCount: instances.length - current.length,
      endpointCount: row.endpoints.length,
      scenarioCount: manifests.length,
      missingCount: cover.missingCount,
      lastRun: await this.lastRun(row.environment, manifests),
    };
    const endpoints = row.endpoints.map((e, i) => ({
      method: e.method,
      path: e.path,
      operationId: e.operationId,
      isWrite: e.isWrite,
      ...(cover.endpoints[i] as (typeof cover.endpoints)[number]),
    }));
    return { summary, endpoints, scenarios: cover.scenarios };
  }

  private async lastRun(environment: string, manifests: Manifest[]): Promise<ApiView['lastRun']> {
    if (manifests.length === 0) return null;
    const run = await this.prisma.run.findFirst({
      where: { environment, items: { some: { scenario: { in: manifests.map((m) => m.name) } } } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, state: true, verdict: true, createdAt: true },
    });
    return run ? { ...run, createdAt: run.createdAt.toISOString() } : null;
  }
}

const notFound = (environment: string, name: string): HttpStatusError =>
  new HttpStatusError(StatusCodes.NOT_FOUND, `API ${name} not found in ${environment}`);

export { ApiCatalog };
