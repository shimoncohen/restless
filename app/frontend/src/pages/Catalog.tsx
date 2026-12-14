import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormHelperText,
  Link as MuiLink,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, type Api, type ScenarioRepo, type ApiDetail, type CoverageStatus, type ScanResult } from '../api';
import {
  STATUS_LABEL,
  STATUS_TONE,
  buildApiRequest,
  emptyAddApiForm,
  ENDPOINT_LABEL,
  addApiProblem,
  checkAddApi,
  instancesLabel,
  repoOfScenario,
  runLink,
  scanError,
  scanProblems,
  scanSummary,
  shortHash,
  skillCommand,
  specHref,
  type AddApiField,
  type AddApiForm,
  type AddApiProblem,
  type SpecSource,
} from '../catalogView';
import { OtherScenarios } from '../components/OtherScenarios';
import { RepoLink } from '../components/RepoLink';
import { ErrorAlert, PageHead, Panel, StateChip, StatusIcon, runHref } from '../components/common';
import { NONE, formatDateTime } from '../format';
import { useLoad } from '../hooks';
import { PHONE } from '../theme';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function StatusBadge({ status, labels = STATUS_LABEL }: { status: CoverageStatus; labels?: Record<CoverageStatus, string> }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap' }}>
      <StatusIcon tone={STATUS_TONE[status]} />
      {labels[status]}
    </Box>
  );
}

function SkillCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  // The clipboard API exists only on HTTPS or localhost; elsewhere the command is selected by hand.
  const canCopy = typeof navigator !== 'undefined' && navigator.clipboard !== undefined;
  return (
    <Stack direction="row" sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
      <Box component="code" sx={{ fontFamily: 'monospace', fontSize: 14, px: 1, py: 0.5, borderRadius: 1, bgcolor: 'action.hover', overflowWrap: 'anywhere' }}>
        {command}
      </Box>
      {canCopy && (
        <Button
          size="small"
          variant="outlined"
          onClick={() =>
            void navigator.clipboard.writeText(command).then(() => {
              setCopied(true);
            })
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      )}
    </Stack>
  );
}

