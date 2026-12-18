import type { BackendId } from '../backends/types';

export interface LinkContext {
  repo: string | null;
  backend: BackendId;
  commit?: string;
}

function toGithubBlob(owner: string, repo: string, rest: string, commit?: string): string {
  const trimmed = rest.replace(/^\/+/, '');
  const ref = commit || 'HEAD';
  return trimmed
    ? `https://github.com/${owner}/${repo}/blob/${ref}/${trimmed}`
    : `https://github.com/${owner}/${repo}`;
}

/**
 * Resolve a Markdown link from a wiki answer to an absolute URL.
 *
 * Each backend encodes links differently:
 * - CodeWiki: `%2Fowner%2Frepo%2Fpath%23L10` / `/owner/repo/path` → GitHub source file
 * - Zread: relative source paths (`packages/...js#L1-L2`) → GitHub source file;
 *   bare wiki slugs (`11-fiber-architecture-overview`) → zread.ai wiki page
 * - DeepWiki: codemap links to wiki pages → deepwiki.com
 */
export function resolveLink(rawHref: string, ctx?: LinkContext): string | null {
  const href = rawHref.trim();
  if (!href || href.startsWith('#')) return null;
  if (/^https?:\/\//i.test(href)) return href;
  if (/^mailto:/i.test(href)) return null;

  // CodeWiki encodes repo paths as %2Fowner%2Frepo%2F... or /owner/repo/...
  let decoded = href;
  if (href.startsWith('%2F') || href.startsWith('%2f') || href.startsWith('/')) {
    try {
      decoded = decodeURIComponent(href);
    } catch {
      decoded = href;
    }
    if (decoded.startsWith('/')) {
      const parts = decoded.slice(1).split('/');
      if (parts.length >= 3 && parts[2] !== 'blob' && parts[2] !== 'tree') {
        const [owner, repo, ...rest] = parts;
        const matchingCommit = ctx?.repo === `${owner}/${repo}` ? ctx?.commit : undefined;
        return toGithubBlob(owner, repo, rest.join('/'), matchingCommit);
      }
      return `https://github.com${decoded}`;
    }
    return null;
  }

  const repo = ctx?.repo;
  if (!repo) return null;
  const cleaned = href.replace(/^\/+/, '');
  const [owner, name] = repo.split('/');
  if (!owner || !name) return null;

  if (ctx?.backend === 'deepwiki') {
    return `https://deepwiki.com/${repo}/${cleaned}`;
  }

  if (ctx?.backend === 'zread') {
    const pathPart = cleaned.split('#')[0];
    const looksLikeSourcePath =
      pathPart.includes('/') ||
      /\.[A-Za-z0-9]+$/.test(pathPart) ||
      /^(src|lib|app|packages|docs?|tests?)\b/i.test(pathPart);
    if (looksLikeSourcePath) {
      return toGithubBlob(owner, name, cleaned, ctx?.commit);
    }
    return `https://zread.ai/${repo}/${cleaned}`;
  }

  return toGithubBlob(owner, name, cleaned, ctx?.commit);
}
