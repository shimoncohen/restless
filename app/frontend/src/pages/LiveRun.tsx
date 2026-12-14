import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, LinearProgress, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography } from '@mui/material';
import { blueberryTwilightPalette } from '@mui/x-charts/colorPalettes';
import { useEffect, useReducer, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, type Run } from '../api';
import { Row } from '../components/Charts';
import { ErrorAlert, Facts, PageHead, Panel, Timeline, itemLabel } from '../components/common';
import { formatDateTime, formatDuration, formatMs, formatPercent } from '../format';
import { useLoad, useNow } from '../hooks';
import { applyEvent, connectionMessage, initialLive, liveScopes, loadElapsedSec, progressMessage, unavailableMessages, type LiveScope, type LiveState } from '../liveView';
import { totalSec } from '../runState';
import { phases, runTitle } from '../runView';
import { useTokens } from '../theme';

function RestartDialog({ run, onClose }: { run: Run; onClose: () => void }) {
  const navigate = useNavigate();
  const [rates, setRates] = useState(run.items.map((i) => String(i.rate)));
  const [confirm, setConfirm] = useState('');
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const environments = useLoad(() => api.environments(), 'environments');
  const isProd = environments.data?.find((e) => e.name === run.environment)?.isProd ?? false;

  async function restart(): Promise<void> {
    const numbers = rates.map(Number);
    if (numbers.some((n) => !Number.isInteger(n) || n < 1)) {
      setProblem('Each rate must be a whole number of at least 1.');
      return;
    }
    setBusy(true);
    try {
      const next = await api.restartRun(run.id, numbers, isProd ? confirm.trim() : undefined);
      void navigate(`/run/${next.id}`);
      onClose();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs" aria-labelledby="restart-title">
      <DialogTitle id="restart-title">Restart with new rate</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          This stops the run and starts a new one with the same setup and these peak rates.
        </Typography>
        <Stack sx={{ gap: 2, pt: 0.5 }}>
          {run.items.map((_, index) => (
            <TextField
              key={index}
              size="small"
              type="number"
              label={`${itemLabel(run, index)} (req/s)`}
              value={rates[index]}
              onChange={(event) => setRates(rates.map((r, i) => (i === index ? event.target.value : r)))}
              slotProps={{ htmlInput: { min: 1, step: 1 } }}
            />
          ))}
          {isProd && (
            <TextField size="small" label="Type the environment name" value={confirm} onChange={(event) => setConfirm(event.target.value)} />
          )}
          <ErrorAlert message={problem ?? environments.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" disabled={busy || !environments.data} onClick={() => void restart()}>
          Restart
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function useLive(runId: string) {
  const [state, dispatch] = useReducer(applyEvent, initialLive);
  useEffect(() => {
    const source = new EventSource(`/runs/${runId}/live`);
    const on = (type: 'windows' | 'window' | 'status') => source.addEventListener(type, (e) => dispatch({ type, data: JSON.parse((e as MessageEvent<string>).data) } as never));
    on('windows');
    on('window');
    on('status');
    source.onopen = () => dispatch({ type: 'open' });
    source.onerror = () => dispatch({ type: source.readyState === EventSource.CLOSED ? 'closed' : 'error' });
    source.addEventListener('end', () => {
      dispatch({ type: 'end' });
      source.close();
    });
    return () => source.close();
  }, [runId]);
  return state;
}

function LiveScopeView({ scope, title }: { scope: LiveScope; title: string }) {
  const tokens = useTokens();
  const colors = [tokens.series, ...blueberryTwilightPalette(tokens.mode)];
  const { current } = scope;
  const series = (label: string, data: (number | null)[]) => ({ label, data });
  return (
    <Panel title={title}>
      <Facts
        label={`${title}, now`}
        items={[
          ['Rate', `${Number(current.rate.toFixed(1))} req/s`],
          ['Errors', formatPercent(current.errorPct === null ? null : current.errorPct / 100)],
          ['p95 latency', formatMs(current.p95Ms)],
          ['p99 latency', formatMs(current.p99Ms)],
        ]}
      />
      <Box sx={{ mt: 1 }}>
        <Row title="Rate, req/s" times={scope.times} series={[series('Rate', scope.rate)]} colors={colors} format={(v) => `${Number(v.toFixed(1))}/s`} />
        <Row title="Errors, %" times={scope.times} series={[series('Errors', scope.errorPct)]} colors={colors} format={(v) => `${Number(v.toFixed(1))}%`} zeroNote="None" />
        <Row title="p95 and p99, ms" times={scope.times} series={[series('p95', scope.p95Ms), series('p99', scope.p99Ms)]} colors={colors} format={formatMs} legend />
      </Box>
    </Panel>
  );
}

function LiveNumbers({ run, live }: { run: Run; live: LiveState }) {
  const scopes = liveScopes(live);
  const unavailable = unavailableMessages(live);
  const connection = connectionMessage(live);
  // With one item the whole run would repeat the same numbers.
  const shown = run.items.length === 1 ? scopes.filter((s) => s.item !== null) : scopes;
  return (
    <>
      {connection && <Alert severity="warning">{connection}</Alert>}
      {unavailable.map((message) => (
        <Alert key={message} severity="info">
          {message}
        </Alert>
      ))}
      {scopes.length === 0 && !connection && unavailable.length === 0 && <Alert severity="info">Waiting for the first live numbers…</Alert>}
      {shown.map((scope) => (
        <LiveScopeView key={scope.item ?? 'overall'} scope={scope} title={itemLabel(run, scope.item)} />
      ))}
    </>
  );
}

export function LiveRun({ run, error }: { run: Run; error: string | undefined }) {
  const now = useNow(1000, true);
  const [problem, setProblem] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const live = useLive(run.id);
  const total = totalSec(run);
  const elapsed = loadElapsedSec(live, total, now);
  const canAct = run.state === 'starting' || run.state === 'running';

  async function stop(): Promise<void> {
    setStopping(true);
    try {
      await api.stopRun(run.id);
      setProblem(undefined);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
      setStopping(false);
    }
  }

  return (
    <>
      <PageHead
        title={runTitle(run)}
        sub={`Live run ${run.id} in ${run.environment}, started by ${run.startedBy}.`}
        actions={
          <>
            <Button variant="outlined" color="inherit" disabled={!canAct || run.stopRequestedAt !== null} onClick={() => setRestarting(true)}>
              Restart with new rate
            </Button>
            <Button variant="contained" color="error" disabled={!canAct || stopping || run.stopRequestedAt !== null} onClick={() => void stop()}>
              Stop
            </Button>
          </>
        }
      />
      <ErrorAlert message={error ? `Cannot reach the API, retrying: ${error}` : problem} />
      <Timeline phases={phases(run, now)} />
      <Panel>
        {run.state === 'collecting' ? (
          <Typography>All pods have finished. Collecting their results…</Typography>
        ) : (
          <>
            <Typography sx={{ mb: 1 }}>
              {progressMessage(run.state, elapsed, total)}
            </Typography>
            <LinearProgress
              variant={run.state === 'running' && elapsed !== undefined ? 'determinate' : 'indeterminate'}
              value={total > 0 ? ((elapsed ?? 0) / total) * 100 : 0}
              aria-label="Run progress"
              sx={{ height: 8, borderRadius: '4px' }}
            />
          </>
        )}
        {run.stopRequestedAt && <Alert severity="warning" sx={{ mt: 2 }}>Stop requested at {formatDateTime(run.stopRequestedAt)}. The run ends when its pods are gone.</Alert>}
      </Panel>
      {(run.state === 'running' || run.state === 'collecting') && <LiveNumbers run={run} live={live} />}
      <Facts
        items={[
          ['Environment', run.environment],
          ['Pods', run.pods],
          ['Peak rate', `${run.peakRate} req/s`],
          ['Started by', run.startedBy],
          ['Started', formatDateTime(run.startedAt)],
        ]}
      />
      <Panel title={<span id="items">Items</span>} aria-labelledby="items">
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small" aria-labelledby="items" sx={{ minWidth: 560 }}>
            <TableHead>
              <TableRow>
                <TableCell>Item</TableCell>
                <TableCell>Profile</TableCell>
                <TableCell align="right">Peak rate</TableCell>
                <TableCell align="right">Duration</TableCell>
                <TableCell>Target</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {run.items.map((item, index) => (
                <TableRow key={index}>
                  <TableCell>{itemLabel(run, index)}</TableCell>
                  <TableCell>{item.profile}</TableCell>
                  <TableCell align="right">{item.rate}/s</TableCell>
                  <TableCell align="right">{formatDuration(item.durationSec)}</TableCell>
                  <TableCell sx={{ overflowWrap: 'anywhere' }}>{run.targets[item.scenario]}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      </Panel>
      {restarting && <RestartDialog run={run} onClose={() => setRestarting(false)} />}
    </>
  );
}
