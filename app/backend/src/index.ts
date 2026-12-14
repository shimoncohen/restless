// this import must be called before the first import of tsyringe
import 'reflect-metadata';
import { createServer } from 'node:http';
import { createTerminus } from '@godaddy/terminus';
import type { Logger } from 'pino';
import { SERVICES } from '@common/constants';
import type { ConfigType } from '@common/config';
import type { RunWatcher } from './runs/models/runWatcher';
import type { BreakpointWatch } from './live/models/breakpointWatch';
import type { Discovery } from './catalog/models/discovery';
import { getApp } from './app';

void getApp()
  .then(([app, container]) => {
    const logger = container.resolve<Logger>(SERVICES.LOGGER);
    const config = container.resolve<ConfigType>(SERVICES.CONFIG);
    const port = config.server.port;
    const stubHealthCheck = async (): Promise<void> => Promise.resolve();
    const server = createTerminus(createServer(app), { healthChecks: { '/liveness': stubHealthCheck }, onSignal: container.resolve('onSignal') });

    server.listen(port, () => {
      logger.info(`app started on port ${port}`);
      container.resolve<RunWatcher>(SERVICES.WATCHER).start();
      container.resolve<BreakpointWatch>(SERVICES.BREAKPOINT).start();
      container.resolve<Discovery>(SERVICES.DISCOVERY).start();
    });
  })
  .catch((error: Error) => {
    console.error('😢 - failed initializing the server');
    console.error(error);
    process.exit(1);
  });
