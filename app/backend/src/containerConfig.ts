import { hostname } from 'node:os';
import { trace } from '@opentelemetry/api';
import { KubeConfig } from '@kubernetes/client-node';
import { Registry, collectDefaultMetrics } from 'prom-client';
import { instanceCachingFactory } from 'tsyringe';
import type { DependencyContainer } from 'tsyringe/dist/typings/types';
import { type InjectionObject, registerDependencies } from '@common/dependencyRegistration';
import { SERVICES, SERVICE_NAME } from '@common/constants';
import { stopTracing } from '@common/tracing';
import { createLogger } from '@common/logger';
import { loadAppConfig } from '@common/appConfig';
import { createPrismaClient } from './db/createConnection';
import type { PrismaClient } from './db/prisma/generated/client/client';
import { K8sKubeClient } from './kube/kubeClient';
import { ScenarioSource } from './scenarios/scenarioSource';
import { catalogRouterFactory, CATALOG_ROUTER_SYMBOL } from './catalog/routes/catalogRouter';
import { runRouterFactory, RUN_ROUTER_SYMBOL } from './runs/routes/runRouter';
import { resultsRouterFactory, RESULTS_ROUTER_SYMBOL } from './results/routes/resultsRouter';
import { liveRouterFactory, LIVE_ROUTER_SYMBOL } from './live/routes/liveRouter';
import { LiveRelay } from './live/models/liveRelay';
import { BreakpointWatch } from './live/models/breakpointWatch';
import { RunWatcher } from './runs/models/runWatcher';
import { Discovery } from './catalog/models/discovery';
import { getConfig } from './common/config';

export interface RegisterOptions {
  override?: InjectionObject<unknown>[];
  useChild?: boolean;
}

export const registerExternalValues = async (options?: RegisterOptions): Promise<DependencyContainer> => {
  const configInstance = getConfig();

  const logger = createLogger(configInstance.telemetry.logger.level);

  const tracer = trace.getTracer(SERVICE_NAME);
  const metricsRegistry = new Registry();
  // eslint-disable-next-line @typescript-eslint/naming-convention
  metricsRegistry.setDefaultLabels({ hostname: hostname(), service_name: SERVICE_NAME });
  collectDefaultMetrics({ register: metricsRegistry });

  const appConfig = loadAppConfig(process.env.RESTLESS_APP_CONFIG, process.env);
  const scenarios = await ScenarioSource.load(appConfig.scenariosDir);
  for (const problem of scenarios.problems) logger.warn({ msg: 'scenario skipped', problem });

  const dependencies: InjectionObject<unknown>[] = [
    { token: SERVICES.CONFIG, provider: { useValue: configInstance } },
    { token: SERVICES.LOGGER, provider: { useValue: logger } },
    { token: SERVICES.TRACER, provider: { useValue: tracer } },
    { token: SERVICES.METRICS, provider: { useValue: metricsRegistry } },
    { token: SERVICES.APP_CONFIG, provider: { useValue: appConfig } },
    { token: SERVICES.SCENARIOS, provider: { useValue: scenarios } },
    { token: SERVICES.PRISMA, provider: { useFactory: instanceCachingFactory(() => createPrismaClient(appConfig.db)) } },
    {
      token: SERVICES.KUBE,
      provider: {
        useFactory: instanceCachingFactory(() => {
          // In a pod this is the service account; elsewhere the current kubeconfig context.
          const kubeConfig = new KubeConfig();
          kubeConfig.loadFromDefault();
          return K8sKubeClient.fromKubeConfig(kubeConfig, appConfig.kubernetes.namespace);
        }),
      },
    },
    { token: SERVICES.WATCHER, provider: { useFactory: instanceCachingFactory((c) => c.resolve(RunWatcher)) } },
    // One instance, so the timer and the per-environment scan in progress are shared by every request.
    { token: SERVICES.DISCOVERY, provider: { useFactory: instanceCachingFactory((c) => c.resolve(Discovery)) } },
    { token: CATALOG_ROUTER_SYMBOL, provider: { useFactory: catalogRouterFactory } },
    { token: RUN_ROUTER_SYMBOL, provider: { useFactory: runRouterFactory } },
    { token: RESULTS_ROUTER_SYMBOL, provider: { useFactory: resultsRouterFactory } },
    { token: SERVICES.BREAKPOINT, provider: { useFactory: instanceCachingFactory((c) => c.resolve(BreakpointWatch)) } },
    { token: LIVE_ROUTER_SYMBOL, provider: { useFactory: liveRouterFactory } },
    // One instance: the streams and the history it keeps live in memory.
    { token: SERVICES.LIVE, provider: { useFactory: instanceCachingFactory((c) => c.resolve(LiveRelay)) } },
    {
      token: 'onSignal',
      provider: {
        useFactory: (container: DependencyContainer) => async (): Promise<void> => {
          await Promise.all([container.resolve<RunWatcher>(SERVICES.WATCHER).stop(), container.resolve<Discovery>(SERVICES.DISCOVERY).stop()]);
          container.resolve<BreakpointWatch>(SERVICES.BREAKPOINT).stop();
          container.resolve<LiveRelay>(SERVICES.LIVE).close();
          await Promise.all([stopTracing(), container.resolve<PrismaClient>(SERVICES.PRISMA).$disconnect()]);
        },
      },
    },
  ];

  return Promise.resolve(registerDependencies(dependencies, options?.override, options?.useChild));
};
