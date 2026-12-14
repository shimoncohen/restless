import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { ResultsController } from '../controllers/resultsController';

const resultsRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(ResultsController);

  router.get('/:runId/results', controller.getRunResults);
  router.post('/:runId/service-metrics/retry', controller.retryServiceMetrics);
  router.get('/:runId/timeseries', controller.getRunTimeseries);
  router.get('/:runId/requests', controller.getRunRequests);
  router.get('/:runId/pods/:pod/report', controller.getPodReport);
  router.post('/:runId/pods/:pod/artifacts/requests/:part', controller.uploadRequestsPart);
  router.post('/:runId/pods/:pod/artifacts/:kind', controller.uploadArtifact);
  router.post('/:runId/pods/:pod/complete', controller.completePod);
  router.post('/:runId/pods/:pod/setup', controller.reportSetup);
  router.get('/:runId/pods/:pod/setup', controller.getSetup);
  router.post('/:runId/pods/:pod/load-done', controller.reportLoadDone);
  router.get('/:runId/pods/:pod/load-done', controller.getLoadDone);
  router.post('/:runId/pods/:pod/teardown', controller.reportTeardown);

  return router;
};

const RESULTS_ROUTER_SYMBOL = Symbol('resultsRouterFactory');

export { resultsRouterFactory, RESULTS_ROUTER_SYMBOL };
