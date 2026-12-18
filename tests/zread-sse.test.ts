import { describe, expect, it } from 'vitest';
import { ZreadSseParser, type ZreadSseHandlers } from '../src/backends/zread';
import { BackendError } from '../src/backends/errors';

const feedAll = (p: ZreadSseParser, lines: string[]) => {
  for (const l of lines) if (p.feed(l)) return true;
  return false;
};

describe('ZreadSseParser', () => {
  it('streams answer chunks and reasoning, captures message id', () => {
    const chunks: string[] = [];
    const reasons: string[] = [];
    const ids: string[] = [];
    const handlers: ZreadSseHandlers = {
      onChunk: (t) => chunks.push(t),
      onReasoning: (t) => reasons.push(t),
      onMessageId: (id) => ids.push(id),
    };
    const p = new ZreadSseParser(handlers);
    const done = feedAll(p, [
      'event: answer', 'data: {"id":"m1","text":"","reasoning_content":"think "}', '',
      'event: answer', 'data: {"id":"m1","text":"Hel"}', '',
      'event: answer', 'data: {"id":"m1","text":"lo"}', '',
      'event: finish', '',
    ]);
    expect(done).toBe(true);
    expect(chunks).toEqual(['Hel', 'lo']);
    expect(reasons).toEqual(['think ']);
    expect(p.text).toBe('Hello');
    expect(p.reasoning).toBe('think');
    expect(p.messageId).toBe('m1');
    expect(ids).toEqual(['m1', 'm1', 'm1']);
  });

  it('prefers round_finish over chunks', () => {
    const p = new ZreadSseParser();
    // answer 'Hel' + round_finish {"text":"Final answer"}
    const done = feedAll(p, [
      'event: answer', 'data: {"id":"m2","text":"Hel"}', '',
      'event: round_finish', 'data: {"text":"Final answer"}', '',
      'event: finish', '',
    ]);
    expect(done).toBe(true);
    expect(p.text).toBe('Final answer');
    expect(p.messageId).toBe('m2');
  });

  it('throws BackendError on error event', () => {
    const p = new ZreadSseParser();
    expect(() => p.feed('event: error')).toThrow(BackendError);
  });

  it('ignores malformed data and non-SSE lines', () => {
    const p = new ZreadSseParser();
    const done = feedAll(p, [
      'event: answer', 'data: {"id":"m3","text":"A"}', '',
      'data: {not json', '',
      ': comment line', '',
      'data: {"id":"m3","text":"B"}', '',
      'event: finish', '',
    ]);
    expect(done).toBe(true);
    expect(p.text).toBe('AB');
    expect(p.messageId).toBe('m3');
  });
});
