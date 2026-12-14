import { Box, Link as MuiLink, MenuItem, Paper, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TablePagination, TableRow, TextField, Typography } from '@mui/material';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type RunState } from '../api';
import { ErrorAlert, StateChip, runHref } from '../components/common';
import { formatDateTime, formatDuration } from '../format';
import { useLoad } from '../hooks';
import { cleanupNotice, elapsedSec } from '../runState';
import { sentence } from '../runView';
import { PHONE } from '../theme';

const STATES: RunState[] = ['pending', 'starting', 'running', 'collecting', 'passed', 'failed', 'finished', 'aborted', 'error'];

export function History() {
  const [environment, setEnvironment] = useState('');
  const [state, setState] = useState('');
  const [cleanup, setCleanup] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const environments = useLoad(() => api.environments(), 'environments');
  const runs = useLoad(
    () => api.listRuns({ environment, state, cleanup, limit: pageSize, offset: page * pageSize }),
    `${environment}|${state}|${cleanup}|${page}|${pageSize}`
  );
  const leftovers = cleanup === 'problem';

  // Rows clear while another page loads; the last total keeps the pager's page in range meanwhile.
  const lastTotal = useRef(0);
  if (runs.data) lastTotal.current = runs.data.total;

  const filter = (set: (value: string) => void) => (event: { target: { value: string } }) => {
    set(event.target.value);
    setPage(0);
  };

  return (
    <>
      <Typography variant="h1">History</Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ gap: 2 }}>
        <TextField select size="small" label="Environment" value={environment} onChange={filter(setEnvironment)} sx={{ minWidth: 180 }}>
          <MenuItem value="">All</MenuItem>
          {(environments.data ?? []).map((e) => (
            <MenuItem key={e.name} value={e.name}>
              {e.name}
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="State" value={state} onChange={filter(setState)} sx={{ minWidth: 180 }}>
          <MenuItem value="">All</MenuItem>
          {STATES.map((s) => (
            <MenuItem key={s} value={s}>
              {sentence(s)}
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="Cleanup" value={cleanup} onChange={filter(setCleanup)} sx={{ minWidth: 240 }}>
          <MenuItem value="">All</MenuItem>
          <MenuItem value="problem">Failed or not confirmed</MenuItem>
        </TextField>
      </Stack>
      {leftovers && (
        <Typography variant="body2" color="text.secondary">
          These write runs may have left test data in their targets. The data carries the run ID shown here.
        </Typography>
      )}
      <ErrorAlert message={runs.error ?? environments.error} />
      <Paper>
        <TableContainer>
          <Table size="small" aria-label="Runs" sx={{ minWidth: 720 }}>
            <TableHead>
              <TableRow>
                <TableCell>Started</TableCell>
                <TableCell>Environment</TableCell>
                <TableCell>Scenarios</TableCell>
                <TableCell align="right">Peak rate</TableCell>
                <TableCell align="right">Took</TableCell>
                <TableCell>State</TableCell>
                <TableCell>Started by</TableCell>
                {leftovers && <TableCell>Cleanup</TableCell>}
              </TableRow>
            </TableHead>
            <TableBody>
              {(runs.data?.items ?? []).map((run) => (
                <TableRow key={run.id} hover>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <MuiLink component={Link} to={runHref(run.id)}>
                      {formatDateTime(run.startedAt ?? run.createdAt)}
                    </MuiLink>
                  </TableCell>
                  <TableCell>{run.environment}</TableCell>
                  <TableCell>
                    {run.items.map((i) => i.scenario).join(', ')}
                    {leftovers && (
                      <Box sx={{ color: 'text.secondary', fontSize: 13, overflowWrap: 'anywhere' }}>{Object.values(run.targets).join(', ')}</Box>
                    )}
                  </TableCell>
                  <TableCell align="right">{run.peakRate}/s</TableCell>
                  <TableCell align="right">{run.endedAt ? formatDuration(elapsedSec(run, 0)) : '–'}</TableCell>
                  <TableCell>
                    <StateChip state={run.state} />
                  </TableCell>
                  <TableCell>{run.startedBy}</TableCell>
                  {leftovers && (
                    <TableCell>
                      {cleanupNotice(run.cleanup)?.text}
                      <Box sx={{ color: 'text.secondary', fontSize: 13, fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{run.id}</Box>
                    </TableCell>
                  )}
                </TableRow>
              ))}
              {runs.data?.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={leftovers ? 8 : 7}>
                    <Box sx={{ py: 1 }}>No runs match.</Box>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePagination
          component="div"
          count={runs.data?.total ?? lastTotal.current}
          page={page}
          rowsPerPage={pageSize}
          rowsPerPageOptions={[10, 20, 50]}
          onPageChange={(_, next) => setPage(next)}
          sx={{ [PHONE]: { '& .MuiTablePagination-selectLabel, & .MuiTablePagination-input': { display: 'none' } } }}
          onRowsPerPageChange={(event) => {
            setPageSize(Number(event.target.value));
            setPage(0);
          }}
        />
      </Paper>
    </>
  );
}
