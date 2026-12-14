import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { LiveController } from '../controllers/liveController';

const liveRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(LiveController);

  router.get('/:runId/live', controller.getRunLive);

  return router;
};

const LIVE_ROUTER_SYMBOL = Symbol('liveRouterFactory');

export { liveRouterFactory, LIVE_ROUTER_SYMBOL };
