import { describe, expect, it } from 'vitest';
import {
  applyLimits,
  buildContextBlock,
  buildTreeFromPaths,
  EXCLUDED_GLOBS,
  MAX_ATTACHMENT_CHARS,
  MAX_TOTAL_CHARS,
  truncateContent,
} from '../src/attachments/format';
import type { PendingAttachment } from '../src/attachments/types';

const MARKER = '\n…[truncated]';

describe('attachments format', () => {
  it('exports the expected limits and globs', () => {
    expect(MAX_ATTACHMENT_CHARS).toBe(30000);
    expect(MAX_TOTAL_CHARS).toBe(100000);
    expect(EXCLUDED_GLOBS).toBe('**/{node_modules,.git,dist,build,out}/**');
  });

  it('truncateContent leaves content within the limit unchanged', () => {
    expect(truncateContent('abc', 10)).toBe('abc');
    expect(truncateContent('a'.repeat(100), 100)).toBe('a'.repeat(100));
  });

  it('truncateContent adds marker and respects exact limit', () => {
    const out = truncateContent('x'.repeat(200), 100);
    expect(out.length).toBe(100);
    expect(out.endsWith(MARKER)).toBe(true);
    expect(out).toBe('x'.repeat(100 - MARKER.length) + MARKER);
  });

  it('truncateContent handles limits smaller than the marker', () => {
    const out = truncateContent('x'.repeat(20), 5);
    expect(out).toBe(MARKER);
  });

  it('applyLimits keeps items within budget untouched', () => {
    const items: PendingAttachment[] = [
      { id: 'a', kind: 'currentFile', label: 'a.ts', content: 'hello' },
      { id: 'b', kind: 'selection', label: 'sel', content: 'world' },
    ];
    const out = applyLimits(items);
    expect(out).toEqual(items);
    expect(out[0]).not.toBe(items[0]);
  });

  it('applyLimits enforces per-item and total budgets', () => {
    const big = (id: string): PendingAttachment => ({
      id,
      kind: 'files',
      label: id,
      content: 'x'.repeat(40000),
    });
    const out = applyLimits([big('a'), big('b'), big('c'), big('d')]);
    expect(out[0].content).toBe('x'.repeat(MAX_ATTACHMENT_CHARS - MARKER.length) + MARKER);
    expect(out[0].content.length).toBe(MAX_ATTACHMENT_CHARS);
    expect(out.reduce((n, a) => n + a.content.length, 0)).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect(out.length).toBeLessThan(5);
  });

  it('applyLimits truncates the item that crosses the total budget and stops at zero', () => {
    const make = (id: string, size: number): PendingAttachment => ({
      id,
      kind: 'files',
      label: id,
      content: 'y'.repeat(size),
    });
    const out = applyLimits([make('a', 30000), make('b', 30000), make('c', 30000), make('d', 30000)]);

    expect(out.map(a => a.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(out[0].content.length).toBe(30000);
    expect(out[2].content.length).toBe(30000);
    expect(out[3].content.length).toBe(MAX_TOTAL_CHARS - 90000);
    expect(out[3].content.endsWith(MARKER)).toBe(true);
    expect(out.reduce((n, a) => n + a.content.length, 0)).toBeLessThanOrEqual(MAX_TOTAL_CHARS);

    expect(out[3].truncated).toBe(true);
    expect(out[3].originalChars).toBe(30000);

    const more = applyLimits([...out, make('e', 100)]);
    expect(more.map(a => a.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(more[4].content).toBe('');
    expect(more[4].truncated).toBe(true);
    expect(more.reduce((n, a) => n + a.content.length, 0)).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
  });

  it('applyLimits handles items larger than a single item but small total', () => {
    const item: PendingAttachment = { id: 'a', kind: 'files', label: 'a', content: 'z'.repeat(25000) };
    const out = applyLimits([item, item, item, item, item]);
    expect(out.every(a => a.content.length <= MAX_ATTACHMENT_CHARS)).toBe(true);
    expect(out.reduce((n, a) => n + a.content.length, 0)).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect(out.length).toBe(5);
    expect(out[4].content).toBe('');
    expect(out[4].truncated).toBe(true);
    expect(out.slice(0, 4).every(a => a.truncated === undefined)).toBe(true);
  });

  it('buildContextBlock formats each kind with proper fence', () => {
    const block = buildContextBlock([
      { id: '1', kind: 'currentFile', label: 'src/a.ts', content: 'code' },
      { id: '2', kind: 'diff', label: 'git diff', content: '+x' },
      { id: '3', kind: 'selection', label: 'lines 1-2', content: 'sel' },
      { id: '4', kind: 'tree', label: 'tree', content: 'src/' },
      { id: '5', kind: 'files', label: 'src/b.ts', content: 'file' },
    ]);
    expect(block.startsWith('## Project context')).toBe(true);
    expect(block).toContain('### File: src/a.ts\n```\ncode\n```');
    expect(block).toContain('### Selection: lines 1-2\n```\nsel\n```');
    expect(block).toContain('### Directory tree\n```\nsrc/\n```');
    expect(block).toContain('### git diff\n```diff\n+x\n```');
    expect(block).toContain('### File: src/b.ts\n```\nfile\n```');
  });

  it('buildContextBlock joins sections with blank lines', () => {
    const block = buildContextBlock([
      { id: '1', kind: 'currentFile', label: 'a.ts', content: 'a' },
      { id: '2', kind: 'files', label: 'b.ts', content: 'b' },
    ]);
    expect(block).toBe(
      '## Project context\n\n### File: a.ts\n```\na\n```\n\n### File: b.ts\n```\nb\n```',
    );
  });

  it('buildContextBlock returns empty string for no items', () => {
    expect(buildContextBlock([])).toBe('');
  });

  it('buildTreeFromPaths renders nested tree limited by depth and items', () => {
    const tree = buildTreeFromPaths(['src/a.ts', 'src/lib/b.ts', 'README.md', 'a/b/c/d.ts'], {
      maxDepth: 2,
      maxItems: 10,
    });
    expect(tree).toContain('src/');
    expect(tree).toContain('  a.ts');
    expect(tree).toContain('  lib/');
    expect(tree).not.toContain('d.ts');
    expect(tree).not.toContain('b.ts');
    expect(tree).toContain('README.md');
    expect(buildTreeFromPaths(['a', 'b', 'c'], { maxItems: 2 })).toContain('truncated');
  });

  it('buildTreeFromPaths sorts entries and marks directories', () => {
    const tree = buildTreeFromPaths(['b.ts', 'a/z.ts', 'a/a.ts', 'c/']);
    expect(tree).toBe(['a/', '  a.ts', '  z.ts', 'b.ts', 'c/'].join('\n'));
  });

  it('buildTreeFromPaths uses defaults and truncates with marker line', () => {
    const paths = ['a/b/c/d/e.ts', 'root.ts'];
    expect(buildTreeFromPaths(paths)).toBe(['a/', '  b/', '    c/', 'root.ts'].join('\n'));
    const cut = buildTreeFromPaths(['a', 'b', 'c'], { maxItems: 2 });
    expect(cut).toBe(['a', 'b', '… (truncated)'].join('\n'));
  });
});


describe('attachment truncation headers', () => {
  it('notes truncation at the top of the section when content was cut', () => {
    const block = buildContextBlock([
      {
        id: 'a',
        kind: 'files',
        label: 'big.ts',
        content: 'x'.repeat(100),
        truncated: true,
        originalChars: 500,
      },
    ]);
    expect(block).toContain('### File: big.ts (truncated: showing 100 of 500 chars)');
  });

  it('notes omission when no budget remained for an attachment', () => {
    const block = buildContextBlock([
      {
        id: 'a',
        kind: 'files',
        label: 'late.ts',
        content: '',
        truncated: true,
        originalChars: 500,
      },
    ]);
    expect(block).toContain(
      '### File: late.ts (omitted: attachment character limit reached)',
    );
  });
});
