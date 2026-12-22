import httpStatus from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { TypedRequestHandlers } from '@common/typedRequestHandlers';
import type { AppConfig } from '@common/appConfig';
import { SERVICES } from '@common/constants';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';
import { assertAllowedHost, parseTarget } from '@src/runs/models/planning';
import { ApiCatalog } from '../models/apiCatalog';
import { findEnvironment } from '../models/environment';
import { fetchSourceItems, sourceOf } from '../models/sourceItems';
import type { Discovery } from '../models/discovery';
import { ScenarioTargets } from '../models/scenarioTargets';

@injectable()
class CatalogController {
  public constructor(
    @inject(SERVICES.APP_CONFIG) private readonly config: AppConfig,
    @inject(SERVICES.SCENARIOS) private readonly scenarios: ScenarioSource,
    @inject(SERVICES.DISCOVERY) private readonly discovery: Discovery,
    @inject(ApiCatalog) private readonly catalog: ApiCatalog,
    @inject(ScenarioTargets) private readonly targets: ScenarioTargets
  ) {}

  public listEnvironments: TypedRequestHandlers['listEnvironments'] = (req, res) => {
    // The Prometheus address is the platform's own, not something a client needs.
    return res.status(httpStatus.OK).json(this.config.environments.map(({ prometheusUrl: _, ...environment }) => environment));
  };

  public listScenarios: TypedRequestHandlers['listScenarios'] = (req, res) => {
    return res.status(httpStatus.OK).json(
      this.scenarios.manifests.map((m) => ({
        name: m.name,
        service: m.service,
        endpoints: m.endpoints.map(({ method, path }) => ({ method, path })),
        writeEnabled: m.writeEnabled ?? [],
        goals: m.goals,
        sampler: this.scenarios.hasSampler(m.name),
        repo: this.scenarios.repoOf(m.name),
        sources: Object.entries(m.sources ?? {}).map(([name, source]) => ({
          name,
          api: source.api,
          params: Object.entries(m.params ?? {})
            .filter(([, p]) => p.source === name)
            .map(([param]) => param),
        })),
      }))
    );
  };

  public listRepos: TypedRequestHandlers['listRepos'] = (req, res) => {
    return res.status(httpStatus.OK).json(this.scenarios.repos);
  };

  public listSourceItems: TypedRequestHandlers['listSourceItems'] = async (req, res, next) => {
    try {
      const { environment, scenario, source } = req.params;
      const env = findEnvironment(this.config, environment);
      const { api } = sourceOf(this.scenarios, scenario, source);
      const url = parseTarget(api, req.query.target);
      assertAllowedHost(env, api, url);
      return res.status(httpStatus.OK).json(await fetchSourceItems(this.scenarios, scenario, source, url.href, env.name));
    } catch (err) {
      return next(err);
    }
  };

  public listScenarioTargets: TypedRequestHandlers['listScenarioTargets'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.targets.list(req.params.environment, req.params.scenario));
    } catch (err) {
      return next(err);
    }
  };

  public listProfiles: TypedRequestHandlers['listProfiles'] = (req, res) => {
    return res.status(httpStatus.OK).json(this.scenarios.profileNames.map((name) => ({ name })));
  };

  public listApis: TypedRequestHandlers['listApis'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.catalog.listApis(req.params.environment));
    } catch (err) {
      return next(err);
    }
  };

  public deleteApi: TypedRequestHandlers['deleteApi'] = async (req, res, next) => {
    try {
      await this.discovery.deleteApi(req.params.environment, req.params.api);
      return res.status(httpStatus.NO_CONTENT).send();
    } catch (err) {
      return next(err);
    }
  };

  public addApi: TypedRequestHandlers['addApi'] = async (req, res, next) => {
    try {
      await this.discovery.addApi(req.params.environment, req.body);
      return res.status(httpStatus.CREATED).json(await this.catalog.getApi(req.params.environment, req.body.name));
    } catch (err) {
      return next(err);
    }
  };

  public getApi: TypedRequestHandlers['getApi'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.catalog.getApi(req.params.environment, req.params.api));
    } catch (err) {
      return next(err);
    }
  };

  public getApiSpec: TypedRequestHandlers['getApiSpec'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.catalog.getSpec(req.params.environment, req.params.api, req.query?.instance));
    } catch (err) {
      return next(err);
    }
  };

  public scanEnvironment: TypedRequestHandlers['scanEnvironment'] = async (req, res, next) => {
    try {
      return res.status(httpStatus.OK).json(await this.discovery.scan(req.params.environment));
    } catch (err) {
      return next(err);
    }
  };
}

export { CatalogController };
