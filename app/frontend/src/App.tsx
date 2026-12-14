import { Box, Typography } from '@mui/material';
import type { ReactNode } from 'react';
import { NavLink, Route, Routes } from 'react-router';
import { Catalog } from './pages/Catalog';
import { History } from './pages/History';
import { NewRun } from './pages/NewRun';
import { RunPage } from './pages/RunPage';
import { PHONE, restless } from './theme';

const icon = (path: ReactNode): ReactNode => (
  <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
    {path}
  </svg>
);

const links = [
  { to: '/', label: 'Catalog', end: true, icon: icon(<path d="M3 4h12M3 9h12M3 14h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />) },
  { to: '/new', label: 'New run', end: false, icon: icon(<path d="M5 3l10 6-10 6z" fill="currentColor" />) },
  {
    to: '/history',
    label: 'History',
    end: false,
    icon: icon(
      <>
        <circle cx="9" cy="9" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
        <path d="M9 5.5V9l2.5 1.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </>
    ),
  },
];

export function App() {
  return (
    <Box sx={{ minHeight: '100vh', display: 'flex', overflowX: 'clip', [PHONE]: { flexDirection: 'column' } }}>
      <Box
        component="nav"
        aria-label="Main"
        sx={{
          flex: '0 0 76px',
          py: '18px',
          bgcolor: restless('rail'),
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '6px',
          [PHONE]: { flex: 'none', flexDirection: 'row', justifyContent: 'center', p: '6px' },
          '& a': {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: '4px',
            width: 64,
            py: '10px',
            borderRadius: '8px',
            color: restless('railText'),
            textDecoration: 'none',
            fontSize: 12,
            '&.active': { bgcolor: restless('railActive'), color: '#fff' },
            '&:focus-visible': { outline: '2px solid #8cc0ff', outlineOffset: 2 },
          },
        }}
      >
        <Box component="svg" width={26} height={26} viewBox="0 0 26 26" aria-hidden="true" sx={{ mb: '14px', flex: 'none', [PHONE]: { mb: 0, mr: 1, alignSelf: 'center' } }}>
          <rect x="3" y="14" width="4" height="9" rx="1" fill="#7fb0ea" />
          <rect x="11" y="8" width="4" height="15" rx="1" fill="#7fb0ea" />
          <rect x="19" y="3" width="4" height="20" rx="1" fill="#c8d4da" />
        </Box>
        {links.map((link) => (
          <NavLink key={link.to} to={link.to} end={link.end}>
            {link.icon}
            {link.label}
          </NavLink>
        ))}
      </Box>
      <Box
        component="main"
        sx={{
          flex: '1 1 auto',
          minWidth: 0,
          maxWidth: 1300,
          p: '26px 36px 48px',
          display: 'flex',
          flexDirection: 'column',
          gap: '20px',
          [PHONE]: { p: '18px 16px 40px' },
        }}
      >
        <Routes>
          <Route path="/" element={<Catalog />} />
          <Route path="/new" element={<NewRun />} />
          <Route path="/history" element={<History />} />
          <Route path="/run/:id" element={<RunPage />} />
          <Route path="*" element={<Typography>Page not found.</Typography>} />
        </Routes>
      </Box>
    </Box>
  );
}
