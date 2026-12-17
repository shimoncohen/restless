import type { components } from '@openapi';
import type { Prisma, TeardownStatus } from '@src/db/prisma/generated/client/client';
import type { ScenarioSource } from '@src/scenarios/scenarioSource';

type CleanupView = components['schemas']['cleanup'];

interface CleanupRow {
  endedAt: Date | null;
  teardownStatus: TeardownStatus | null;
  teardownMessage: string | null;
  items: { scenario: string }[];
}

// The backend cannot load a scenario's module, which imports k6, to see whether it exports teardown; write-enabled
// scenarios must export one, so they stand in for it.
const writingScenarios = (scenarios: ScenarioSource): string[] =>
  scenarios.manifests.filter((m) => (m.writeEnabled?.length ?? 0) > 0).map((m) => m.name);

function cleanupOf(run: CleanupRow, writing: string[]): CleanupView {
  if (run.teardownStatus !== null) return { status: run.teardownStatus, message: run.teardownMessage };
  const writes = run.items.some((item) => writing.includes(item.scenario));
  return { status: writes && run.endedAt !== null ? 'unconfirmed' : 'none', message: null };
}

const cleanupProblem = (writing: string[]): Prisma.RunWhereInput => ({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Prisma's operator name
  OR: [{ teardownStatus: 'failed' }, { teardownStatus: null, endedAt: { not: null }, items: { some: { scenario: { in: writing } } } }],
});

export { cleanupOf, cleanupProblem, writingScenarios };
