import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, beforeAll, beforeEach, afterAll, afterEach, it, expect } from 'vitest';
import type { components } from '@openapi';
import { SERVICES } from '@common/constants';
import type { PrismaClient } from '@src/db/prisma/generated/client/client';
import { fetchStream, type LiveRelay } from '@src/live/models/liveRelay';
import type { RunWatcher } from '@src/runs/models/runWatcher';
import { jobPod } from '@tests/helpers/fakeKubeClient';
import { createTestApp, resetDb, testPrisma, type TestApp } from '@tests/helpers/testApp';

type Run = components['schemas']['run'];
type LiveWindow = components['schemas']['liveWindow'];

const fixture = readFileSync('tests/fixtures/live/two-item.events.txt', 'utf8');

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const frames = (text: string): { event: string; data: unknown }[] =>
  text
    .split('\n\n')
    .filter((block) => block.includes('event:'))
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] as string,
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null') as unknown,
    }));

describe('live numbers', function () {
  let prisma: PrismaClient;
  let t: TestApp;
  let watcher: RunWatcher;
  let relay: LiveRelay;
  let api: Server;
  let apiPort: number;
  let dashboard: Server;

  const start = async (): Promise<Run> => {
    const response = await t.requestSender.createRun({
      requestBody: {
        environment: 'dev',
        items: [{ scenario: 'httpbin', profile: 'load', rate: 50, durationSec: 60 }],
        targets: { httpbin: 'http://httpbin.test:8080' },
        startedBy: 'integration test',
      },
    });

    return response.body as Run;
  };
  const open = async (runId: string): Promise<Response> => fetch(`http://127.0.0.1:${apiPort}/runs/${runId}/live`);
  const readUntil = async (res: Response, text: string): Promise<string> => {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let all = '';
    while (!all.includes(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      all += decoder.decode(value, { stream: true });
    }
    await reader.cancel();

    return all;
  };

  beforeAll(function () {
    prisma = testPrisma();
  });

  beforeEach(async function () {
    await resetDb(prisma);
    t = await createTestApp(prisma);
    watcher = t.container.resolve<RunWatcher>(SERVICES.WATCHER);
    relay = t.container.resolve<LiveRelay>(SERVICES.LIVE);
    // k6 sends what it has and keeps the connection open.
    dashboard = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(fixture);
    });
    const dashboardPort = await listen(dashboard);
    relay.opener = (_url, signal) => fetchStream(`http://127.0.0.1:${dashboardPort}/events`, signal);
    api = createServer(t.app);
    apiPort = await listen(api);
  });

  afterEach(async function () {
    relay.close();
    await watcher.stop();
    api.closeAllConnections();
    dashboard.closeAllConnections();
    api.close();
    dashboard.close();
  });

  afterAll(async function () {
    await prisma.$disconnect();
  });

  it('should answer 404 for an unknown run', async function () {
    const res = await open('no-such-run');

    expect(res.status).toBe(404);
  });

  it('should send the history and end at once for a run that has ended', async function () {
    const run = await start();
    await prisma.run.update({ where: { id: run.id }, data: { state: 'aborted' } });

    const res = await open(run.id);
    const body = await res.text();

    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(frames(body)).toEqual([
      { event: 'windows', data: [] },
      { event: 'end', data: {} },
    ]);
  });

  it('should relay the merged windows of a running pod and send end when the run leaves running', async function () {
    const run = await start();
    t.kube.pods.push({ ...jobPod(run.id, 0, 'Running'), podIP: '10.1.1.1' });
    await watcher.watch();

    await expect.poll(() => relay.snapshot(run.id).windows.length).toBe(51);

    const res = await open(run.id);
    await prisma.run.update({ where: { id: run.id }, data: { state: 'aborted' } });
    await watcher.watch();
    const received = frames(await readUntil(res, 'event: end'));

    expect(res.status).toBe(200);
    expect(received.map((f) => f.event)).toEqual(['windows', 'end']);

    const windows = received[0]?.data as LiveWindow[];

    expect(windows).toHaveLength(51);
    expect(windows[0]).toEqual({
      at: 1_796_049_906_000,
      item: null,
      requests: 0,
      failed: 0,
      rate: 0,
      p95Ms: null,
      p99Ms: null,
      checksRate: null,
      pods: 1,
    });
    expect(windows.find((w) => w.item === 1)).toMatchObject({ requests: 1, rate: 0.5 });
    expect(windows.filter((w) => w.item === 1)).toHaveLength(15);
    expect(windows.find((w) => w.item === null && w.requests > 0)).toMatchObject({ requests: 2, rate: 1 });
  });
});
