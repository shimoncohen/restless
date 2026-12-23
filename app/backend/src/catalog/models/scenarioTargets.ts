import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { components } from '@openapi';
import type { AppConfig, EnvironmentConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import { HttpStatusError } from '@common/errors';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { kubeErrorMessage, type KubeClient, type ServiceTarget } from '@src/kube/kubeClient';
import { targetNamesOf, type Manifest, type ScenarioSource, type TargetSelector } from '@src/scenarios/scenarioSource';
import { findEnvironment, lastScans } from './environment';
import { isCurrent } from './instances';

type ScenarioTargetsView = components['schemas']['scenarioTargets'];

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `*` matches any text, everything else only itself, over the whole name. */
const namePattern = (pattern: string): RegExp => new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);

const selectedUrls = (svc: ServiceTarget, selector: TargetSelector): string[] =>
  svc.ports.filter((p) => selector.port === undefined || p.name === selector.port || p.number === selector.port).map((p) => p.baseUrl);

const matches = (svc: ServiceTarget, selector: TargetSelector): boolean =>
  Object.entries(selector.labels).every(([key, value]) => svc.labels[key] === value) &&
  (selector.name === undefined || namePattern(selector.name).test(svc.name));

function onAllowedHost(env: EnvironmentConfig, url: string): boolean {
  try {
    return env.allowedHosts.includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

@injectable()
class ScenarioTargets {
  public constructor(
    @inject(SERVICES.PRISMA) private readonly prisma: PrismaClient,
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource,
    @inject(SERVICES.KUBE) private readonly kube: KubeClient
  ) {}

  public async list(environment: string, scenario: string): Promise<ScenarioTargetsView> {
    const env = findEnvironment(this.config, environment);
    const manifest = this.scenarios.manifests.find((m) => m.name === scenario);
    if (!manifest) throw new HttpStatusError(StatusCodes.NOT_FOUND, `unknown scenario "${scenario}"`);
    const names = targetNamesOf(manifest);
    const [catalog, { services, errors }] = await Promise.all([this.catalogUrls(env, names), this.selectable(env, manifest)]);
    const targets = Object.fromEntries(
      names.map((name) => {
        const selector = manifest.targets?.[name];
        const selected = selector ? services.filter((svc) => matches(svc, selector)).flatMap((svc) => selectedUrls(svc, selector)) : [];
        return [name, [...new Set([...(catalog.get(name) ?? []), ...selected])].filter((url) => onAllowedHost(env, url))];
      })
    );
    return { targets, errors };
  }

  private async catalogUrls(env: EnvironmentConfig, names: string[]): Promise<Map<string, string[]>> {
    const [rows, scans] = await Promise.all([
      this.prisma.api.findMany({
        where: { environment: env.name, name: { in: names } },
        select: { name: true, instances: { select: { name: true, namespace: true, lastSeenAt: true, baseUrl: true }, orderBy: { name: 'asc' } } },
      }),
      lastScans(this.prisma, env.name),
    ]);
    const current = (instance: (typeof rows)[number]['instances'][number]): boolean => isCurrent(instance, env.scanNamespaces ?? [], scans);
    return new Map(rows.map((row) => [row.name, row.instances.filter(current).map((i) => i.baseUrl)]));
  }

  /** A namespace that cannot be listed is reported, so the other namespaces and the catalog still give their URLs. */
  private async selectable(env: EnvironmentConfig, manifest: Manifest): Promise<{ services: ServiceTarget[]; errors: string[] }> {
    if (Object.keys(manifest.targets ?? {}).length === 0) return { services: [], errors: [] };
    const namespaces = env.scanNamespaces ?? [];
    const listed = await Promise.allSettled(namespaces.map(async (namespace) => this.kube.listServices(namespace)));
    return {
      services: listed.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])),
      errors: listed.flatMap((result, i) =>
        result.status === 'rejected' ? [`cannot list the Services of namespace ${namespaces[i]}: ${kubeErrorMessage(result.reason)}`] : []
      ),
    };
  }
}

export { ScenarioTargets, namePattern };
