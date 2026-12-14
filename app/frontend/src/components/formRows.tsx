import { Box, TextField } from '@mui/material';
import type { ReactNode } from 'react';
import { PHONE } from '../theme';

export const rowSx = {
  display: 'grid',
  gridTemplateColumns: '150px minmax(0, 1fr)',
  alignItems: 'center',
  gap: '10px',
  py: 1,
  borderTop: 1,
  borderColor: 'divider',
  'h2 + &, h3 + &, p + &, legend + &': { borderTop: 0 },
  [PHONE]: { gridTemplateColumns: 'minmax(0, 1fr)', gap: '6px' },
};

export const labelSx = { fontSize: 13, color: 'text.secondary' };

export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <Box sx={rowSx}>
      <Box component="label" htmlFor={id} id={`${id}-label`} sx={labelSx}>
        {label}
      </Box>
      {children}
    </Box>
  );
}

export function SelectField({ id, label, value, onChange, options, placeholder, hint }: { id: string; label: string; value: string; onChange: (value: string) => void; options: string[]; placeholder?: string; hint?: ReactNode }) {
  return (
    <Field id={id} label={label}>
      <Box>
        <TextField id={id} select size="small" fullWidth value={value} onChange={(event) => onChange(event.target.value)} slotProps={{ select: { native: true } }}>
          {placeholder !== undefined && (
            <option value="" disabled>
              {placeholder}
            </option>
          )}
          {(value !== '' && !options.includes(value) ? [value, ...options] : options).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </TextField>
        {hint}
      </Box>
    </Field>
  );
}
