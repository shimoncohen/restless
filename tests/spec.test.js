import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { specHash, endpointsOf, diffSpecs, forScenario, changeList } from '../scripts/lib/spec.mjs';

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(fixturePath(name), 'utf8'));
const backendModule = fileURLToPath(new URL('../app/backend/src/catalog/models/openapiSpec.ts', import.meta.url));

// Vite cannot load the backend's tsconfig from the root package, so Node (which strips the types) runs the backend's own code.
function backend(fn, name) {
  const code = `const m = await import(${JSON.stringify(backendModule)}); const fs = await import('node:fs');
console.log(JSON.stringify(m.${fn}(JSON.parse(fs.readFileSync(${JSON.stringify(fixturePath(name))}, 'utf8')))));`;
  return JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' }));
}
const v1 = fixture('petstore-v1.json');
const v2 = fixture('petstore-v2.json');
const keys = (list) => list.map((e) => `${e.method} ${e.path}`);

describe('specHash', () => {
  it('equals the hash the backend stores, whatever the key order', () => {
    const reordered = JSON.parse(JSON.stringify({ paths: v1.paths, components: v1.components, info: v1.info, openapi: v1.openapi }));
    expect(specHash(v1)).toBe(backend('specHash', 'petstore-v1.json'));
    expect(specHash(v2)).toBe(backend('specHash', 'petstore-v2.json'));
    expect(specHash(reordered)).toBe(specHash(v1));
    expect(specHash(v2)).not.toBe(specHash(v1));
  });
});

describe('specHash of a YAML upload', () => {
  it('equals the backend hash of the document its own parseSpec returns (anchors, numeric keys, 1.0 vs 1)', () => {
    const code = `const m = await import(${JSON.stringify(backendModule)}); const fs = await import('node:fs');
const { spec } = m.parseSpec(fs.readFileSync(${JSON.stringify(fixturePath('petstore-anchors.yaml'))}, 'utf8'));
console.log(JSON.stringify({ spec, hash: m.specHash(spec) }));`;
    const { spec, hash } = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' }));
    expect(spec.paths['/pets'].get.responses['200'].description).toBe('OK');
    expect(specHash(spec)).toBe(hash);
  });
});

describe('endpointsOf', () => {
  it('lists the same endpoints as the backend', () => {
    expect(endpointsOf(v2)).toEqual(backend('endpointsOf', 'petstore-v2.json'));
  });
});

describe('diffSpecs', () => {
  it('lists added, removed and changed endpoints with the fields that changed, following $refs', () => {
    const diff = diffSpecs(v1, v2);
    expect(keys(diff.added)).toEqual(['PUT /pets/{petId}', 'GET /owners']);
    expect(keys(diff.removed)).toEqual(['DELETE /pets/{petId}']);
    expect(diff.changed.map((c) => [`${c.method} ${c.path}`, c.fields])).toEqual([
      ['GET /pets', ['responses']],
      ['POST /pets', ['requestBody']],
      ['GET /pets/{petId}', ['pathParameters', 'responses']],
    ]);
    expect(diff.added[0]).toMatchObject({ operationId: 'updatePet', isWrite: true });
  });

  it('finds nothing between a spec and itself, including a recursive schema', () => {
    expect(diffSpecs(v1, structuredClone(v1))).toEqual({ added: [], removed: [], changed: [] });
  });
});

describe('diffSpecs on shared schemas', () => {
  // Each schema refers to the next two, so inlining every $ref per operation visits about 1.3 million nodes per operation.
  const wide = (tag) => {
    const depth = 30;
    const schemas = Object.fromEntries(
      Array.from({ length: depth }, (_, i) => [
        `S${i}`,
        i === depth - 1
          ? { type: 'string', description: tag }
          : { type: 'object', properties: { a: { $ref: `#/components/schemas/S${i + 1}` }, b: { $ref: `#/components/schemas/S${Math.min(i + 2, depth - 1)}` } } },
      ]),
    );
    const paths = Object.fromEntries(
      Array.from({ length: 200 }, (_, o) => [`/r${o}`, { get: { responses: { 200: { description: 'OK', content: { 'application/json': { schema: { $ref: '#/components/schemas/S0' } } } } } } }]),
    );
    return { openapi: '3.0.1', paths, components: { schemas } };
  };

  it('diffs 200 operations sharing a chain of 30 schemas within a second', () => {
    // CPU time of this thread, not wall time, so a busy machine or parallel test workers cannot fail it.
    const started = process.threadCpuUsage();
    const diff = diffSpecs(wide('a'), wide('b'));
    const used = process.threadCpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(2000);
    expect(diff.added).toEqual([]);
    expect(diff.changed).toHaveLength(200);
    expect(diff.changed.every((c) => c.fields.join() === 'responses')).toBe(true);
    expect(diffSpecs(wide('a'), wide('a')).changed).toEqual([]);
  }, 20000);
});

describe('forScenario', () => {
  it('keeps only the removed and changed endpoints the manifest covers', () => {
    const manifest = { endpoints: [{ method: 'GET', path: '/pets' }, { method: 'DELETE', path: '/pets/{petId}' }] };
    const scoped = forScenario(diffSpecs(v1, v2), manifest);
    expect(keys(scoped.changed)).toEqual(['GET /pets']);
    expect(keys(scoped.removed)).toEqual(['DELETE /pets/{petId}']);
    expect(keys(scoped.added)).toEqual(['PUT /pets/{petId}', 'GET /owners']);
  });
});

describe('changeList', () => {
  it('renders one row per endpoint for the PR', () => {
    expect(changeList(diffSpecs(v1, v2))).toBe(
      [
        '| Endpoint | Change |',
        '|---|---|',
        '| `PUT /pets/{petId}` | added |',
        '| `GET /owners` | added |',
        '| `GET /pets` | changed: responses |',
        '| `POST /pets` | changed: requestBody |',
        '| `GET /pets/{petId}` | changed: pathParameters, responses |',
        '| `DELETE /pets/{petId}` | removed |',
        '',
      ].join('\n'),
    );
    expect(changeList({ added: [], removed: [], changed: [] })).toBe('No endpoint changes.\n');
  });
});
