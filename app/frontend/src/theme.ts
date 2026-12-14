import { createTheme, useMediaQuery, type Shadows } from '@mui/material';

interface Tokens {
  background: string;
  paper: string;
  inset: string;
  text: string;
  secondary: string;
  muted: string;
  border: string;
  inputBorder: string;
  track: string;
  series: string;
  link: string;
  rail: string;
  railActive: string;
  railText: string;
}

const TOKENS: Record<'light' | 'dark', Tokens> = {
  light: {
    background: '#eef2f0',
    paper: '#ffffff',
    inset: '#f5f8f7',
    text: '#1b2b3a',
    secondary: '#46586a',
    muted: '#5b6c7b',
    border: '#c5d1cc',
    inputBorder: '#9fb1ba',
    track: '#e4eae7',
    series: '#2a78d6',
    link: '#1f5fae',
    rail: '#1b2b3a',
    railActive: '#2f4559',
    railText: '#c8d4da',
  },
  dark: {
    background: '#13202b',
    paper: '#1b2a37',
    inset: '#172531',
    text: '#e4ecf1',
    secondary: '#9fb2c1',
    muted: '#7f95a6',
    border: '#233545',
    inputBorder: '#33495b',
    track: '#2b4152',
    series: '#3987e5',
    link: '#8cc0ff',
    rail: '#0f1a23',
    railActive: '#1f3242',
    railText: '#9fb2c1',
  },
};

// Green fails as text on the paper: use it only for icons and fills.
const GOOD = '#0ca30c';

// Button fills must reach 4.5:1 with their text, so they differ from the chart series colour.
export const PRIMARY = {
  light: { main: '#2369c4', contrastText: '#ffffff' },
  dark: { main: '#3987e5', contrastText: '#0f1a23' },
};

export const WARNING = { main: '#ed6c02', contrastText: '#0f1a23' };

export const ERROR = {
  light: { main: '#d32f2f', contrastText: '#ffffff' },
  dark: { main: '#f44336', contrastText: '#0f1a23' },
};

type Restless = Pick<Tokens, 'inset' | 'muted' | 'inputBorder' | 'track' | 'link' | 'rail' | 'railActive' | 'railText'>;

declare module '@mui/material/styles' {
  interface Palette {
    restless: Restless;
  }
  interface PaletteOptions {
    restless?: Restless;
  }
}

/** A custom token as a CSS variable, so it follows the OS colour scheme without JavaScript. */
export const restless = (name: keyof Restless): string => `var(--mui-palette-restless-${name})`;

export const PHONE = '@media (max-width: 759.95px)';

/** SVG attributes cannot read CSS variables, so charts take the colours of the current scheme as values. */
export function useTokens(): Tokens & { mode: 'light' | 'dark' } {
  const mode = useMediaQuery('(prefers-color-scheme: dark)', { noSsr: true }) ? 'dark' : 'light';
  return { ...TOKENS[mode], mode };
}

const scheme = (t: Tokens, mode: 'light' | 'dark') => ({
  palette: {
    primary: PRIMARY[mode],
    success: { main: GOOD },
    warning: WARNING,
    error: ERROR[mode],
    background: { default: t.background, paper: t.paper },
    text: { primary: t.text, secondary: t.secondary },
    divider: t.border,
    restless: { inset: t.inset, muted: t.muted, inputBorder: t.inputBorder, track: t.track, link: t.link, rail: t.rail, railActive: t.railActive, railText: t.railText },
  },
});

const focusRing = { outline: `2px solid ${restless('link')}`, outlineOffset: 2 };

export const theme = createTheme({
  cssVariables: { colorSchemeSelector: 'media' },
  colorSchemes: { light: scheme(TOKENS.light, 'light'), dark: scheme(TOKENS.dark, 'dark') },
  shape: { borderRadius: 8 },
  shadows: Array<string>(25).fill('none') as Shadows,
  typography: {
    fontFamily: 'Overpass, system-ui, sans-serif',
    h1: { fontSize: 30, fontWeight: 700, lineHeight: 1.2 },
    h2: { fontSize: 15, fontWeight: 700, lineHeight: 1.4 },
    h3: { fontSize: 14, fontWeight: 700, lineHeight: 1.4 },
    button: { textTransform: 'none', fontWeight: 600 },
  },
  components: {
    MuiCssBaseline: { styleOverrides: { body: { fontVariantNumeric: 'tabular-nums' } } },
    MuiPaper: {
      defaultProps: { variant: 'outlined' },
      styleOverrides: { rounded: { borderRadius: 12 } },
    },
    MuiButtonBase: { styleOverrides: { root: { '&.Mui-focusVisible': focusRing } } },
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: { root: { minHeight: 40, borderRadius: 8, paddingInline: 16, fontSize: 14 } },
    },
    MuiLink: { styleOverrides: { root: { color: restless('link'), '&:focus-visible': focusRing } } },
    MuiOutlinedInput: {
      styleOverrides: {
        root: { borderRadius: 8, minHeight: 40, '& .MuiOutlinedInput-notchedOutline': { borderColor: restless('inputBorder') } },
      },
    },
    MuiAlert: { styleOverrides: { root: { borderRadius: 12 } } },
    MuiTableCell: {
      styleOverrides: {
        root: ({ theme: t }) => ({ borderBottom: `1px solid ${t.vars?.palette.divider ?? t.palette.divider}`, fontSize: 14, padding: '9px 8px' }),
        head: ({ theme: t }) => ({ color: t.vars?.palette.text.secondary ?? t.palette.text.secondary, fontWeight: 500, fontSize: 12 }),
      },
    },
  },
});
