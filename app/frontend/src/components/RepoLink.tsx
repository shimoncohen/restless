import { Link as MuiLink, Typography } from '@mui/material';
import type { ScenarioRepo } from '../api';
import { repoLinkTarget } from '../catalogView';

export function RepoLink({ repo, repos }: { repo: string | null; repos: ScenarioRepo[] | undefined }) {
  const target = repoLinkTarget(repo, repos);
  if (target === null) return null;
  return (
    <Typography variant="body2" color="text.secondary" component="span">
      repo{' '}
      {target.href === undefined ? (
        target.name
      ) : (
        <MuiLink href={target.href} target="_blank" rel="noreferrer">
          {target.name}
        </MuiLink>
      )}
    </Typography>
  );
}
