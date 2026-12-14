import { pino } from 'pino';
import { describe, beforeEach, afterEach, it, expect, beforeAll } from 'vitest';
import { trace } from '@opentelemetry/api';
import httpStatusCodes from 'http-status-codes';
import { getApp } from '@src/app';
import { SERVICES } from '@src/common/constants';
import { initConfig } from '@src/common/config';
import { FakeKubeClient } from '@tests/helpers/fakeKubeClient';
import { testPrisma } from '@tests/helpers/testApp';
import { DocsRequestSender } from './helpers/docsRequestSender';

describe('docs', function () {
  let requestSender: DocsRequestSender;
  let prisma: ReturnType<typeof testPrisma>;

  beforeAll(function () {
    initConfig();
  });

  beforeEach(async function () {
    prisma = testPrisma();
    const [app] = await getApp({
      override: [
        { token: SERVICES.LOGGER, provider: { useValue: pino({ enabled: false }) } },
        { token: SERVICES.TRACER, provider: { useValue: trace.getTracer('testTracer') } },
        { token: SERVICES.PRISMA, provider: { useValue: prisma } },
        { token: SERVICES.KUBE, provider: { useValue: new FakeKubeClient() } },
      ],
      useChild: true,
    });
    requestSender = new DocsRequestSender(app);
  });

  afterEach(async function () {
    await prisma.$disconnect();
  });

  describe('Happy Path', function () {
    it('should return 200 status code and the resource', async function () {
      const response = await requestSender.getDocs();

      expect(response.status).toBe(httpStatusCodes.OK);
      expect(response.type).toBe('text/html');
    });

    it('should return 200 status code and the json spec', async function () {
      const response = await requestSender.getDocsJson();

      expect(response.status).toBe(httpStatusCodes.OK);

      expect(response.type).toBe('application/json');
      expect(response.body).toHaveProperty('openapi');
    });
  });
});
