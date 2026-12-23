import { Accordion, AccordionDetails, AccordionSummary, Alert, Autocomplete, Box, Button, Divider, TextField, ToggleButton, ToggleButtonGroup, Typography, useMediaQuery } from '@mui/material';
import { LineChart, lineClasses } from '@mui/x-charts/LineChart';
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { api, type Scenario, type SourceItem } from '../api';
import { ErrorAlert, Panel, StatusIcon } from '../components/common';
import { Field, SelectField, labelSx, rowSx } from '../components/formRows';
import { RepoLink } from '../components/RepoLink';
import { NONE, formatDuration } from '../format';
import { useLoad } from '../hooks';
import { sourceItemsCache } from '../sourceCache';
import { previewLoad, type Preview } from '../profilePreview';
import {
  DURATION_UNITS,
  buildRunRequest,
  durationSecOf,
  emptyGoals,
  emptyItem,
  loadStartedBy,
  loadTargets,
  saveStartedBy,
  saveTargets,
  targetsForEnvironment,
  sourceApisOf,
  targetOptionsOf,
  validateRunForm,
  withSingleTargets,
  withScenario,
  type DurationUnit,
  type GoalsForm,
  type ItemForm,
  type MixForm,
  type RunForm,
} from '../runForm';
import { preStartChecks, sentence } from '../runView';
import { PHONE, restless, useTokens } from '../theme';

const GOAL_FIELDS: [keyof GoalsForm, string, 'at most' | 'at least', string][] = [
  ['p95Ms', 'p95 latency', 'at most', 'ms'],
  ['p99Ms', 'p99 latency', 'at most', 'ms'],
  ['errorRatePct', 'Error rate', 'at most', '%'],
  ['minRate', 'Minimum rate', 'at least', 'req/s'],
  ['checkRatePct', 'Checks passed', 'at least', '%'],
];

const unitSx = { fontSize: 13, color: restless('muted'), whiteSpace: 'nowrap' };

function NumberField({
  id,
  label,
  before,
  unit,
  value,
  onChange,
  step = 1,
  hint,
  placeholder,
  min,
  max,
}: {
  id: string;
  label: string;
  before?: string;
  unit: string;
  value: string;
  onChange: (value: string) => void;
  step?: number | 'any';
  hint?: string;
  placeholder?: string;
  min?: number;
  max?: number;
}) {
  return (
    <Field id={id} label={label}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        {before && (
          <Box component="span" id={`${id}-before`} sx={unitSx}>
            {before}
          </Box>
        )}
        <TextField
          id={id}
          size="small"
          type="number"
          fullWidth
          value={value}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          sx={{ flex: '1 1 0' }}
          slotProps={{ htmlInput: { min: min ?? (step === 1 ? 1 : 0), ...(max === undefined ? {} : { max }), step, 'aria-describedby': [before && `${id}-before`, `${id}-unit`, hint && `${id}-hint`].filter(Boolean).join(' ') } }}
        />
        <Box component="span" id={`${id}-unit`} sx={unitSx}>
          {unit}
        </Box>
        {hint && (
          <Box id={`${id}-hint`} sx={{ flexBasis: '100%', fontSize: 12, color: 'text.secondary' }}>
            {hint}
          </Box>
        )}
      </Box>
    </Field>
  );
}

const UNIT_NAMES: Record<DurationUnit, string> = { s: 'seconds', m: 'minutes', h: 'hours' };

function DurationField({ id, item, onChange }: { id: string; item: ItemForm; onChange: (patch: Partial<ItemForm>) => void }) {
  return (
    <Field id={id} label="Duration">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <TextField id={id} size="small" type="number" fullWidth value={item.duration} onChange={(event) => onChange({ duration: event.target.value })} slotProps={{ htmlInput: { min: 1, step: 1 } }} />
        <TextField
          size="small"
          select
          value={item.durationUnit}
          onChange={(event) => onChange({ durationUnit: event.target.value as DurationUnit })}
          slotProps={{ select: { native: true }, htmlInput: { 'aria-label': 'Duration unit' } }}
          sx={{ flex: '0 0 auto', minWidth: 112 }}
        >
          {(Object.keys(DURATION_UNITS) as DurationUnit[]).map((unit) => (
            <option key={unit} value={unit}>
              {UNIT_NAMES[unit]}
            </option>
          ))}
        </TextField>
      </Box>
    </Field>
  );
}

