import { describe, it, expect } from 'vitest';
import { parseSections, checkSections } from '../scripts/lib/sections.mjs';

const source = [
  "import { check } from 'k6';",
  '',
  '// restless:begin GET /pets',
  'function listPets(ctx) {}',
  '// restless:end GET /pets',
  '',
  '// a hand-written helper, kept by updates',
  'function custom() {}',
  '',
  '// restless:begin mix',
  'const MIX = [[listPets, 1]];',
  '// restless:end mix',
].join('\n');

describe('parseSections', () => {
  it('finds each section with its lines', () => {
    expect(parseSections(source)).toEqual({
      sections: [
        { key: 'GET /pets', begin: 3, end: 5 },
        { key: 'mix', begin: 10, end: 12 },
      ],
      problems: [],
    });
  });

  it('accepts a file without sections', () => {
    expect(parseSections("export function iterate() {}\n")).toEqual({ sections: [], problems: [] });
  });

  it('reports unclosed, nested, stray, duplicate and malformed markers', () => {
    const bad = [
      '// restless:begin GET /a',
      '// restless:begin GET /b',
      '// restless:end GET /b',
      '// restless:end GET /x',
      '// restless:begin GET /b',
      '// restless:end GET /b',
      '// restless:begin Not A Key',
      '// restless:end Not A Key',
      '// restless:begin GET /c',
    ].join('\n');
    expect(parseSections(bad).problems).toEqual([
      'line 2: restless:begin GET /b inside GET /a (opened at line 1)',
      'line 1: restless:begin GET /a is never closed',
      'line 4: restless:end GET /x without restless:begin',
      'line 5: section GET /b appears twice',
      'line 7: "Not A Key" is neither an endpoint ("GET /path") nor a name',
      'line 8: "Not A Key" is neither an endpoint ("GET /path") nor a name',
      'line 9: restless:begin GET /c is never closed',
    ]);
  });

  it('reports an end that closes a different section', () => {
    expect(parseSections('// restless:begin GET /a\n// restless:end GET /b\n')).toEqual({
      sections: [],
      problems: ['line 2: restless:end GET /b closes GET /a (opened at line 1)'],
    });
  });

  it('reports a marker the pattern does not recognise instead of ignoring it', () => {
    const lines = ['//restless:begin x', '// restless:begin', 'const a = 1; // restless:end x', '// restless:begin ok', '// restless:end ok'].join('\n');
    expect(parseSections(lines)).toEqual({
      sections: [{ key: 'ok', begin: 4, end: 5 }],
      problems: [
        'line 1: malformed marker "//restless:begin x" (expected "// restless:begin <key>")',
        'line 2: malformed marker "// restless:begin" (expected "// restless:begin <key>")',
        'line 3: malformed marker "const a = 1; // restless:end x" (expected "// restless:begin <key>")',
      ],
    });
  });
});

describe('checkSections', () => {
  it('requires every endpoint section to be a manifest endpoint', () => {
    expect(checkSections('pets', source, { endpoints: [{ method: 'GET', path: '/pets' }] })).toEqual([]);
    expect(checkSections('pets', source, { endpoints: [{ method: 'GET', path: '/owners' }] })).toEqual([
      'pets/requests.js: line 3: section GET /pets is not in manifest.yaml endpoints',
    ]);
  });
});
