import { Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, Link as MuiLink, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, type GoalName, type Run, type RunResult, type TargetMetrics } from '../api';
import { Charts, Row } from '../components/Charts';
import { ErrorAlert, Facts, PageHead, Panel, StatusIcon, Timeline, goalWord, itemLabel } from '../components/common';
import { GOAL_LABELS, NONE, formatBytes, formatDateTime, formatDuration, formatGoalValue, formatMs, formatPercent, formatRate, joinNotes, peakNote } from '../format';
import { useLoad } from '../hooks';
import { downloadReport } from '../reportExport';
import { formFromRun } from '../runForm';
import { banner, cleanupNotice, totalSec } from '../runState';
import { memoryShare, memoryWarning, mixLine, pickedLine, phases, requestsLine, runTitle, saturated } from '../runView';
import { hasPending, serviceCards, type ServiceCard } from '../serviceMetricsView';
import { PHONE, restless, useTokens } from '../theme';

type GoalRow = RunResult['goals'][number];

function GoalBar({ goal }: { goal: GoalRow }) {
  const scale = Math.max(goal.actual ?? 0, goal.target) * 1.25 || 1;
  const pct = (v: number): string => `${Math.min(100, (v / scale) * 100)}%`;
  return (
    <Box aria-hidden="true" sx={{ position: 'relative', height: 12 }}>
      <Box sx={{ position: 'absolute', inset: '3px 0', borderRadius: '3px', bgcolor: restless('track') }} />
      <Box sx={{ position: 'absolute', top: '3px', bottom: '3px', left: 0, width: pct(goal.actual ?? 0), borderRadius: '3px', bgcolor: 'primary.main' }} />
      <Box sx={{ position: 'absolute', top: 0, bottom: 0, width: 2, left: `calc(${pct(goal.target)} - 1px)`, bgcolor: 'text.primary' }} />
    </Box>
  );
}

function GoalsPanel({ run, results }: { run: Run; results: RunResult[] }) {
  const rows = results.flatMap((result) => result.goals.map((goal) => ({ result, goal })));
  const scoped = results.length > 1;
  return (
    <Panel title="Goals" aria-label="Goals">
      {rows.length === 0 && <Typography variant="body2">No goals were set for this run.</Typography>}
      {rows.map(({ result, goal }) => {
        const name = goal.goal as GoalName;
        return (
          <Box key={`${result.item}-${goal.goal}`} sx={{ py: 1.5, borderTop: 1, borderColor: 'divider', display: 'flex', flexDirection: 'column', gap: 1 }}>
            <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, fontSize: 14 }}>
              <span>
                {scoped && <Box component="span" sx={{ color: 'text.secondary' }}>{itemLabel(run, result.item)}, </Box>}
                {scoped ? GOAL_LABELS[name].toLowerCase() : GOAL_LABELS[name]}
              </span>
              <b>{formatGoalValue(name, goal.actual)}</b>
            </Box>
            <GoalBar goal={goal} />
            <Typography component="span" sx={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: '6px' }} color="text.secondary">
              <StatusIcon tone={goal.ok ? 'success' : 'error'} size={12} />
              Goal {goalWord(name)} {formatGoalValue(name, goal.target)}, {goal.ok ? 'met' : 'not met'}
            </Typography>
          </Box>
        );
      })}
    </Panel>
  );
}

