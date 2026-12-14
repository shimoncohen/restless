import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { stringify } from 'yaml';
import { endpointsOf, parseSpec, specHash } from '@src/catalog/models/openapiSpec';

const petstoreText = readFileSync('tests/fixtures/specs/petstore.json', 'utf8');
const petstore = JSON.parse(petstoreText) as Record<string, unknown>;

describe('parseSpec', () => {
  it('should parse a JSON spec and the same spec as YAML', () => {
    expect(parseSpec(petstoreText)).toEqual({ spec: petstore });
    expect(parseSpec(stringify(petstore))).toEqual({ spec: petstore });
  });

  it('should accept a backslash followed by u0000 as plain text', () => {
    expect(parseSpec('{"openapi":"3.0.1","paths":{},"info":{"title":"a\\\\u0000"}}')).toHaveProperty('spec');
  });

  // The parse must not block the event loop for seconds, whatever the number of keys; the bound is generous for slow CI.
  // CPU time of this thread, not wall time, so a busy machine or parallel test workers cannot fail it.
  it.each([
    ['single-line JSON', (doc: object): string => JSON.stringify(doc), 85_000],
    ['block YAML', (doc: object): string => stringify(doc), 30_000],
  ])(
    'should parse %s with many keys quickly',
    (_name, serialize, keys) => {
      const doc = { openapi: '3.0.1', paths: {}, ...Object.fromEntries(Array.from({ length: keys }, (_, i) => [`x-${i}`, 1])) };
      const text = serialize(doc);
      const started = process.threadCpuUsage();

      const parsed = parseSpec(text);
      const used = process.threadCpuUsage(started);

      expect(parsed).toEqual({ spec: doc });
      expect((used.user + used.system) / 1000).toBeLessThan(3000);
      // The CPU check above is the speed limit; this wall-clock timeout only stops a hang.
    },
    60_000
  );

  it('should give a JSON spec and the same spec as YAML the same hash', () => {
    const json = parseSpec(petstoreText) as { spec: Record<string, unknown> };
    const yaml = parseSpec(stringify(petstore)) as { spec: Record<string, unknown> };

    expect(specHash(json.spec)).toBe(specHash(yaml.spec));
  });

  it('should refuse a NUL character in a YAML spec', () => {
    expect(parseSpec('openapi: "3.0.1"\npaths: {}\ninfo:\n  title: "a\\0b"\n')).toEqual({ reason: expect.stringMatching(/NUL/) as unknown });
  });

  it.each([
    ['JSON', (text: string): string => text],
    ['YAML', (text: string): string => `# not JSON\n${text}`],
  ])('should refuse a %s spec nested too deeply instead of overflowing the stack', (_name, serialize) => {
    const text = serialize(`{"openapi":"3.0.1","paths":{},"x":${'['.repeat(20_000)}${']'.repeat(20_000)}}`);

    expect(parseSpec(text)).toEqual({ reason: 'the spec is nested too deeply' });
  });

  it('should accept a nesting a real spec can reach, and hash it', () => {
    const doc = JSON.parse(`{"openapi":"3.0.1","paths":{},"x":${'['.repeat(100)}${']'.repeat(100)}}`) as Record<string, unknown>;

    expect(parseSpec(JSON.stringify(doc))).toEqual({ spec: doc });
    expect(specHash(doc)).toMatch(/^sha256:/);
  });

  it('should accept a Swagger 2 document', () => {
    expect(parseSpec('{"swagger":"2.0","paths":{}}')).toEqual({ spec: { swagger: '2.0', paths: {} } });
  });

  it.each([
    ['text that is not JSON or YAML', '{"openapi": ', /^not JSON or YAML: /],
    ['a list', '[1, 2]', /^not an OpenAPI document$/],
    ['an HTML page', '<html><body>hi</body></html>', /^not an OpenAPI document$/],
    ['no version field', '{"paths":{}}', /no "openapi" or "swagger" version field/],
    ['no paths', '{"openapi":"3.0.1"}', /no "paths" object/],
    ['a NUL character in a string', '{"openapi":"3.0.1","paths":{},"info":{"title":"a\\u0000b"}}', /NUL/],
    ['a NUL character in a key', '{"openapi":"3.0.1","paths":{"/a\\u0000":{}}}', /NUL/],
  ])('should refuse %s', (_name, text, reason) => {
    expect(parseSpec(text)).toEqual({ reason: expect.stringMatching(reason) as unknown });
  });
});

describe('specHash', () => {
  it('should be a sha256 that ignores key order', () => {
    const reordered = { paths: petstore.paths, info: petstore.info, openapi: petstore.openapi };

    expect(specHash(petstore)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(specHash(reordered)).toBe(specHash(petstore));
  });

  it('should change when the spec changes', () => {
    expect(specHash({ ...petstore, info: { title: 'petstore', version: '1.0.1' } })).not.toBe(specHash(petstore));
  });
});

describe('endpointsOf', () => {
  it('should list each operation with its operationId and whether it writes', () => {
    expect(endpointsOf(petstore)).toEqual([
      { method: 'GET', path: '/pets', operationId: 'listPets', isWrite: false },
      { method: 'POST', path: '/pets', operationId: 'createPet', isWrite: true },
      { method: 'GET', path: '/pets/{petId}', operationId: 'getPet', isWrite: false },
      { method: 'DELETE', path: '/pets/{petId}', operationId: null, isWrite: true },
    ]);
  });

  it('should skip path-level keys that are not operations, and methods k6 scenarios do not use', () => {
    const spec = { openapi: '3.0.1', paths: { '/a': { summary: 'x', options: {}, trace: {}, put: {}, patch: {}, head: {} }, '/b': null } };

    expect(endpointsOf(spec).map((e) => `${e.method} ${e.path}`)).toEqual(['HEAD /a', 'PUT /a', 'PATCH /a']);
  });
});
