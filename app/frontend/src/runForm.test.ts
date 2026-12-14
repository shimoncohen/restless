import { describe, expect, it } from 'vitest';
import type { Api, Environment, Run, Scenario } from './api';
import { apiTargetOptions, buildRunRequest, emptyGoals, emptyItem, formFromRun, goalsFromForm, loadTargets, saveTargets, targetOptions, validateRunForm, withSingleTargets, withScenario, type RunForm } from './runForm';

const form = (): RunForm => ({
  environment: 'local',
  items: [{ ...emptyItem('httpbin-get', 'load'), rate: '20', duration: '30', durationUnit: 's' }],
  overall: emptyGoals(),
  targets: { 'httpbin-get': ' http://httpbin.test ', unused: 'http://x.test' },
  startedBy: ' me ',
  confirmEnvironment: '',
});

const memory = (): Pick<Storage, 'getItem' | 'setItem'> => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};

describe('runForm', () => {
  it('should map the form to a request with trimmed text, only used targets and no empty goals', () => {
    expect(buildRunRequest(form(), false, [])).toEqual({
      environment: 'local',
      items: [{ scenario: 'httpbin-get', profile: 'load', rate: 20, durationSec: 30 }],
      targets: { 'httpbin-get': 'http://httpbin.test' },
      startedBy: 'me',
    });
  });

  it('should convert percent goals to fractions and add the confirmation only for production', () => {
    const f = form();
    f.items[0]!.goals = { ...emptyGoals(), p95Ms: '200', errorRatePct: '1', checkRatePct: '99.5' };
    f.confirmEnvironment = ' local ';

    expect(buildRunRequest(f, true, []).items[0]?.goals).toEqual({ p95Ms: 200, errorRate: 0.01, checkRate: 0.995 });
    expect(buildRunRequest(f, true, []).confirmEnvironment).toBe('local');
    expect(buildRunRequest(f, false, [])).not.toHaveProperty('confirmEnvironment');
  });

  it('should give no goals for an empty form', () => {
    expect(goalsFromForm(emptyGoals())).toBeUndefined();
  });

  it.each([
    [(f: RunForm) => (f.environment = ''), 'environment'],
    [(f: RunForm) => (f.startedBy = ' '), 'who starts'],
    [(f: RunForm) => (f.items[0]!.rate = '1.5'), 'peak rate'],
    [(f: RunForm) => (f.items[0]!.duration = ''), 'duration'],
    [(f: RunForm) => (f.items[0]!.duration = '1.5'), 'duration'],
    [(f: RunForm) => (f.targets['httpbin-get'] = 'httpbin'), 'target'],
  ])('should name the first problem (%#)', (mutate, word) => {
    const f = form();
    mutate(f);

    expect(validateRunForm(f, [])).toContain(word);
  });

  it('should accept a valid form', () => {
    expect(validateRunForm(form(), [])).toBeUndefined();
  });

  it('should prefill the form from a run, with goals as percent', () => {
    const run = {
      environment: 'local',
      startedBy: 'me',
      targets: { s: 'http://t.test' },
      overall: { errorRate: 0.02 },
      items: [{ scenario: 's', profile: 'load', rate: 5, durationSec: 60, goals: { p95Ms: 100, checkRate: 0.99 } }],
    } as unknown as Run;

    const f = formFromRun(run);

    expect(f.items[0]).toMatchObject({ rate: '5', duration: '1', durationUnit: 'm', goals: { p95Ms: '100', checkRatePct: '99' } });
    expect(f.overall.errorRatePct).toBe('2');
    expect(f.confirmEnvironment).toBe('');
  });

  describe('mix', () => {
    const withMix = (mix: Partial<RunForm['items'][number]['mix']>): RunForm => {
      const f = form();
      f.items[0]!.mix = { ...f.items[0]!.mix, ...mix };
      return f;
    };

    it('should send only the filled fields as whole numbers', () => {
      expect(buildRunRequest(withMix({ valid: '50', miss: ' 10 ' }), false, []).items[0]?.mix).toEqual({ valid: 50, miss: 10 });
    });

    it('should send no mix when every field is empty', () => {
      expect(buildRunRequest(form(), false, []).items[0]).not.toHaveProperty('mix');
    });

    it('should accept a partial mix and three fields adding up to 100', () => {
      expect(validateRunForm(withMix({ valid: '90' }), [])).toBeUndefined();
      expect(validateRunForm(withMix({ valid: '50', explore: '30', miss: '20' }), [])).toBeUndefined();
      expect(validateRunForm(withMix({ valid: '0' }), [])).toBeUndefined();
    });

    it.each([
      ['a share over 100', { valid: '101' }, 'from 0 to 100'],
      ['a negative share', { explore: '-5' }, 'from 0 to 100'],
      ['a fractional share', { miss: '2.5' }, 'from 0 to 100'],
      ['a non-number', { miss: 'abc' }, 'from 0 to 100'],
      ['shares over 100 together', { valid: '80', explore: '30' }, 'over 100'],
      ['three shares not adding up to 100', { valid: '50', explore: '30', miss: '10' }, 'add up to 100'],
    ])('should refuse %s', (_, mix, message) => {
      expect(validateRunForm(withMix(mix), [])).toContain(message);
    });

    it('should prefill the mix from a run, and leave it empty when the run had none', () => {
      const run = {
        environment: 'local',
        startedBy: 'me',
        targets: {},
        items: [
          { scenario: 's', profile: 'load', rate: 5, durationSec: 60, mix: { valid: 50, miss: 0 } },
          { scenario: 's', profile: 'load', rate: 5, durationSec: 60 },
        ],
      } as unknown as Run;

      const f = formFromRun(run);

      expect(f.items[0]?.mix).toEqual({ valid: '50', explore: '', miss: '0' });
      expect(f.items[1]?.mix).toEqual({ valid: '', explore: '', miss: '' });
    });
  });

  describe('sources', () => {
    const scenarios = [
      { name: 'httpbin-get', sources: [] },
      { name: 'deliveries', sources: [{ name: 'zones', api: 'zones-api', params: ['zone'] }] },
    ] as unknown as Scenario[];
    const withSource = (values: Record<string, string[]> = {}, targets: Record<string, string> = {}): RunForm => {
      const f = form();
      f.items[0] = { ...f.items[0]!, scenario: 'deliveries', values };
      f.targets = { deliveries: 'http://deliveries.test', ...targets };
      return f;
    };

    it('should send the source target and only the params with picked items', () => {
      const request = buildRunRequest(withSource({ zone: ['a', 'b'], other: [] }, { 'zones-api': ' http://catalog.test ', unused: 'http://x.test' }), false, scenarios);

      expect(request.targets).toEqual({ deliveries: 'http://deliveries.test', 'zones-api': 'http://catalog.test' });
      expect(request.items[0]?.values).toEqual({ zone: ['a', 'b'] });
    });

    it('should send no values when nothing is picked, and no source target for a scenario without sources', () => {
      const none = buildRunRequest(withSource({ zone: [] }, { 'zones-api': 'http://catalog.test' }), false, scenarios);
      const plain = buildRunRequest(form(), false, scenarios);

      expect(none.items[0]).not.toHaveProperty('values');
      expect(plain.targets).toEqual({ 'httpbin-get': 'http://httpbin.test' });
    });

    it('should ask for a source target that is an http or https URL, naming the API', () => {
      expect(validateRunForm(withSource({}, {}), scenarios)).toContain('zones-api');
      expect(validateRunForm(withSource({}, { 'zones-api': 'catalog' }), scenarios)).toContain('zones-api');
      expect(validateRunForm(withSource({}, { 'zones-api': 'http://catalog.test' }), scenarios)).toBeUndefined();
    });

    it('should prefill the picks of a past run as text, and none when the run had none', () => {
      const run = {
        environment: 'local',
        startedBy: 'me',
        targets: { deliveries: 'http://deliveries.test', 'zones-api': 'http://catalog.test' },
        items: [
          { scenario: 'deliveries', profile: 'load', rate: 5, durationSec: 60, values: { zone: ['a', 7] } },
          { scenario: 'deliveries', profile: 'load', rate: 5, durationSec: 60 },
        ],
      } as unknown as Run;

      const f = formFromRun(run);

      expect(f.items[0]?.values).toEqual({ zone: ['a', '7'] });
      expect(f.items[1]?.values).toEqual({});
      expect(f.targets['zones-api']).toBe('http://catalog.test');
    });

    it('should offer the instances of the source API on allowed hosts, like a target', () => {
      const environment = { name: 'dev', allowedHosts: ['catalog.svc'] } as Environment;
      const apis = [{ name: 'zones-api', instances: [{ baseUrl: 'http://catalog.svc', current: true }, { baseUrl: 'http://x.svc', current: true }] }] as unknown as Api[];

      expect(apiTargetOptions('zones-api', apis, environment)).toEqual(['http://catalog.svc']);
      expect(apiTargetOptions('missing', apis, environment)).toEqual([]);
    });
  });

  describe('withSingleTargets', () => {
    it('should fill a target never set when the API list offers exactly one URL', () => {
      expect(withSingleTargets({}, { orders: ['http://orders.svc'], stock: ['http://stock.svc'] })).toEqual({ orders: 'http://orders.svc', stock: 'http://stock.svc' });
    });

    it('should leave a target alone when the API list offers several URLs or none', () => {
      expect(withSingleTargets({}, { orders: ['http://a.svc', 'http://b.svc'], stock: [] })).toEqual({});
    });

    it('should keep a value the user typed, remembered, or cleared', () => {
      const targets = { orders: 'http://typed.svc', stock: '' };

      expect(withSingleTargets(targets, { orders: ['http://orders.svc'], stock: ['http://stock.svc'] })).toEqual(targets);
    });

    it('should return the same object when nothing is filled, so the form does not re-render', () => {
      const targets = { orders: 'http://typed.svc' };

      expect(withSingleTargets(targets, { orders: ['http://orders.svc'] })).toBe(targets);
    });
  });

  it.each([
    ['2', 'm', 120],
    ['1', 'h', 3600],
    ['45', 's', 45],
  ] as const)('should send a duration of %s %s as %i seconds', (duration, durationUnit, seconds) => {
    const f = form();
    f.items[0] = { ...f.items[0]!, duration, durationUnit };

    expect(buildRunRequest(f, false, []).items[0]?.durationSec).toBe(seconds);
  });

  it.each([
    [7200, '2', 'h'],
    [90, '90', 's'],
    [600, '10', 'm'],
  ])('should prefill %i seconds as %s %s', (durationSec, duration, durationUnit) => {
    const run = { environment: 'local', startedBy: 'me', targets: {}, items: [{ scenario: 's', profile: 'load', rate: 5, durationSec }] } as unknown as Run;

    expect(formFromRun(run).items[0]).toMatchObject({ duration, durationUnit });
  });

  describe('targetOptions', () => {
    const environment = { name: 'dev', allowedHosts: ['a.svc', 'b.svc'] } as Environment;
    const instance = (baseUrl: string, current = true) => ({ baseUrl, current });
    const apis = [
      { name: 'deliveries', instances: [instance('http://a.svc'), instance('http://blocked.svc'), instance('http://b.svc', false), instance('http://a.svc')] },
      { name: 'other', instances: [instance('http://b.svc')] },
    ] as unknown as Api[];

    it("should offer the scenario's API instances on allowed hosts, current ones only, each once", () => {
      expect(targetOptions({ service: 'deliveries' }, apis, environment)).toEqual(['http://a.svc']);
    });

    it('should offer nothing for a scenario whose API is not in the catalog', () => {
      expect(targetOptions({ service: 'missing' }, apis, environment)).toEqual([]);
      expect(targetOptions(undefined, apis, environment)).toEqual([]);
    });
  });

  it('should remember targets and merge with earlier ones', () => {
    const storage = memory();

    saveTargets({ a: 'http://a.test' }, storage);
    saveTargets({ b: 'http://b.test' }, storage);

    expect(loadTargets(storage)).toEqual({ a: 'http://a.test', b: 'http://b.test' });
  });

  it('should treat a broken store as empty and not throw on save', () => {
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };

    expect(loadTargets(broken)).toEqual({});
    expect(() => saveTargets({ a: 'x' }, broken)).not.toThrow();
  });
});

describe('withScenario', () => {
  it('should clear the picked items and the mix, which belong to the old scenario', () => {
    const item = { ...emptyItem('deliveries'), values: { zone: ['a'] }, mix: { valid: '50', explore: '', miss: '' }, rate: '5' };

    expect(withScenario(item, 'other')).toEqual({ ...emptyItem('other'), rate: '5', profile: item.profile });
  });
});
