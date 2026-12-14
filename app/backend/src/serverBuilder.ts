import { readFileSync } from 'node:fs';
import express, { Router } from 'express';
import bodyParser from 'body-parser';
import compression from 'compression';
import promBundle from 'express-prom-bundle';
import { middleware as OpenApiMiddleware } from 'express-openapi-validator';
import { inject, injectable } from 'tsyringe';
import type { Logger } from 'pino';
import { Registry } from 'prom-client';
import { serve, setup, type JsonObject } from 'swagger-ui-express';
import { parse } from 'yaml';
import type { AppConfig } from '@common/appConfig';
import type { ConfigType } from '@common/config';
import { BYTES_PER_MB, SERVICES } from '@common/constants';
import { errorHandler } from '@common/errors';
import { accessLog } from '@common/logger';
import { staticUi } from '@common/staticUi';
import { CATALOG_ROUTER_SYMBOL } from './catalog/routes/catalogRouter';
import { RUN_ROUTER_SYMBOL } from './runs/routes/runRouter';
import { RESULTS_ROUTER_SYMBOL } from './results/routes/resultsRouter';
import { LIVE_ROUTER_SYMBOL } from './live/routes/liveRouter';
import {
  REQUESTS_PART_PATH,
  SETUP_PATH,
  UPLOAD_PATHS,
  authenticateUpload,
  limitDeclaredSize,
  limitRequestsBudget,
} from './results/routes/uploadGuard';
import { limitConcurrentUploads } from './results/routes/uploadSlots';
import { UploadManager } from './results/models/uploadManager';
import { MAX_SETUP_BYTES } from './results/models/handoff';

const JSON_ESCAPING_MARGIN = 2;

@injectable()
export class ServerBuilder {
  private readonly serverInstance: express.Application;

  public constructor(
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.METRICS) private readonly metricsRegistry: Registry,
    @inject(SERVICES.APP_CONFIG) private readonly appConfig: AppConfig,
    @inject(CATALOG_ROUTER_SYMBOL) private readonly catalogRouter: Router,
    @inject(RUN_ROUTER_SYMBOL) private readonly runRouter: Router,
    @inject(RESULTS_ROUTER_SYMBOL) private readonly resultsRouter: Router,
    @inject(LIVE_ROUTER_SYMBOL) private readonly liveRouter: Router,
    @inject(UploadManager) private readonly uploads: UploadManager
  ) {
    this.serverInstance = express();
  }

  public build(): express.Application {
    this.registerPreRoutesMiddleware();
    this.buildRoutes();
    this.registerPostRoutesMiddleware();

    return this.serverInstance;
  }

  private buildDocsRoutes(): void {
    const { filePath, basePath, rawPath, uiPath } = this.config.openapiConfig;
    const specText = readFileSync(filePath, 'utf8');
    const spec = parse(specText) as JsonObject;
    const router = Router();
    router.get(`${rawPath}.json`, (req, res) => {
      res.json(spec);
    });
    router.get([`${rawPath}.yaml`, `${rawPath}.yml`], (req, res) => {
      res.type('text/plain').send(specText);
    });
    router.use(uiPath, serve);
    router.get(uiPath, setup(spec));
    this.serverInstance.use(basePath, router);
  }

  private buildRoutes(): void {
    this.serverInstance.use('/', this.catalogRouter);
    this.serverInstance.use('/runs', this.runRouter);
    this.serverInstance.use('/runs', this.resultsRouter);
    this.serverInstance.use('/runs', this.liveRouter);
    this.buildDocsRoutes();
  }

  private registerPreRoutesMiddleware(): void {
    // Answers /metrics itself, before the access log below sees the request.
    this.serverInstance.use(
      promBundle({
        promRegistry: this.metricsRegistry,
        includeMethod: true,
        includeStatusCode: true,
        includeUp: false,
        customLabels: { operation: null },
        transformLabels: (labels, req) => {
          const operationId = (req as { openapi?: { schema: { operationId?: string } } }).openapi?.schema.operationId;
          if (operationId !== undefined) {
            labels.operation = operationId;
          }
        },
      })
    );
    this.serverInstance.use(accessLog(this.logger));

    const { compression: compressionConfig } = this.config.server.response;
    if (compressionConfig.enabled) {
      this.serverInstance.use(compression(compressionConfig.options as unknown as compression.CompressionFilter));
    }

    // Uploads are authenticated before any body is read, so an unauthenticated caller cannot make the service buffer a file.
    this.serverInstance.all(UPLOAD_PATHS, authenticateUpload(this.uploads));
    // Pinned here rather than left to the global payload limit, which is configurable.
    this.serverInstance.post(SETUP_PATH, bodyParser.json({ limit: MAX_SETUP_BYTES }));
    const limit = this.appConfig.results.maxUploadMb * BYTES_PER_MB;
    this.serverInstance.post(
      UPLOAD_PATHS[0] as string,
      limitDeclaredSize(limit),
      limitConcurrentUploads(),
      bodyParser.raw({ type: 'application/gzip', limit })
    );
    this.serverInstance.post(
      REQUESTS_PART_PATH,
      limitDeclaredSize(limit),
      limitRequestsBudget(this.uploads),
      limitConcurrentUploads(),
      bodyParser.raw({ type: 'application/gzip', limit })
    );
    // An uploaded spec is capped by discovery.maxSpecMb, not by the global limit; JSON escaping can grow the text, hence the margin.
    // The exact byte cap on the text itself is checked in Discovery.addApi.
    this.serverInstance.post(
      '/environments/:environment/apis',
      bodyParser.json({ limit: JSON_ESCAPING_MARGIN * this.appConfig.discovery.maxSpecMb * BYTES_PER_MB })
    );
    this.serverInstance.use(bodyParser.json(this.config.server.request.payload));

    // Before the OpenAPI validator, which answers 404 for any path outside the spec.
    staticUi().forEach((handler) => this.serverInstance.use(handler));

    const ignorePathRegex = new RegExp(`^${this.config.openapiConfig.basePath}/.*`, 'i');
    const apiSpecPath = this.config.openapiConfig.filePath;
    this.serverInstance.use(OpenApiMiddleware({ apiSpec: apiSpecPath, validateRequests: true, ignorePaths: ignorePathRegex }));
  }

  private registerPostRoutesMiddleware(): void {
    this.serverInstance.use(errorHandler);
  }
}
