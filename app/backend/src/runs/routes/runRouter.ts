import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { RunController } from '../controllers/runController';

const runRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(RunController);

  router.get('/', controller.listRuns);
  router.post('/', controller.createRun);
  router.get('/:runId', controller.getRun);
  router.post('/:runId/stop', controller.stopRun);
  router.post('/:runId/restart', controller.restartRun);

  return router;
};

const RUN_ROUTER_SYMBOL = Symbol('runRouterFactory');

export { runRouterFactory, RUN_ROUTER_SYMBOL };