function GoalRows({ prefix, goals, onChange }: { prefix: string; goals: GoalsForm; onChange: (goals: GoalsForm) => void }) {
  return (
    <>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
        Leave a field empty to keep the scenario&apos;s default.
      </Typography>
      {GOAL_FIELDS.map(([key, label, before, unit]) => (
        <NumberField key={key} id={`${prefix}-${key}`} label={label} before={before} unit={unit} step="any" value={goals[key]} onChange={(value) => onChange({ ...goals, [key]: value })} />
      ))}
    </>
  );
}

const MIX_FIELDS: [keyof MixForm, string, string][] = [
  ['valid', 'Valid', '70'],
  ['explore', 'Explore', '20'],
  ['miss', 'Miss', '10'],
];

function MixRows({ prefix, mix, onChange }: { prefix: string; mix: MixForm; onChange: (mix: MixForm) => void }) {
  return (
    <>
      <Typography variant="h3" sx={{ mt: 2 }}>
        Request mix
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
        Share of requests built on valid values found before the load, on fresh random values, and on values expected to find nothing. Empty fields share what is left in the ratio 70:20:10.
      </Typography>
      {MIX_FIELDS.map(([key, label, placeholder]) => (
        <NumberField key={key} id={`${prefix}-mix-${key}`} label={label} unit="%" step={1} min={0} max={100} placeholder={placeholder} value={mix[key]} onChange={(value) => onChange({ ...mix, [key]: value })} />
      ))}
    </>
  );
}

const SOURCE_DEBOUNCE_MS = 500;
const SOURCE_LIMIT = 1000;
const HTTP_URL = /^https?:\/\/\S+$/;

function SourceRows({
  id,
  environment,
  scenario,
  target,
  values,
  load,
  onChange,
}: {
  id: string;
  environment: string;
  scenario: Scenario;
  load: typeof api.sourceItems;
  target: (api: string) => string;
  values: Record<string, string[]>;
  onChange: (values: Record<string, string[]>) => void;
}) {
  return (
    <>
      <Typography variant="h3" sx={{ mt: 2 }}>
        Values from other services
      </Typography>
      {scenario.sources.flatMap((source) =>
        source.params.map((param) => (
          <SourceField
            key={`${source.name}:${param}`}
            id={`${id}-values-${param}`}
            environment={environment}
            scenario={scenario.name}
            source={source.name}
            param={param}
            target={target(source.api)}
            api={source.api}
            picked={values[param] ?? []}
            load={load}
            onChange={(ids) => onChange({ ...values, [param]: ids })}
          />
        ))
      )}
    </>
  );
}

function SourceField({
  id,
  environment,
  scenario,
  source,
  param,
  api: apiName,
  target,
  picked,
  load,
  onChange,
}: {
  id: string;
  environment: string;
  scenario: string;
  load: typeof api.sourceItems;
  source: string;
  param: string;
  api: string;
  target: string;
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  const trimmed = target.trim();
  const [settled, setSettled] = useState(trimmed);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(trimmed), SOURCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed]);
  const ready = environment !== '' && HTTP_URL.test(settled);
  const items = useLoad(() => (ready ? load(environment, scenario, source, settled) : Promise.resolve<SourceItem[]>([])), `source:${ready ? `${environment}|${scenario}|${source}|${settled}` : ''}`);
  const listed = items.data ?? [];
  const selected = picked.map((pick) => listed.find((item) => String(item.id) === pick) ?? { id: pick, label: pick });
  return (
    <Field id={id} label={sentence(param)}>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
        <Autocomplete
          multiple
          fullWidth
          size="small"
          id={id}
          disableCloseOnSelect
          filterSelectedOptions
          options={listed}
          value={selected}
          loading={ready && items.data === undefined && items.error === undefined}
          getOptionLabel={(item) => item.label}
          getOptionKey={(item) => String(item.id)}
          isOptionEqualToValue={(a, b) => String(a.id) === String(b.id)}
          onChange={(_, value) => onChange(value.map((item) => String(item.id)))}
          renderInput={(params) => <TextField {...params} placeholder={selected.length === 0 ? 'Random (any item)' : ''} />}
        />
        <Box sx={{ fontSize: 12, color: 'text.secondary' }}>
          {ready ? `Lists the first ${SOURCE_LIMIT} items of ${apiName}. Leave it empty to draw from any item.` : `Enter the target URL of ${apiName} below to list its items. Until then, any item is drawn.`}
        </Box>
        <ErrorAlert message={items.error} />
      </Box>
    </Field>
  );
}

