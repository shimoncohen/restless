import { Alert, Box, Paper, Typography, type SxProps, type Theme } from '@mui/material';
import type { ReactNode } from 'react';
import type { GoalName, Run, RunState } from '../api';
import { GOAL_SIGN } from '../format';
import { stateTone, type Tone } from '../runState';
import { sentence, type Phase } from '../runView';
import { PHONE, restless } from '../theme';

const TONE_COLOR: Record<Tone, string> = {
  success: 'success.main',
  error: 'error.main',
  warning: 'warning.main',
  info: 'primary.main',
  default: 'text.secondary',
};

// Muted primary so a finished phase differs from one still to come (the track colour).
const DONE_FILL = 'color-mix(in srgb, var(--mui-palette-primary-main) 45%, transparent)';

/** Always next to a word: colour is never the only signal. */
export function StatusIcon({ tone, size = 14 }: { tone: Tone; size?: number }) {
  const mark =
    tone === 'success' ? (
      <path d="M4.6 8.2 7 10.5l4.4-4.7" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    ) : tone === 'error' ? (
      <path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    ) : tone === 'warning' ? (
      <path d="M8 4.5v4.2M8 11.2v.3" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
    ) : null;
  return (
    <Box component="svg" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" sx={{ color: TONE_COLOR[tone], flex: 'none' }}>
      <circle cx="8" cy="8" r={mark ? 7 : 4} fill="currentColor" />
      {mark}
    </Box>
  );
}

export function StateChip({ state }: { state: RunState }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap' }}>
      <StatusIcon tone={stateTone(state)} />
      {sentence(state)}
    </Box>
  );
}

export function ErrorAlert({ message }: { message: string | undefined }) {
  return message ? (
    <Alert severity="error" role="alert">
      {message}
    </Alert>
  ) : null;
}

export function Panel({ title, children, sx, ...rest }: { title?: ReactNode; children: ReactNode; sx?: SxProps<Theme>; 'aria-label'?: string; 'aria-labelledby'?: string }) {
  return (
    <Paper component="section" sx={[{ p: '16px 18px', minWidth: 0 }, ...(Array.isArray(sx) ? sx : [sx])]} {...rest}>
      {title && (
        <Typography variant="h2" sx={{ mb: 1.5 }}>
          {title}
        </Typography>
      )}
      {children}
    </Paper>
  );
}

export function PageHead({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px 20px' }}>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="h1" sx={{ overflowWrap: 'anywhere' }}>
          {title}
        </Typography>
        {sub && (
          <Typography variant="body2" color="text.secondary" sx={{ mt: '6px', overflowWrap: 'anywhere' }}>
            {sub}
          </Typography>
        )}
      </Box>
      {actions && <Box sx={{ ml: 'auto', display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'flex-start', [PHONE]: { ml: 0 } }}>{actions}</Box>}
    </Box>
  );
}

export function Facts({ items, label = 'Key numbers' }: { items: [string, ReactNode, ReactNode?][]; label?: string }) {
  return (
    <Box
      component="dl"
      aria-label={label}
      sx={{
        m: 0,
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
        bgcolor: 'background.paper',
        border: 1,
        borderColor: 'divider',
        borderRadius: '12px',
        overflow: 'hidden',
      }}
    >
      {items.map(([label, value, note]) => (
        <Box key={label} sx={{ boxShadow: '1px 0 0 var(--mui-palette-divider), 0 1px 0 var(--mui-palette-divider)', p: '14px 16px', display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
          <Typography component="dt" sx={{ fontSize: 13 }} color="text.secondary">
            {label}
          </Typography>
          <Typography component="dd" sx={{ m: 0, fontSize: 22, fontWeight: 700, overflowWrap: 'break-word', [PHONE]: { fontSize: 18 } }}>
            {value}
          </Typography>
          {note && (
            <Typography component="dd" sx={{ m: 0, fontSize: 12, color: restless('muted'), display: 'flex', alignItems: 'center', gap: '6px' }}>
              {note}
            </Typography>
          )}
        </Box>
      ))}
    </Box>
  );
}

export function Timeline({ phases }: { phases: Phase[] }) {
  const bar = (p: Phase): string =>
    p.kind === 'result' ? TONE_COLOR[p.tone ?? 'default'] : p.kind === 'running' || p.kind === 'current' ? 'primary.main' : p.kind === 'done' ? DONE_FILL : restless('track');
  return (
    <Paper
      component="ol"
      aria-label="Run timeline"
      sx={{
        m: 0,
        p: '14px',
        listStyle: 'none',
        display: 'grid',
        gridTemplateColumns: phases.map((p) => `minmax(${p.kind === 'result' ? 'max-content' : '88px'}, ${Math.max(p.weight, 0.01)}fr)`).join(' '),
        gap: '3px',
        [PHONE]: { gridTemplateColumns: 'minmax(0, 1fr)', gap: '10px' },
      }}
    >
      {phases.map((p) => (
        <Box component="li" key={p.label} aria-current={p.kind === 'current' ? 'step' : undefined} sx={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
          <Box sx={{ height: 10, borderRadius: '3px', bgcolor: bar(p) }} />
          <Typography
            component="span"
            title={p.detail ? `${p.label} ${p.detail}` : p.label}
            sx={{ fontSize: 13, color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'flex', alignItems: 'center', gap: '6px', [PHONE]: { whiteSpace: 'normal' } }}
          >
            {p.kind === 'result' && <StatusIcon tone={p.tone ?? 'default'} size={12} />}
            <Box component="b" sx={{ fontWeight: 600, color: 'text.primary' }}>
              {p.label}
            </Box>
            {p.detail && <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.detail}</Box>}
          </Typography>
        </Box>
      ))}
    </Paper>
  );
}

export const goalWord = (goal: GoalName): string => (GOAL_SIGN[goal] === '≤' ? 'at most' : 'at least');

export const itemLabel = (run: Run, item: number | null): string => {
  if (item === null) return 'Overall';
  const it = run.items[item];
  return it ? `Item ${item + 1}: ${it.scenario}` : `Item ${item + 1}`;
};

export const runHref = (id: string): string => `/run/${id}`;
