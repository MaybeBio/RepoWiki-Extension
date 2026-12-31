import { describe, expect, it } from 'vitest';
import { buildPrompt, formatHistory } from '../src/backends/prompt';

describe('formatHistory', () => {
  it('returns empty string for empty history', () => {
    expect(formatHistory([])).toBe('');
  });

  it('keeps last 4 turns chronologically', () => {
    const h = [1, 2, 3, 4, 5].map(i => ({ question: `q${i}`, answer: `a${i}` }));
    const out = formatHistory(h);
    expect(out.startsWith('[Conversation history]')).toBe(true);
    expect(out).not.toContain('q1');
    expect(out).toContain('q2');
    expect(out.indexOf('q2')).toBeLessThan(out.indexOf('q5'));
  });

  it('respects maxChars from newest', () => {
    const out = formatHistory(
      [
        { question: 'q1', answer: 'x'.repeat(500) },
        { question: 'q2', answer: 'y'.repeat(50) },
      ],
      4,
      120,
    );
    expect(out.indexOf('q1')).toBeLessThan(out.indexOf('q2'));
    expect(out).toContain(`Q: q2\n\nA: ${'y'.repeat(50)}`);
    expect(out).toMatch(/x+\n…\[truncated\]/);
    expect(out.length).toBeLessThanOrEqual(120);
  });

  it('keeps a large newest answer intact and truncates the older turn', () => {
    // q1 must overflow the budget after q2 (100 chars would still fit:
    // 8 header + 20 prefixes + 2 separator + 7100 answers = 7130 <= 8000).
    const out = formatHistory(
      [
        { question: 'q1', answer: 'x'.repeat(1000) },
        { question: 'q2', answer: 'y'.repeat(7000) },
      ],
      4,
      8000,
    );
    expect(out.indexOf('q1')).toBeLessThan(out.indexOf('q2'));
    expect(out).toContain(`Q: q2\n\nA: ${'y'.repeat(7000)}`);
    expect(out).toContain('…[truncated]');
    expect(out.length).toBeLessThanOrEqual(8000);
  });

  it('returns empty string when maxTurns or maxChars is non-positive', () => {
    const h = [{ question: 'q', answer: 'a' }];
    expect(formatHistory(h, 0)).toBe('');
    expect(formatHistory(h, -1)).toBe('');
    expect(formatHistory(h, 4, 0)).toBe('');
    expect(formatHistory(h, 4, -10)).toBe('');
  });

  it('returns empty string when no turn fits the budget', () => {
    expect(formatHistory([{ question: 'q', answer: 'a' }], 4, 10)).toBe('');
  });

  it('bounds total length by maxChars with markers included', () => {
    const out = formatHistory(
      [
        { question: 'q1', answer: 'x'.repeat(500) },
        { question: 'q2', answer: 'y'.repeat(50) },
      ],
      4,
      120,
    );
    expect(out.length).toBeLessThanOrEqual(120);
  });

  it('honors maxTurns and leaves short answers untouched', () => {
    const out = formatHistory(
      [
        { question: 'q1', answer: 'a1' },
        { question: 'q2', answer: 'a2' },
      ],
      1,
    );
    expect(out).not.toContain('q1');
    expect(out).toContain('Q: q2');
    expect(out).toContain('A: a2');
    expect(out).not.toContain('truncated');
  });
});

describe('buildPrompt', () => {
  it('without attachments returns question unchanged', () => {
    expect(buildPrompt('hello', '')).toBe('hello');
  });

  it('returns question unchanged for whitespace-only context and empty history', () => {
    expect(buildPrompt('hello', '   \n\t ')).toBe('hello');
    expect(buildPrompt('hello', '', [])).toBe('hello');
  });

  it('joins context, history and question', () => {
    const out = buildPrompt(
      'hello',
      '## Project context\n### File: a.ts\n```\nx\n```',
      [{ question: 'q', answer: 'a' }],
    );
    expect(out).toContain('## Project context');
    expect(out).toContain('[Conversation history]');
    expect(out).toContain('[Question]\nhello');
  });
});


describe('formatHistory labels', () => {
  it('includes repo and backend labels when present', () => {
    const out = formatHistory([
      { question: 'qA', answer: 'aA', repo: 'owner/a', backend: 'deepwiki', mode: 'fast' },
    ]);
    expect(out).toContain('[owner/a · deepwiki/fast] Q: qA');
  });

  it('omits labels for plain history turns', () => {
    const out = formatHistory([{ question: 'q', answer: 'a' }]);
    expect(out).toContain('Q: q');
    expect(out).not.toContain('[·');
  });
});
