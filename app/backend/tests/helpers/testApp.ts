import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { pino } from 'pino';
import { trace } from '@opentelemetry/api';
import { getApp } from '@src/app';
import { SERVICES } from '@common/constants';
import { initConfig } from '@src/common/config';
import type { InjectionObject } from '@common/dependencyRegistration';
import { loadAppConfig, type AppConfig } from '@common/appConfig';
import { createPrismaClient } from '@src/db/createConnection';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { FakeKubeClient } from './fakeKubeClient';
import { createRequestSender, type RequestSender } from './requestSender';

interface TestApp {
  app: Application;
  container: DependencyContainer;
  requestSender: RequestSender;
  kube: FakeKubeClient;
}

const testAppConfig = (): AppConfig => loadAppConfig(process.env.RESTLESS_APP_CONFIG, process.env);

const testPrisma = (): PrismaClient => createPrismaClient(testAppConfig().db);

async function resetDb(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE restless.run_service_metrics, restless.run_service_pod_metrics, restless.run_service_metric_status, restless.run_timeseries, restless.run_results, restless.run_artifacts, restless.run_pods, restless.run_pod_load_done, restless.run_setups, restless.target_locks, restless.run_items, restless.runs, restless.endpoints, restless.api_instances, restless.apis, restless.namespace_scans'
  );
}

async function createTestApp(prisma: PrismaClient, overrides: InjectionObject<unknown>[] = []): Promise<TestApp> {
  initConfig();
  const kube = new FakeKubeClient();
  const [app, container] = await getApp({
    override: [
      { token: SERVICES.LOGGER, provider: { useValue: pino({ enabled: false }) } },
      { token: SERVICES.TRACER, provider: { useValue: trace.getTracer('testTracer') } },
      { token: SERVICES.PRISMA, provider: { useValue: prisma } },
      { token: SERVICES.KUBE, provider: { useValue: kube } },
      ...overrides,
    ],
    useChild: true,
  });
  const requestSender = createRequestSender('openapi3.yaml', app);
  return { app, container, requestSender, kube };
}

export { createTestApp, resetDb, testAppConfig, testPrisma };
export type { TestApp };
