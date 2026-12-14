import { StatusCodes } from 'http-status-codes';
import { inject, injectable } from 'tsyringe';
import type { TypedRequestHandlers } from '@common/typedRequestHandlers';
import { SERVICES } from '@common/constants';
import { ACTIVE_STATES, RunManager } from '@src/runs/models/runManager';
import type { LiveRelay, LiveMessage } from '../models/liveRelay';

const KEEPALIVE_MS = 15_000;

const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const toFrame = (message: LiveMessage): string => {
  if (message.type === 'window') return frame('window', message.window);
  if (message.type === 'status') return frame('status', { pod: message.pod, message: message.message });
  return frame('end', {});
};

@injectable()
class LiveController {
  public constructor(
    @inject(RunManager) private readonly runs: RunManager,
    @inject(SERVICES.LIVE) private readonly relay: LiveRelay
  ) {}

  public getRunLive: TypedRequestHandlers['getRunLive'] = async (req, res, next) => {
    try {
      const { runId } = req.params;
      const run = await this.runs.getRun(runId);
      if (res.destroyed) return;
      // no-transform keeps the compression middleware from buffering the stream.
      res.writeHead(StatusCodes.OK, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      let release = (): void => undefined;
      res.on('close', () => release());
      const { windows, statuses, ended } = this.relay.snapshot(runId);
      res.write(frame('windows', windows));
      for (const [pod, message] of statuses) res.write(frame('status', { pod, message }));
      if (ended || !ACTIVE_STATES.includes(run.state)) {
        res.write(frame('end', {}));
        res.end();
        return;
      }
      const unsubscribe = this.relay.subscribe(runId, (message) => {
        res.write(toFrame(message));
        if (message.type === 'end') res.end();
      });
      const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
      release = (): void => {
        clearInterval(keepalive);
        unsubscribe();
      };
    } catch (err) {
      next(err);
    }
  };
}

export { LiveController };
