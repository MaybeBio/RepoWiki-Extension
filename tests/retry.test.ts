import { describe, expect, it } from 'vitest';
import { backoff, sleep, TRANSIENT_STATUS } from '../src/util/retry';
import { CancelledError } from '../src/backends/errors';

it('backoff is bounded and capped at 30', () => {
  expect(backoff(0)).toBeGreaterThanOrEqual(1);
  expect(backoff(0)).toBeLessThanOrEqual(2.5);
  expect(backoff(10)).toBe(30);
});

it('TRANSIENT_STATUS contains 429, 502 and Cloudflare 520', () => {
  expect(TRANSIENT_STATUS.has(429)).toBe(true);
  expect(TRANSIENT_STATUS.has(502)).toBe(true);
  expect(TRANSIENT_STATUS.has(520)).toBe(true);
  expect(TRANSIENT_STATUS.has(404)).toBe(false);
});

it('sleep rejects immediately with CancelledError on aborted signal', async () => {
  const ac = new AbortController(); ac.abort();
  await expect(sleep(1000, ac.signal)).rejects.toBeInstanceOf(CancelledError);
});
