import type { PendingAttachment } from './types';

export const MAX_ATTACHMENT_CHARS = 30000;
export const MAX_TOTAL_CHARS = 100000;
export const EXCLUDED_GLOBS = '**/{node_modules,.git,dist,build,out}/**';

const TRUNCATION_MARKER = '\n…[truncated]';

export function truncateContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) {
    return content;
  }
  const keep = Math.max(0, maxChars - TRUNCATION_MARKER.length);
  return content.slice(0, keep) + TRUNCATION_MARKER;
}

export function applyLimits(
  items: PendingAttachment[],
  limits?: { maxChars?: number; totalChars?: number },
): PendingAttachment[] {
  const maxChars = limits?.maxChars ?? MAX_ATTACHMENT_CHARS;
  const totalChars = limits?.totalChars ?? MAX_TOTAL_CHARS;
  const result: PendingAttachment[] = [];
  let remaining = totalChars;

  for (const item of items) {
    if (remaining <= 0) {
      break;
    }
    const budget = Math.min(maxChars, remaining);
    if (item.content.length > budget && budget < TRUNCATION_MARKER.length) {
      break;
    }
    const content = truncateContent(item.content, budget);
    result.push({ ...item, content });
    remaining -= content.length;
  }

  return result;
}

function formatSection(item: PendingAttachment): string {
  switch (item.kind) {
    case 'currentFile':
    case 'files':
      return '### File: ' + item.label + '\n```\n' + item.content + '\n```';
    case 'selection':
      return '### Selection: ' + item.label + '\n```\n' + item.content + '\n```';
    case 'tree':
      return '### Directory tree\n```\n' + item.content + '\n```';
    case 'diff':
      return '### git diff\n```diff\n' + item.content + '\n```';
  }
}

export function buildContextBlock(items: PendingAttachment[]): string {
  if (items.length === 0) {
    return '';
  }
  return ['## Project context', ...items.map(formatSection)].join('\n\n');
}

interface TreeNode {
  name: string;
  children: Map<string, TreeNode>;
  isDir: boolean;
}

export function buildTreeFromPaths(
  paths: string[],
  opts?: { maxDepth?: number; maxItems?: number },
): string {
  const maxDepth = opts?.maxDepth ?? 3;
  const maxItems = opts?.maxItems ?? 200;
  const root: TreeNode = { name: '', children: new Map(), isDir: true };

  for (const raw of paths) {
    const parts = raw.split('/').filter(part => part.length > 0);
    if (parts.length === 0) {
      continue;
    }
    const isDirPath = raw.endsWith('/');
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isFile = !isDirPath && i === parts.length - 1;
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, children: new Map(), isDir: !isFile };
        node.children.set(part, child);
      } else if (!isFile) {
        child.isDir = true;
      }
      node = child;
    }
  }

  const lines: string[] = [];
  let emitted = 0;
  let truncated = false;

  const walk = (node: TreeNode, level: number): void => {
    if (level > maxDepth || truncated) {
      return;
    }
    const entries = [...node.children.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (emitted >= maxItems) {
        truncated = true;
        return;
      }
      lines.push('  '.repeat(level - 1) + entry.name + (entry.isDir ? '/' : ''));
      emitted++;
      if (entry.isDir && level < maxDepth) {
        walk(entry, level + 1);
        if (truncated) {
          return;
        }
      }
    }
  };

  walk(root, 1);
  if (truncated) {
    lines.push('… (truncated)');
  }

  return lines.join('\n');
}
