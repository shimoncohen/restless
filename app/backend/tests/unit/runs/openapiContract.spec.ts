import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, it, expect } from 'vitest';
import { MAX_RUN_ID_LENGTH, RUN_ID_PATTERN } from '@src/runs/models/runId';

describe('openapi3.yaml', () => {
  it('should bound the runId schema by the same rule as isValidRunId', () => {
    const spec = parse(readFileSync('openapi3.yaml', 'utf8')) as { components: { schemas: { runId: { maxLength: number; pattern: string } } } };
    const { runId } = spec.components.schemas;

    expect(runId.maxLength).toBe(MAX_RUN_ID_LENGTH);
    expect(runId.pattern).toBe(RUN_ID_PATTERN.source);
  });

  it('should describe the windows event of the live stream as an array of liveWindow', () => {
    const spec = parse(readFileSync('openapi3.yaml', 'utf8')) as {
      paths: Record<string, { get: { responses: Record<string, { content: Record<string, { schema: { oneOf: { $ref: string }[] } }> }> } }>;
    };
    const refs = spec.paths['/runs/{runId}/live']?.get.responses['200']?.content['text/event-stream']?.schema.oneOf.map((s) => s.$ref);

    expect(refs).toContain('#/components/schemas/liveWindows');
  });
});
