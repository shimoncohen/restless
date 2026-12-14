import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KubeConfig } from '@kubernetes/client-node';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { SERVICES } from '@common/constants';
import { initConfig } from '@common/config';
import { registerExternalValues } from '@src/containerConfig';
import { K8sKubeClient, type KubeClient } from '@src/kube/kubeClient';

const fixture = path.resolve('tests/fixtures/app.test.yaml');

describe('registerExternalValues', () => {
  beforeAll(() => {
    initConfig();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ['RESTLESS_APP_CONFIG', 'RESTLESS_APP_CONFIG is not set'],
    ['RESTLESS_DB_PASSWORD', 'RESTLESS_DB_PASSWORD is not set'],
  ])('should refuse to start without %s', async (name, message) => {
    vi.stubEnv(name, '');

    await expect(registerExternalValues({ useChild: true })).rejects.toThrow(message);
  });

  it('should refuse to start when the scenarios directory cannot be loaded', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'restless-config-'));
    const file = path.join(dir, 'app.yaml');
    writeFileSync(file, readFileSync(fixture, 'utf8').replace(/^scenariosDir: .*$/m, `scenariosDir: ${dir}`));
    vi.stubEnv('RESTLESS_APP_CONFIG', file);

    await expect(registerExternalValues({ useChild: true })).rejects.toThrow(`scenarios dir ${dir}: cannot load _lib/options.js`);
  });

  it('should build the Kubernetes client for the configured run namespace', async () => {
    const stub = {} as K8sKubeClient;
    const fromKubeConfig = vi.spyOn(K8sKubeClient, 'fromKubeConfig').mockReturnValue(stub);
    vi.spyOn(KubeConfig.prototype, 'loadFromDefault').mockImplementation(() => undefined);

    const container = await registerExternalValues({ useChild: true });

    expect(container.resolve<KubeClient>(SERVICES.KUBE)).toBe(stub);
    expect(fromKubeConfig).toHaveBeenCalledWith(expect.any(KubeConfig), 'restless-test');
  });
});
