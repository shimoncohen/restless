import { Button, Stack, Typography } from '@mui/material';
import { Link } from 'react-router';
import type { Scenario, ScenarioRepo } from '../api';
import { runLink } from '../catalogView';
import { Panel } from './common';
import { RepoLink } from './RepoLink';
import { PHONE } from '../theme';

export function OtherScenarios({ scenarios, repos }: { scenarios: Scenario[]; repos: ScenarioRepo[] | undefined }) {
  if (scenarios.length === 0) return null;
  return (
    <Panel title="Scenarios without an API here">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Their manifest&apos;s service matches no API in this environment. Add the API by hand to see their status.
      </Typography>
      <Stack sx={{ gap: 1 }}>
        {scenarios.map((s) => (
          <Stack key={s.name} direction="row" sx={{ alignItems: 'center', gap: '8px 16px', flexWrap: 'wrap' }}>
            <Typography sx={{ fontWeight: 600 }}>{s.name}</Typography>
            <Typography variant="body2" color="text.secondary">
              service {s.service}
            </Typography>
            <RepoLink repo={s.repo} repos={repos} />
            <Button component={Link} to={runLink(s.name)} size="small" variant="outlined" aria-label={`Run ${s.name}`} sx={{ ml: 'auto', [PHONE]: { ml: 0 } }}>
              Run…
            </Button>
          </Stack>
        ))}
      </Stack>
    </Panel>
  );
}
