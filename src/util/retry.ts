import { CancelledError } from '../backends/errors';

export const TRANSIENT_STATUS: ReadonlySet<number> = new Set([
  408, 425, 429, 500, 502, 503, 504,
  520, 521, 522, 523, 524, 525, 526, 527, 528, 529,
]);

export function backoff(attempt: number): number {
  return Math.min(2 ** attempt + Math.random() * 1.5, 30);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new CancelledError('cancelled'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError('cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