const pillsSx = {
  flexWrap: 'wrap',
  gap: '6px',
  '& .MuiToggleButtonGroup-grouped': {
    m: 0,
    minHeight: 36,
    px: '12px',
    py: 0,
    border: '1px solid',
    borderColor: restless('inputBorder'),
    borderRadius: '18px',
    textTransform: 'none',
    fontSize: 13,
    color: 'text.primary',
    '&.Mui-selected, &.Mui-selected:hover': { bgcolor: 'primary.main', borderColor: 'primary.main', color: 'primary.contrastText', fontWeight: 600 },
  },
};

function LoadChart({ preview }: { preview: Preview }) {
  const tokens = useTokens();
  return (
    <Box role="img" aria-label={`Rate over time: up to ${preview.peak} req/s over ${formatDuration(preview.durationSec)}`}>
      <LineChart
        height={170}
        margin={{ left: 4, right: 20, top: 12, bottom: 4 }}
        grid={{ horizontal: true }}
        hideLegend
        colors={[tokens.series]}
        xAxis={[{ data: preview.points.map((p) => p.t), scaleType: 'linear', min: 0, max: preview.durationSec, valueFormatter: (t: number) => `${Number(t.toFixed(1))} s` }]}
        yAxis={[{ min: 0, width: 40 }]}
        series={[{ data: preview.points.map((p) => p.rate), label: 'Rate', curve: 'linear', showMark: false, area: true, valueFormatter: (v: number | null) => (v == null ? NONE : `${Number(v.toFixed(1))} req/s`) }]}
        sx={{
          [`& .${lineClasses.area}`]: { fillOpacity: 0.18, filter: 'none' },
          '& .MuiChartsGrid-line': { stroke: tokens.track },
          '& .MuiChartsAxis-line, & .MuiChartsAxis-tick': { stroke: tokens.inputBorder },
          '& .MuiChartsAxis-tickLabel': { fill: tokens.secondary },
        }}
      />
    </Box>
  );
}