function Instances({ detail }: { detail: ApiDetail }) {
  return (
    <TableContainer tabIndex={0} role="region" aria-label={`Instances of ${detail.name}, scrollable`}>
      <Table size="small" aria-label={`Instances of ${detail.name}`} sx={{ minWidth: 560 }}>
        <TableHead>
          <TableRow>
            <TableCell>Instance</TableCell>
            <TableCell>Base URL</TableCell>
            <TableCell>Spec version</TableCell>
            <TableCell>Last seen</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {detail.instances.map((i) => (
            <TableRow key={i.name} sx={i.current ? undefined : { '& td': { color: 'text.disabled' } }}>
              <TableCell sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{i.name}</TableCell>
              <TableCell sx={{ overflowWrap: 'anywhere' }}>{i.baseUrl}</TableCell>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>
                {i.specHash === null ? (
                  'No spec'
                ) : (
                  <MuiLink href={specHref(detail.environment, detail.name, i.name)} target="_blank" rel="noopener" sx={{ fontFamily: 'monospace' }}>
                    {shortHash(i.specHash)}
                  </MuiLink>
                )}
                {i.current &&
                  (i.differs ? (
                    <Chip size="small" color="warning" label="older version" sx={{ ml: 1 }} />
                  ) : (
                    i.specHash !== null && detail.versionCount > 1 && <Chip size="small" variant="outlined" label="newest" sx={{ ml: 1 }} />
                  ))}
              </TableCell>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{i.current ? formatDateTime(i.lastSeenAt) : `Not seen since ${formatDateTime(i.lastSeenAt)}`}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function DeleteApiDialog({ environment, name, onClose, onDeleted }: { environment: string; name: string; onClose: () => void; onDeleted: () => void }) {
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const close = (): void => {
    if (!busy) onClose();
  };

  async function remove(): Promise<void> {
    setBusy(true);
    try {
      await api.deleteApi(environment, name);
      onDeleted();
    } catch (err) {
      setProblem(messageOf(err));
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={close} fullWidth maxWidth="xs" aria-labelledby="delete-api-title">
      <DialogTitle id="delete-api-title">Delete {name}?</DialogTitle>
      <DialogContent>
        <Typography>
          This removes the API, its instance and its endpoint list from {environment}. Its scenario files and past runs stay. You cannot undo this.
        </Typography>
        <ErrorAlert message={problem} />
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" color="error" disabled={busy} onClick={() => void remove()}>
          {busy ? 'Deleting…' : 'Delete'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ApiDetailPanel({ detail, repos, onDelete }: { detail: ApiDetail; repos: ScenarioRepo[] | undefined; onDelete: () => void }) {
  const command = skillCommand(detail);
  return (
    <Panel title={detail.name} aria-label={`API ${detail.name}`}>
      <Stack sx={{ gap: 1.5 }}>
        <Stack direction="row" sx={{ gap: '8px 20px', flexWrap: 'wrap', alignItems: 'center' }}>
          <StatusBadge status={detail.status} />
          <Typography variant="body2" color="text.secondary">
            {detail.source === 'scan' ? 'Found by a scan' : 'Added by hand'}, {instancesLabel(detail)}, last seen {formatDateTime(detail.lastSeenAt)}
          </Typography>
          {detail.source === 'manual' && (
            <Button size="small" variant="outlined" color="error" onClick={onDelete} sx={{ ml: 'auto', [PHONE]: { ml: 0 } }}>
              Delete API
            </Button>
          )}
        </Stack>
        <Instances detail={detail} />
        {command && (
          <Box>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
              {detail.status === 'outdated' ? 'Update its scenarios' : 'Generate its scenarios'} in Claude Code:
            </Typography>
            <SkillCommand command={command} />
          </Box>
        )}
        {detail.versionCount > 1 && (
          <Typography variant="body2" color="text.secondary">
            The instances run {detail.versionCount} spec versions; the endpoints below are the newest version&apos;s.
          </Typography>
        )}
        {detail.endpoints.length > 0 ? (
          <TableContainer tabIndex={0} role="region" aria-label={`Endpoints of ${detail.name}, scrollable`}>
            <Table size="small" aria-label={`Endpoints of ${detail.name}`} sx={{ minWidth: 560 }}>
              <TableHead>
                <TableRow>
                  <TableCell>Method</TableCell>
                  <TableCell>Path</TableCell>
                  <TableCell>Writes</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Scenarios</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {detail.endpoints.map((e) => (
                  <TableRow key={`${e.method} ${e.path}`}>
                    <TableCell>{e.method}</TableCell>
                    <TableCell sx={{ fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{e.path}</TableCell>
                    <TableCell>{e.isWrite ? <Chip size="small" color="warning" label="write" /> : NONE}</TableCell>
                    <TableCell>
                      <StatusBadge status={e.status} labels={ENDPOINT_LABEL} />
                    </TableCell>
                    <TableCell>{e.scenarios.length > 0 ? e.scenarios.join(', ') : NONE}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        ) : (
          <Typography variant="body2">No spec, so no endpoints are known. Scenarios for it come from cURL commands or a HAR file.</Typography>
        )}
        <Box>
          <Typography variant="h3" sx={{ mb: 1 }}>
            Scenarios
          </Typography>
          {detail.scenarios.length === 0 && <Typography variant="body2">None yet.</Typography>}
          <Stack sx={{ gap: 1 }}>
            {detail.scenarios.map((s) => (
              <Stack key={s.name} direction="row" sx={{ alignItems: 'center', gap: '8px 16px', flexWrap: 'wrap' }}>
                <Typography sx={{ fontWeight: 600 }}>{s.name}</Typography>
                <StatusBadge status={s.status} />
                <RepoLink repo={repoOfScenario(s.name, repos)} repos={repos} />
                <Button component={Link} to={runLink(s.name)} size="small" variant="outlined" aria-label={`Run ${s.name}`} sx={{ ml: 'auto', [PHONE]: { ml: 0 } }}>
                  Run…
                </Button>
              </Stack>
            ))}
          </Stack>
        </Box>
      </Stack>
    </Panel>
  );
}

function ApiDetailLoader({ environment, name, version, repos, onDeleted }: { environment: string; name: string; version: number; repos: ScenarioRepo[] | undefined; onDeleted: () => void }) {
  const detail = useLoad(() => api.getApi(environment, name), `${environment}|${name}|${version}`);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <ErrorAlert message={detail.error} />
      {detail.data && <ApiDetailPanel detail={detail.data} repos={repos} onDelete={() => setDeleting(true)} />}
      {deleting && <DeleteApiDialog environment={environment} name={name} onClose={() => setDeleting(false)} onDeleted={onDeleted} />}
    </>
  );
}

function ApiTable({ apis, selected, onSelect }: { apis: Api[]; selected: string | undefined; onSelect: (name: string) => void }) {
  return (
    <Panel aria-label="APIs" sx={{ p: 0 }}>
      <TableContainer tabIndex={0} role="region" aria-label="APIs, scrollable">
        <Table size="small" aria-label="APIs" sx={{ minWidth: 760 }}>
          <TableHead>
            <TableRow>
              <TableCell>API</TableCell>
              <TableCell>Status</TableCell>
              <TableCell>Instances</TableCell>
              <TableCell align="right">Endpoints</TableCell>
              <TableCell align="right">Scenarios</TableCell>
              <TableCell>Last run</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {apis.map((a) => (
              <TableRow key={a.name} hover selected={a.name === selected}>
                <TableCell>
                  <MuiLink component="button" type="button" onClick={() => onSelect(a.name)} sx={{ fontWeight: 600, textAlign: 'left' }} aria-current={a.name === selected ? 'true' : undefined}>
                    {a.name}
                  </MuiLink>
                </TableCell>
                <TableCell>
                  <StatusBadge status={a.status} />
                </TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>
                  {instancesLabel(a)}
                  {a.instanceCount === 0 && a.goneCount > 0 && (
                    <Typography component="div" variant="body2" color="text.secondary">
                      Not seen since {formatDateTime(a.lastSeenAt)}
                    </Typography>
                  )}
                </TableCell>
                <TableCell align="right">
                  {a.endpointCount}
                  {a.missingCount > 0 && (
                    <Typography component="span" variant="body2" color="text.secondary">
                      {' '}
                      ({a.missingCount} without a scenario)
                    </Typography>
                  )}
                </TableCell>
                <TableCell align="right">{a.scenarioCount}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>
                  {a.lastRun ? (
                    <MuiLink component={Link} to={runHref(a.lastRun.id)} sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>
                      <StateChip state={a.lastRun.state} />
                      {formatDateTime(a.lastRun.createdAt)}
                    </MuiLink>
                  ) : (
                    NONE
                  )}
                </TableCell>
              </TableRow>
            ))}
            {apis.length === 0 && (
              <TableRow>
                <TableCell colSpan={6}>
                  <Box sx={{ py: 1 }}>No APIs yet. Scan the environment or add one.</Box>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </Panel>
  );
}

function AddApiDialog({ environment, onClose, onAdded }: { environment: string; onClose: () => void; onAdded: (name: string) => void }) {
  const phone = useMediaQuery(PHONE);
  const [form, setForm] = useState<AddApiForm>(emptyAddApiForm);
  const [fileName, setFileName] = useState<string>();
  const [problem, setProblem] = useState<AddApiProblem>();
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<AddApiForm>): void => setForm((f) => ({ ...f, ...patch }));
  const fieldProblem = (field: AddApiField): string | undefined => (problem?.field === field ? problem.message : undefined);
  const close = (): void => {
    if (!busy) onClose();
  };

  async function add(): Promise<void> {
    const invalid = checkAddApi(form);
    setProblem(invalid);
    if (invalid) return;
    setBusy(true);
    try {
      const added = await api.addApi(environment, buildApiRequest(form));
      onAdded(added.name);
    } catch (err) {
      setProblem(addApiProblem(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={close}
      fullWidth
      maxWidth="sm"
      fullScreen={phone}
      aria-labelledby="add-api-title"
      slotProps={{
        paper: {
          component: 'form',
          onSubmit: (e: FormEvent) => {
            e.preventDefault();
            void add();
          },
        },
      }}
    >
      <DialogTitle id="add-api-title">Add an API to {environment}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 0.5 }}>
          <TextField
            size="small"
            label="Name"
            error={fieldProblem('name') !== undefined}
            helperText={fieldProblem('name') ?? "Scenarios belong to it when their manifest's service is this name."}
            value={form.name}
            onChange={(e) => set({ name: e.target.value })}
          />
          <TextField
            size="small"
            label="Base URL"
            placeholder="http://geoserver.example"
            error={fieldProblem('baseUrl') !== undefined}
            helperText={fieldProblem('baseUrl')}
            value={form.baseUrl}
            onChange={(e) => set({ baseUrl: e.target.value })}
          />
          <RadioGroup aria-label="Spec" value={form.source} onChange={(e) => set({ source: e.target.value as SpecSource })}>
            <FormControlLabel value="url" control={<Radio size="small" />} label="Spec URL" />
            <FormControlLabel value="file" control={<Radio size="small" />} label="Upload a spec file" />
            <FormControlLabel value="none" control={<Radio size="small" />} label="No spec (scenarios from cURL or HAR)" />
          </RadioGroup>
          {form.source === 'url' && (
            <TextField
              size="small"
              label="Spec URL"
              error={fieldProblem('specUrl') !== undefined}
              helperText={fieldProblem('specUrl') ?? "Its host must be one of the environment's allowed hosts."}
              value={form.specUrl}
              onChange={(e) => set({ specUrl: e.target.value })}
            />
          )}
          {form.source === 'file' && (
            <Box>
              <Button component="label" role={undefined} tabIndex={-1} variant="outlined" sx={{ '&:focus-within': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }}>
                {fileName === undefined ? 'Choose a JSON or YAML file' : 'Choose another file'}
                <Box
                  component="input"
                  type="file"
                  accept=".json,.yaml,.yml,application/json,application/yaml"
                  aria-invalid={fieldProblem('specText') !== undefined}
                  sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', opacity: 0 }}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    setFileName(file.name);
                    void file.text().then((specText) => set({ specText }));
                  }}
                />
              </Button>
              {fileName !== undefined && (
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
                  {fileName}
                </Typography>
              )}
              {fieldProblem('specText') !== undefined && <FormHelperText error>{fieldProblem('specText')}</FormHelperText>}
            </Box>
          )}
          {problem && problem.field === undefined && <ErrorAlert message={problem.message} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="contained" disabled={busy}>
          Add
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function Catalog() {
  const [search, setSearch] = useSearchParams();
  const environments = useLoad(() => api.environments(), 'environments');
  const environment = search.get('env') ?? environments.data?.[0]?.name ?? '';
  const selected = search.get('api') ?? undefined;
  const [version, setVersion] = useState(0);
  const apis = useLoad(() => (environment === '' ? Promise.resolve([]) : api.listApis(environment)), environment);
  const scenarios = useLoad(() => api.scenarios(), 'scenarios');
  const repos = useLoad(() => api.repos(), 'repos');
  const [scan, setScan] = useState<{ env?: string; result?: ScanResult; error?: string; busy: boolean }>({ busy: false });
  const here: typeof scan = scan.env === environment ? scan : { busy: false };
  const [adding, setAdding] = useState(false);

  const select = (patch: { env?: string; api?: string }): void => {
    if (patch.env !== undefined) setScan({ busy: false });
    const next = { env: environment, ...(selected ? { api: selected } : {}), ...patch };
    setSearch(Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined && v !== '')) as Record<string, string>);
  };

  async function scanNow(): Promise<void> {
    setScan({ env: environment, busy: true });
    try {
      setScan({ env: environment, result: await api.scan(environment), busy: false });
      apis.reload();
      setVersion((v) => v + 1);
    } catch (err) {
      setScan({ env: environment, error: messageOf(err), busy: false });
    }
  }

  const apiNames = new Set((apis.data ?? []).map((a) => a.name));
  const others = apis.data ? (scenarios.data ?? []).filter((s) => !apiNames.has(s.service)) : [];

  return (
    <>
      <PageHead
        title="Catalog"
        sub="APIs found by scanning the environment's namespaces or added by hand, and how well their scenarios cover them."
        actions={
          <>
            <TextField select size="small" label="Environment" value={environment} onChange={(e) => select({ env: e.target.value, api: undefined })} sx={{ minWidth: 160 }}>
              {(environments.data ?? []).map((e) => (
                <MenuItem key={e.name} value={e.name}>
                  {e.name}
                </MenuItem>
              ))}
            </TextField>
            <Button variant="outlined" disabled={environment === '' || here.busy} onClick={() => void scanNow()}>
              {here.busy ? 'Scanning…' : 'Scan now'}
            </Button>
            <Button variant="contained" disabled={environment === ''} onClick={() => setAdding(true)}>
              Add API
            </Button>
          </>
        }
      />
      <ErrorAlert message={environments.error ?? apis.error ?? scenarios.error ?? here.error} />
      {here.result && (
        <Alert severity={here.result.errors.length > 0 || scanProblems(here.result).length > 0 ? 'warning' : 'info'} onClose={() => setScan({ busy: false })}>
          {scanSummary(here.result)}
          {here.result.errors.map((e) => {
            const { short, raw } = scanError(e);
            return (
              <Box key={e}>
                {short}
                {raw && (
                  <Box component="details" sx={{ fontSize: 13 }}>
                    <summary>Details</summary>
                    <Box sx={{ overflowWrap: 'anywhere' }}>{raw}</Box>
                  </Box>
                )}
              </Box>
            );
          })}
          {scanProblems(here.result).map((e) => (
            <Box key={e}>{e}</Box>
          ))}
        </Alert>
      )}
      {apis.data && <ApiTable apis={apis.data} selected={selected} onSelect={(name) => select({ api: name })} />}
      {selected && apiNames.has(selected) && (
        <ApiDetailLoader
          key={`${environment}|${selected}`}
          environment={environment}
          name={selected}
          repos={repos.data}
          version={version}
          onDeleted={() => {
            apis.reload();
            select({ api: undefined });
          }}
        />
      )}
      <OtherScenarios scenarios={others} repos={repos.data} />
      {adding && (
        <AddApiDialog
          environment={environment}
          onClose={() => setAdding(false)}
          onAdded={(name) => {
            setAdding(false);
            apis.reload();
            setVersion((v) => v + 1);
            select({ api: name });
          }}
        />
      )}
    </>
  );
}
