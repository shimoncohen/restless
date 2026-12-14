import { Typography } from '@mui/material';
import { useParams } from 'react-router';
import { api } from '../api';
import { ErrorAlert } from '../components/common';
import { usePoll } from '../hooks';
import { isActive } from '../runState';
import { LiveRun } from './LiveRun';
import { Report } from './Report';

export function RunPage() {
  const { id = '' } = useParams();
  const { data: run, error } = usePoll(() => api.getRun(id), 2000, (r) => !isActive(r.state), id);

  if (!run) {
    return error ? <ErrorAlert message={error} /> : <Typography>Loading…</Typography>;
  }
  return isActive(run.state) ? <LiveRun run={run} error={error} /> : <Report run={run} />;
}
