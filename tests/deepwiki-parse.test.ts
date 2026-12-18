import { describe, expect, it } from 'vitest';
import { ENGINE_MAP, parseCites, parseResponse } from '../src/backends/deepwiki';

describe('parseResponse', () => {
  it('assembles chunks, references, sources, stats and stops at done', () => {
    const ans = parseResponse(
      {
        response: [
          { type: 'chunk', data: 'Hello ' },
          { type: 'chunk', data: 'world' },
          { type: 'reference', data: { file_path: 'src/a.ts', range_start: 1, range_end: 5 } },
          { type: 'file_contents', data: ['o/r', 'src/a.ts', 'code'] },
          { type: 'file_contents', data: ['o/r', 'src/a.ts', 'code-dup'] },
          { type: 'summary_chunk', data: 'sum' },
          { type: 'stats', data: { key: 'ms', value: 12 } },
          { type: 'done' },
          { type: 'chunk', data: 'IGNORED' },
        ],
      },
      'q1',
    );
    expect(ans.body).toBe('Hello world[1]');
    expect(ans.summary).toBe('sum');
    expect(ans.references).toEqual([{ file_path: 'src/a.ts', range_start: 1, range_end: 5 }]);
    expect(ans.sources).toEqual([{ repo: 'o/r', path: 'src/a.ts', content: 'code' }]);
    expect(ans.stats).toEqual({ ms: 12 });
    expect(ans.thread).toEqual({ queryId: 'q1' });
  });

  it('returns empty body for missing or non-array response', () => {
    for (const query of [{}, { response: 'nope' }, { response: null }]) {
      const ans = parseResponse(query as Record<string, unknown>, null);
      expect(ans.body).toBe('');
      expect(ans.references).toEqual([]);
      expect(ans.sources).toEqual([]);
      expect(ans.summary).toBeUndefined();
      expect(ans.thread).toEqual({ queryId: undefined });
    }
  });

  it('parses inline cite tags when no reference events were sent', () => {
    const ans = parseResponse(
      { response: [{ type: 'chunk', data: 'A <cite path="x.py" start="3-9"/> B' }] },
      null,
    );
    expect(ans.body).toBe('A [1] B');
    expect(ans.references[0]).toMatchObject({ file_path: 'x.py', range_start: 3, range_end: 9 });
  });

  it('does not run cite parsing when reference events exist', () => {
    const ans = parseResponse(
      {
        response: [
          { type: 'reference', data: { file_path: 'a.ts', range_start: 0, range_end: 1 } },
          { type: 'chunk', data: ' <cite path="x.py" start="1"/>' },
        ],
      },
      null,
    );
    expect(ans.body).toBe('[1] <cite path="x.py" start="1"/>');
    expect(ans.references).toHaveLength(1);
  });

  it('skips malformed events and file_contents entries', () => {
    const ans = parseResponse(
      {
        response: [
          null,
          { type: 'chunk' },
          { type: 'file_contents', data: ['only', 'two'] },
          { type: 'reference', data: {} },
          { type: 'stats', data: {} },
          { type: 'summary_chunk', data: 'ok' },
        ],
      },
      'q2',
    );
    expect(ans.body).toBe('');
    expect(ans.summary).toBe('ok');
    expect(ans.references).toEqual([]);
    expect(ans.sources).toEqual([]);
    expect(ans.stats).toEqual({});
  });
});

describe('parseCites', () => {
  it('replaces cite tags and preserves non-cite tags', () => {
    const { body, references } = parseCites('A <cite path="x.py" start="3-9"/> B <cite/> C');
    expect(body).toBe('A [1] B <cite/> C');
    expect(references[0]).toMatchObject({ file_path: 'x.py', range_start: 3, range_end: 9 });
  });

  it('supports single start line and missing/invalid ranges', () => {
    const { body, references } = parseCites(
      '<cite path="a.py" start="7"/> <cite path="b.py"/> <cite path="c.py" start="bad"/>',
    );
    expect(body).toBe('[1] [2] [3]');
    expect(references).toEqual([
      { file_path: 'a.py', range_start: 7, range_end: 7 },
      { file_path: 'b.py', range_start: null, range_end: null },
      { file_path: 'c.py', range_start: null, range_end: null },
    ]);
  });

  it('leaves tags without path untouched', () => {
    const { body, references } = parseCites('x <cite start="1-2"/> y');
    expect(body).toBe('x <cite start="1-2"/> y');
    expect(references).toEqual([]);
  });
});

describe('ENGINE_MAP', () => {
  it('maps modes to engine ids', () => {
    expect(ENGINE_MAP).toEqual({ fast: 'multihop_faster', deep: 'agent', codemap: 'codemap' });
  });
});