function Summary({ items }: { items: [string, string][] }) {
  return (
    <Box component="dl" sx={{ m: 0, mt: '14px', display: 'grid', gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))`, gap: '1px', bgcolor: 'divider', borderRadius: '10px', overflow: 'hidden', [PHONE]: { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } }}>
      {items.map(([label, value]) => (
        <Box key={label} sx={{ bgcolor: restless('inset'), p: '10px 12px', display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
          <Typography component="dt" sx={{ fontSize: 12 }} color="text.secondary">
            {label}
          </Typography>
          <Typography component="dd" sx={{ m: 0, fontSize: 17, fontWeight: 600, overflowWrap: 'anywhere' }}>
            {value}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

function initialForm(search: URLSearchParams, state: unknown): RunForm {
  const from = (state as { form?: RunForm } | null)?.form;
  if (from) return { ...from, targets: { ...loadTargets(from.environment), ...from.targets } };
  const scenario = search.get('scenario') ?? '';
  return {
    environment: '',
    items: [emptyItem(scenario)],
    overall: emptyGoals(),
    targets: {},
    startedBy: loadStartedBy(),
    confirmEnvironment: '',
  };
}

export function NewRun() {
  const navigate = useNavigate();
  const location = useLocation();
  const [search] = useSearchParams();
  const [form, setForm] = useState(() => initialForm(search, location.state));
  const [targetsEnvironment, setTargetsEnvironment] = useState(form.environment);
  const typedTargets = useRef<Record<string, Record<string, string>>>({});
  const [problem, setProblem] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const environments = useLoad(() => api.environments(), 'environments');
  const loadSourceItems = useMemo(() => sourceItemsCache(api.sourceItems), []);
  const scenarios = useLoad(() => api.scenarios(), 'scenarios');
  const repos = useLoad(() => api.repos(), 'repos');
  const profiles = useLoad(() => api.profiles(), 'profiles');
  const phone = useMediaQuery(PHONE);

  const environment = environments.data?.find((e) => e.name === form.environment) ?? (form.environment === '' ? environments.data?.[0] : undefined);
  const effective: RunForm = { ...form, environment: environment?.name ?? form.environment };
  const usedScenarios = [...new Set(form.items.map((i) => i.scenario).filter((s) => s !== ''))];
  const sourceApis = sourceApisOf(form, scenarios.data ?? []);
  const found = useLoad(
    async () =>
      Object.fromEntries(environment ? await Promise.all(usedScenarios.map(async (name) => [name, await api.scenarioTargets(environment.name, name)] as const)) : []),
    `targets:${environment?.name ?? ''}|${usedScenarios.join(',')}`
  );
  const targetOptions = targetOptionsOf(scenarios.data ?? [], found.data ?? {});
  const preview = previewLoad(form.items.map((i) => ({ profile: i.profile, rate: Number(i.rate), durationSec: durationSecOf(i) })));
  const checks = preStartChecks(environment, usedScenarios, form.targets, preview?.peak);

  useEffect(() => {
    if (!environment) return;
    if (targetsEnvironment !== environment.name) {
      if (targetsEnvironment !== '') typedTargets.current[targetsEnvironment] = form.targets;
      setTargetsEnvironment(environment.name);
      setForm({ ...form, targets: targetsForEnvironment(environment.name, typedTargets.current) });
      return;
    }
    if (found.data === undefined) return;
    const targets = withSingleTargets(form.targets, targetOptions);
    if (targets !== form.targets) setForm({ ...form, targets });
  });

  const setItem = (index: number, patch: Partial<ItemForm>): void =>
    setForm({ ...form, items: form.items.map((item, i) => (i === index ? { ...item, ...patch } : item)) });

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const invalid = validateRunForm(effective, scenarios.data ?? []);
    setProblem(invalid);
    if (invalid) return;
    setSubmitting(true);
    try {
      const run = await api.createRun(buildRunRequest(effective, environment?.isProd ?? false, scenarios.data ?? []));
      saveTargets(effective.environment, effective.targets);
      saveStartedBy(effective.startedBy.trim());
      void navigate(`/run/${run.id}`);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Box component="form" onSubmit={(event) => void submit(event)} noValidate aria-label="New run" sx={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      <Typography variant="h1">New run</Typography>
      <ErrorAlert message={environments.error ?? scenarios.error ?? profiles.error} />
      <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 340px', gap: '18px', alignItems: 'start', [PHONE]: { gridTemplateColumns: 'minmax(0, 1fr)' } }}>
        <Panel title="Settings" aria-label="Run settings">
          <SelectField
            id="environment"
            label="Environment"
            value={effective.environment}
            onChange={(value) => setForm({ ...form, environment: value, confirmEnvironment: '' })}
            options={(environments.data ?? []).map((e) => e.name)}
          />
          <Field id="started-by" label="Started by">
            <TextField id="started-by" size="small" fullWidth value={form.startedBy} onChange={(event) => setForm({ ...form, startedBy: event.target.value })} />
          </Field>

          {form.items.map((item, index) => {
            const id = `item-${index}`;
            return (
              <Fragment key={index}>
                {index > 0 && <Divider sx={{ mt: 3, borderColor: restless('inputBorder') }} />}
                <Box component="fieldset" sx={{ border: 0, m: 0, p: 0, mt: 2, minWidth: 0 }}>
                  <Box component="legend" sx={{ p: 0, width: '100%', display: 'flex', alignItems: 'center', gap: 1.5 }}>
                    <Typography variant="h3" component="span">
                      {form.items.length > 1 ? `Item ${index + 1}` : 'Load'}
                    </Typography>
                    {form.items.length > 1 && (
                      <Button
                        variant="outlined"
                        color="inherit"
                        size="small"
                        aria-label={`Remove item ${index + 1}`}
                        sx={{ borderColor: restless('inputBorder') }}
                        onClick={() => setForm({ ...form, items: form.items.filter((_, i) => i !== index) })}
                      >
                        Remove
                      </Button>
                    )}
                  </Box>
                  <SelectField
                    id={`${id}-scenario`}
                    label="Scenario"
                    value={item.scenario}
                    placeholder="Choose a scenario"
                    onChange={(value) => setItem(index, withScenario(item, value))}
                    options={(scenarios.data ?? []).map((s) => s.name)}
                    hint={<RepoLink repo={scenarios.data?.find((s) => s.name === item.scenario)?.repo ?? null} repos={repos.data} />}
                  />
                  <Box sx={rowSx}>
                    <Box component="span" id={`${id}-profile-label`} sx={labelSx}>
                      Load profile
                    </Box>
                    <ToggleButtonGroup
                      exclusive
                      size="small"
                      value={item.profile}
                      onChange={(_, value: string | null) => value && setItem(index, { profile: value })}
                      aria-labelledby={`${id}-profile-label`}
                      sx={pillsSx}
                    >
                      {(profiles.data ?? []).map((p) => (
                        <ToggleButton key={p.name} value={p.name}>
                          {sentence(p.name)}
                        </ToggleButton>
                      ))}
                    </ToggleButtonGroup>
                  </Box>
                  <NumberField
                    id={`${id}-rate`}
                    label="Peak rate"
                    unit="req/s"
                    value={item.rate}
                    onChange={(rate) => setItem(index, { rate })}
                    hint={environment && (environment.maxRate === undefined ? `No rate limit in ${environment.name}` : `At most ${environment.maxRate} req/s in ${environment.name}`)}
                  />
                  <DurationField id={`${id}-duration`} item={item} onChange={(patch) => setItem(index, patch)} />
                  {(scenarios.data?.find((s) => s.name === item.scenario)?.sources.length ?? 0) > 0 && (
                    <SourceRows
                      id={id}
                      environment={environment?.name ?? ''}
                      scenario={scenarios.data?.find((s) => s.name === item.scenario) as Scenario}
                      target={(apiName) => form.targets[apiName] ?? ''}
                      values={item.values}
                      load={loadSourceItems}
                      onChange={(values) => setItem(index, { values })}
                    />
                  )}
                  {scenarios.data?.find((s) => s.name === item.scenario)?.sampler && <MixRows prefix={id} mix={item.mix} onChange={(mix) => setItem(index, { mix })} />}
                  <Typography variant="h3" sx={{ mt: 2 }}>
                    {form.items.length > 1 ? `Goals for item ${index + 1}` : 'Goals'}
                  </Typography>
                  <GoalRows prefix={id} goals={item.goals} onChange={(goals) => setItem(index, { goals })} />
                </Box>
              </Fragment>
            );
          })}
          <Button variant="outlined" color="inherit" sx={{ mt: 1.5, borderColor: restless('inputBorder') }} onClick={() => setForm({ ...form, items: [...form.items, emptyItem()] })}>
            Add item
          </Button>

          {usedScenarios.length > 0 && (
            <Box sx={{ mt: 2 }}>
              <Typography variant="h3">Targets</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
                The base URL each scenario sends its requests to, and the API it reads its values from, if any. Pick one the catalog or the scenario&apos;s target selectors found, or type one on the environment&apos;s allowed hosts. The last value you used in each environment is remembered in this browser.
              </Typography>
              {usedScenarios.map((name, index) => (
                <Field key={name} id={`target-${index}`} label={`Target URL for ${name}`}>
                  <Autocomplete
                    freeSolo
                    fullWidth
                    size="small"
                    id={`target-${index}`}
                    options={targetOptions[name] ?? []}
                    inputValue={form.targets[name] ?? ''}
                    onInputChange={(_, value) => setForm({ ...form, targets: { ...form.targets, [name]: value } })}
                    renderInput={(params) => <TextField {...params} placeholder="https://service.example.com" />}
                  />
                </Field>
              ))}
              {sourceApis.map((name, index) => (
                <Field key={name} id={`source-target-${index}`} label={`Target URL for ${name}`}>
                  <Autocomplete
                    freeSolo
                    fullWidth
                    size="small"
                    id={`source-target-${index}`}
                    options={targetOptions[name] ?? []}
                    inputValue={form.targets[name] ?? ''}
                    onInputChange={(_, value) => setForm({ ...form, targets: { ...form.targets, [name]: value } })}
                    renderInput={(params) => <TextField {...params} placeholder="https://service.example.com" />}
                  />
                </Field>
              ))}
            </Box>
          )}

          <Accordion disableGutters sx={{ mt: 2, border: 0, bgcolor: 'transparent', '&::before': { display: 'none' } }}>
            <AccordionSummary sx={{ px: 0, fontWeight: 700, fontSize: 14 }} expandIcon={<span aria-hidden="true">▾</span>}>
              Goals for the whole run
            </AccordionSummary>
            <AccordionDetails sx={{ px: 0 }}>
              <GoalRows prefix="overall" goals={form.overall} onChange={(overall) => setForm({ ...form, overall })} />
            </AccordionDetails>
          </Accordion>
        </Panel>

        <Panel title={<span id="load-preview">Load this run will send</span>} aria-labelledby="load-preview" sx={{ position: 'sticky', top: 16, [PHONE]: { position: 'static' } }}>
          <Accordion key={String(phone)} defaultExpanded={!phone} disableGutters sx={{ border: 0, bgcolor: 'transparent', '&::before': { display: 'none' } }}>
            <AccordionSummary sx={{ px: 0, minHeight: 0, fontSize: 13, color: 'text.secondary' }} expandIcon={<span aria-hidden="true">▾</span>}>
              Rate over time
            </AccordionSummary>
            <AccordionDetails sx={{ px: 0, pt: 0 }}>
              {preview && preview.unknownProfiles.length === 0 ? (
                <LoadChart preview={preview} />
              ) : (
                <Typography variant="body2" color="text.secondary">
                  {preview
                    ? `No preview for the ${preview.unknownProfiles.join(', ')} profile${preview.unknownProfiles.length === 1 ? '' : 's'}.`
                    : 'Enter a peak rate and a duration to see the load over time.'}
                </Typography>
              )}
            </AccordionDetails>
          </Accordion>
          <Summary
            items={[
              ['Peak rate', preview ? `${preview.peak}/s` : NONE],
              ['Duration', preview ? formatDuration(preview.durationSec) : NONE],
              ['Limit here', environment ? (environment.maxRate === undefined ? 'None' : `${new Intl.NumberFormat('en', { notation: 'compact' }).format(environment.maxRate)}/s`) : NONE],
            ]}
          />
          {checks.length > 0 && (
            <Box component="ul" aria-label="Checks before the start" sx={{ listStyle: 'none', m: 0, mt: 2, p: 0, display: 'flex', flexWrap: 'wrap', gap: '8px 18px', fontSize: 13 }}>
              {checks.map((c) => (
                <Box component="li" key={c.text} sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <StatusIcon tone={c.tone} />
                  {c.text}
                </Box>
              ))}
            </Box>
          )}
          {environment?.isProd && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              <Typography sx={{ mb: 1 }}>
                <strong>{environment.name}</strong> is a production environment. Type its name to confirm.
              </Typography>
              <TextField
                size="small"
                label="Type the environment name"
                value={form.confirmEnvironment}
                onChange={(event) => setForm({ ...form, confirmEnvironment: event.target.value })}
              />
            </Alert>
          )}
          <Box sx={{ mt: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <ErrorAlert message={problem} />
            <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Button type="submit" variant="contained" disabled={submitting} sx={{ minHeight: 44, px: '22px', fontSize: 15, fontWeight: 700 }}>
                {submitting ? 'Starting…' : 'Start run'}
              </Button>
            </Box>
          </Box>
        </Panel>
      </Box>
    </Box>
  );
}
