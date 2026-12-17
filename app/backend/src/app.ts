import type { Application } from 'express';
import type { DependencyContainer } from 'tsyringe';
import { SERVICES } from '@common/constants';
import type { KubeClient } from './kube/kubeClient';
import type { PrismaClient } from './db/prisma/generated/client/client';
import { checkDependencies } from './startupProbes';
import { registerExternalValues, type RegisterOptions } from './containerConfig';
import { ServerBuilder } from './serverBuilder';

async function getApp(registerOptions?: RegisterOptions): Promise<[Application, DependencyContainer]> {
  const container = await registerExternalValues(registerOptions);
  await checkDependencies(container.resolve<PrismaClient>(SERVICES.PRISMA), container.resolve<KubeClient>(SERVICES.KUBE));
  const app = container.resolve(ServerBuilder).build();
  return [app, container];
}

export { getApp };
