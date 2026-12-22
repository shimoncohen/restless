import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { CatalogController } from '../controllers/catalogController';

const catalogRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(CatalogController);

  router.get('/environments', controller.listEnvironments);
  router.get('/scenarios', controller.listScenarios);
  router.get('/repos', controller.listRepos);
  router.get('/environments/:environment/scenarios/:scenario/sources/:source', controller.listSourceItems);
  router.get('/environments/:environment/scenarios/:scenario/targets', controller.listScenarioTargets);
  router.get('/profiles', controller.listProfiles);
  router.get('/environments/:environment/apis', controller.listApis);
  router.post('/environments/:environment/apis', controller.addApi);
  router.get('/environments/:environment/apis/:api', controller.getApi);
  router.delete('/environments/:environment/apis/:api', controller.deleteApi);
  router.get('/environments/:environment/apis/:api/spec', controller.getApiSpec);
  router.post('/environments/:environment/scan', controller.scanEnvironment);

  return router;
};

const CATALOG_ROUTER_SYMBOL = Symbol('catalogRouterFactory');

export { catalogRouterFactory, CATALOG_ROUTER_SYMBOL };
