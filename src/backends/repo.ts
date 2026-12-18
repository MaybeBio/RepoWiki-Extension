import { InvalidRepoError } from './errors';

export function normalizeRepo(raw: string): string {
  let value = raw.trim();
  value = value.replace(/^https?:\/\//i, '');
  value = value.replace(/^(?:www\.)?github\.com\//i, '');

  const segments = value.split('/');
  const nonEmpty = segments.filter((segment) => segment.length > 0);
  if (nonEmpty.length < 2) {
    throw new InvalidRepoError(`Invalid repository: ${raw}`);
  }

  const owner = nonEmpty[0];
  const repo = nonEmpty[1].replace(/\.git$/i, '');
  if (repo.length === 0 || /\s/.test(owner) || /\s/.test(repo)) {
    throw new InvalidRepoError(`Invalid repository: ${raw}`);
  }

  return `${owner}/${repo}`;
}