function MeasuresTable({ run, results }: { run: Run; results: RunResult[] }) {
  return (
    <Panel title={<span id="measurements">Measurements</span>} aria-labelledby="measurements">
      <Box sx={{ overflowX: 'auto' }}>
        <Table size="small" aria-labelledby="measurements" sx={{ minWidth: 680 }}>
          <TableHead>
            <TableRow>
              <TableCell>Scope</TableCell>
              <TableCell align="right">Requests</TableCell>
              <TableCell align="right">Errors</TableCell>
              <TableCell align="right">Rate</TableCell>
              <TableCell align="right">p50</TableCell>
              <TableCell align="right">p95</TableCell>
              <TableCell align="right">p99</TableCell>
              <TableCell align="right">Dropped iterations</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {results.map((r) => (
              <TableRow key={r.item ?? 'overall'}>
                <TableCell>{itemLabel(run, r.item)}</TableCell>
                <TableCell align="right">{r.requests}</TableCell>
                <TableCell align="right">
                  {r.errors} ({formatPercent(r.errorRate)})
                </TableCell>
                <TableCell align="right">{formatRate(r.achievedRate)}</TableCell>
                <TableCell align="right">{formatMs(r.p50Ms)}</TableCell>
                <TableCell align="right">{formatMs(r.p95Ms)}</TableCell>
                <TableCell align="right">{formatMs(r.p99Ms)}</TableCell>
                <TableCell align="right">{r.droppedIterations}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Panel>
  );
}

const BYTES_PER_MIB = 1024 * 1024;

function PodsTable({ run }: { run: Run }) {
  const bytes = (b: number | null) => (b === null ? NONE : formatBytes(b));
  return (
    <Panel title={<span id="run-pods">Run pods</span>} aria-labelledby="run-pods">
      <Box sx={{ overflowX: 'auto' }}>
        <Table size="small" aria-labelledby="run-pods" sx={{ minWidth: 560 }}>
          <TableHead>
            <TableRow>
              <TableCell>Pod</TableCell>
              <TableCell align="right">Peak memory</TableCell>
              <TableCell align="right">Memory limit</TableCell>
              <TableCell align="right">Peak of limit</TableCell>
              <TableCell align="right">Peak VUs</TableCell>
              <TableCell align="right">Memory per VU</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {run.podResults.map((p) => (
              <TableRow key={p.pod}>
                <TableCell>{p.pod}</TableCell>
                <TableCell align="right">{bytes(p.memoryPeakBytes)}</TableCell>
                <TableCell align="right">{bytes(p.memoryLimitBytes)}</TableCell>
                <TableCell align="right">{formatPercent(memoryShare(p))}</TableCell>
                <TableCell align="right">{p.vusMax ?? NONE}</TableCell>
                <TableCell align="right">{p.memoryPerVuMi === null ? NONE : formatBytes(p.memoryPerVuMi * BYTES_PER_MIB)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Panel>
  );
}

function ServiceTarget({ card, retrying, onRetry }: { card: ServiceCard; retrying: boolean; onRetry: () => void }) {
  const tokens = useTokens();
  return (
    <Box sx={{ py: 1.5, borderTop: 1, borderColor: 'divider', '&:first-of-type': { borderTop: 0, pt: 0 } }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: '4px 12px' }}>
        <Typography component="h3" sx={{ fontSize: 15, fontWeight: 600, overflowWrap: 'anywhere' }}>
          {card.target}
        </Typography>
        {card.restarts && (
          <Typography component="span" sx={{ fontSize: 13 }} color="text.secondary">
            {card.restarts}
          </Typography>
        )}
      </Box>
      {card.statusText && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px', my: 1 }}>
          <Typography variant="body2" color="text.secondary">
            {card.statusText}
          </Typography>
          {card.retry && (
            <Button size="small" variant="outlined" color="inherit" data-export="omit" disabled={retrying} onClick={onRetry} sx={{ borderColor: restless('inputBorder') }}>
              {retrying ? 'Retrying' : 'Retry'}
            </Button>
          )}
        </Box>
      )}
      {card.rows.map((row) => (
        <Row key={row.title} title={row.title} times={row.times} series={row.series} colors={[tokens.series]} format={row.format} zeroNote={row.zeroNote} note={row.note} />
      ))}
      {card.pods.length > 0 && (
        <Accordion disableGutters sx={{ border: 0, bgcolor: 'transparent', '&::before': { display: 'none' } }}>
          <AccordionSummary sx={{ px: 0, minHeight: 0, fontSize: 13, color: 'text.secondary' }} expandIcon={<span aria-hidden="true">▾</span>}>
            Each pod ({card.pods.length})
          </AccordionSummary>
          <AccordionDetails sx={{ px: 0, pt: 0 }}>
            {card.pods.map((pod) => (
              <Box key={pod.pod} component="section" aria-label={`Pod ${pod.pod}`} sx={{ pt: 1 }}>
                <Typography component="h4" sx={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>
                  {pod.pod}
                </Typography>
                {pod.rows.map((row) => (
                  <Row key={row.title} title={row.title} times={row.times} series={row.series} colors={[tokens.series]} format={row.format} note={row.note} />
                ))}
              </Box>
            ))}
          </AccordionDetails>
        </Accordion>
      )}
    </Box>
  );
}

function ServiceSide({ runId, metrics, onChange }: { runId: string; metrics: TargetMetrics[]; onChange: () => void }) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  const retry = () => {
    setRetrying(true);
    setError(undefined);
    api
      .retryServiceMetrics(runId)
      .then(onChange)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setRetrying(false));
  };
  return (
    <Panel title="Service side" aria-label="Service side">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        The service's own CPU and memory per pod against their limits, restarts, latency and request rates over the run and one minute after, copied from Prometheus.
      </Typography>
      <ErrorAlert message={error} />
      {serviceCards(metrics).map((card) => (
        <ServiceTarget key={card.target} card={card} retrying={retrying} onRetry={retry} />
      ))}
    </Panel>
  );
}

function Sub({ run }: { run: Run }) {
  const pods = run.pods === 1 ? '1 pod' : `${run.pods} pods`;
  const ranMs = run.startedAt ? Date.parse(run.collectingAt ?? run.endedAt ?? '') - Date.parse(run.startedAt) : NaN;
  const ran = ranMs >= 0 ? `, ran ${formatDuration(ranMs / 1000)}` : '';
  const at = run.startedAt ? ` at ${formatDateTime(run.startedAt)}` : '';
  return (
    <>
      <MuiLink component={Link} to="/history">
        History
      </MuiLink>{' '}
      / run {run.id}. {run.peakRate} req/s for {formatDuration(totalSec(run))} planned{ran} on {pods} in {run.environment}, started by {run.startedBy}
      {at}.
      {run.restartedFrom && (
        <>
          {' '}
          Restarted from <MuiLink component={Link} to={`/run/${run.restartedFrom}`}>{run.restartedFrom}</MuiLink>.
        </>
      )}
      {run.exitCodes && <> Pod exit codes: {run.exitCodes.map((c) => c ?? '?').join(', ')}.</>}
    </>
  );
}

function goalNote(result: RunResult, goal: GoalName) {
  const verdict = result.goals.find((g) => g.goal === goal);
  return verdict ? (
    <>
      <StatusIcon tone={verdict.ok ? 'success' : 'error'} size={12} />
      goal {goalWord(goal)} {formatGoalValue(goal, verdict.target)}, {verdict.ok ? 'met' : 'not met'}
    </>
  ) : undefined;
}

function rateNote(overall: RunResult) {
  const notes = joinNotes<ReactNode>(goalNote(overall, 'minRate'), peakNote(overall.peakRate));
  return notes?.map((n, i) => <Fragment key={i}>{n}</Fragment>);
}

const SERVICE_METRICS_POLL_MS = 15_000;

export function Report({ run }: { run: Run }) {
  const navigate = useNavigate();
  const results = useLoad(() => api.results(run.id), run.id);
  const series = useLoad(() => api.timeseries(run.id), run.id);
  const waitingForMetrics = results.data !== undefined && hasPending(results.data.serviceMetrics);
  const { reload } = results;
  useEffect(() => {
    if (!waitingForMetrics) return undefined;
    const timer = setInterval(reload, SERVICE_METRICS_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingForMetrics, reload]);
  const status = banner(run);
  const rows = results.data?.results ?? [];
  const anySaturated = rows.some(saturated);
  const overall = rows.find((r) => r.item === null);
  const droppedNote = anySaturated ? 'k6 could not keep up' : overall?.droppedIterations ? 'too few to change the result' : 'k6 kept up';
  const hasSeries = series.data?.series.some((s) => s.points.length > 0) ?? false;
  const cleanup = results.data && cleanupNotice(results.data.cleanup);
  const memory = memoryWarning(run);

  return (
    <>
      <PageHead
        title={runTitle(run)}
        sub={<Sub run={run} />}
        actions={
          <>
            <Button variant="outlined" color="inherit" data-export="omit" onClick={() => downloadReport(run.id, runTitle(run))} sx={{ borderColor: restless('inputBorder') }}>
              Download report
            </Button>
            {results.data?.requests && (
              <Box data-export="omit" sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px' }}>
                <Button variant="outlined" color="inherit" component="a" href={api.requestsUrl(run.id)} sx={{ borderColor: restless('inputBorder') }}>
                  Export requests
                </Button>
                <Typography variant="caption" color="text.secondary">
                  {requestsLine(results.data.requests)}
                </Typography>
              </Box>
            )}
            <Button variant="contained" data-export="omit" onClick={() => void navigate('/new', { state: { form: formFromRun(run) } })}>
              Run again
            </Button>
          </>
        }
      />
      <Timeline phases={phases(run, Date.now())} />
      {status.detail && (
        <Alert severity={status.tone}>
          <strong>{status.title}</strong>
          <Box>{status.detail}</Box>
        </Alert>
      )}
      {cleanup && <Alert severity={cleanup.tone}>{cleanup.text}</Alert>}
      {anySaturated && (
        <Alert severity="warning">k6 dropped 1% or more of an item's iterations because all its VUs were busy, usually waiting on slow responses, so the achieved rate is below the target.</Alert>
      )}
      {memory && <Alert severity="warning">{memory}</Alert>}
      <ErrorAlert message={results.error ?? series.error} />
      {results.data && rows.length === 0 && <Alert severity="info">This run has no results: it ended before its goals could be judged.</Alert>}

      {overall && (
        <Facts
          items={[
            ['Requests', overall.requests, run.pods === 1 ? 'from 1 pod' : `across ${run.pods} pods`],
            ['p95 latency', formatMs(overall.p95Ms), goalNote(overall, 'p95Ms')],
            ['Errors', formatPercent(overall.errorRate), goalNote(overall, 'errorRate')],
            ['Achieved rate', formatRate(overall.achievedRate), rateNote(overall)],
            ['Dropped iterations', overall.droppedIterations, droppedNote],
          ]}
        />
      )}

      {(rows.length > 0 || hasSeries) && (
        <Box sx={{ display: 'grid', gridTemplateColumns: rows.length > 0 && hasSeries ? 'minmax(0, 1fr) 320px' : 'minmax(0, 1fr)', gap: '20px', alignItems: 'start', [PHONE]: { gridTemplateColumns: 'minmax(0, 1fr)' } }}>
          {hasSeries && series.data && (
            <Panel title="Over time" aria-label="Metrics over time">
              <Charts series={series.data.series} labelOf={(item) => itemLabel(run, item)} />
            </Panel>
          )}
          {rows.length > 0 && <GoalsPanel run={run} results={rows} />}
        </Box>
      )}
      {series.data && !hasSeries && <Alert severity="info">No time series for this run.</Alert>}

      {rows.length > 0 && <MeasuresTable run={run} results={rows} />}
      {run.podResults.length > 0 && <PodsTable run={run} />}
      {results.data?.samplers.map((sampler) => {
        const picked = pickedLine(run, sampler);
        return (
          <Typography key={sampler.item} variant="body2" color="text.secondary">
            {itemLabel(run, sampler.item)}: {mixLine(sampler)}
            {picked && ` · ${picked}`}
          </Typography>
        );
      })}
      {results.data && results.data.serviceMetrics.length > 0 && (
        <ServiceSide runId={run.id} metrics={results.data.serviceMetrics} onChange={results.reload} />
      )}
    </>
  );
}
