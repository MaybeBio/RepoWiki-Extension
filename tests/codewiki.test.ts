import { describe, expect, it, vi } from 'vitest';
import {
  CodeWikiBackend,
  FALLBACK_BL,
  FALLBACK_SID,
  MemoryBootstrapStore,
  decodeBoqResponse,
  encodeBoqRequest,
  extractBootstrap,
  type BootstrapRecord,
} from '../src/backends/codewiki';
import { BackendError, CancelledError, ConnectionError } from '../src/backends/errors';
import type { AskEvent, AskRequest } from '../src/backends/types';

const SITE_HTML = `<script>WIZ_global_data = {"cfb2h":"bl1","FdrFJe":"sid1","x":1};</script>`;

function boqFrame(rpcId: string, payload: unknown): string {
  return (
    ")]}'\n\n" +
    JSON.stringify([['wrb.fr', rpcId, JSON.stringify(payload), null, null, null, 'generic']])
  );
}

function req(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    repo: 'owner/repo',
    question: 'my question',
    context: '',
    history: [],
    thread: {},
    lang: 'en',
    model: 'default',
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function makeFetch(handlers: {
  site?: () => Promise<Response> | Response;
  post?: (call: FetchCall) => Promise<Response> | Response;
}): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const call = { url, init };
    calls.push(call);
    if (init?.method === 'POST') {
      if (!handlers.post) throw new Error('unexpected POST');
      return handlers.post(call);
    }
    if (!handlers.site) throw new Error('unexpected GET');
    return handlers.site();
  });
  return { fetch: mock as unknown as typeof fetch, calls };
}

function makeBackend(
  handlers: Parameters<typeof makeFetch>[0],
  opts: { cache?: MemoryBootstrapStore; retries?: number; now?: () => number } = {},
) {
  const { fetch, calls } = makeFetch(handlers);
  const sleeps: number[] = [];
  const backend = new CodeWikiBackend({
    fetch,
    cache: opts.cache ?? new MemoryBootstrapStore(),
    now: opts.now ?? (() => 1_000_000),
    retries: opts.retries ?? 5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { backend, calls, sleeps };
}

const signal = new AbortController().signal;
const noop = (_e: AskEvent) => {};

function postUrls(calls: FetchCall[]) {
  return calls.filter((c) => c.init?.method === 'POST').map((c) => new URL(c.url));
}

describe('extractBootstrap', () => {
  it('extracts bootstrap from WIZ_global_data', () => {
    const html = `<script>WIZ_global_data = {"cfb2h":"bl1","FdrFJe":"sid1","x":1};</script>`;
    expect(extractBootstrap(html)).toEqual({ bl: 'bl1', sid: 'sid1' });
  });

  it('rejects html without WIZ_global_data', () => {
    expect(() => extractBootstrap('<html></html>')).toThrow(/WIZ_global_data/);
  });

  it('rejects invalid or incomplete WIZ_global_data', () => {
    expect(() =>
      extractBootstrap('WIZ_global_data = {"cfb2h": ;'),
    ).toThrow(/WIZ_global_data/);
    expect(() =>
      extractBootstrap('WIZ_global_data = {"FdrFJe":"sid1"};'),
    ).toThrow(/WIZ_global_data/);
    expect(() =>
      extractBootstrap('WIZ_global_data = {"cfb2h":"bl1"};'),
    ).toThrow(/WIZ_global_data/);
  });
});

describe('boq framing', () => {
  it('encodes and decodes boq frames', () => {
    const body = encodeBoqRequest('EgIxfe', '["q"]');
    expect(body.startsWith('f.req=')).toBe(true);
    const payload = ['answer text'];
    const frame =
      ")]}'\n\n" +
      JSON.stringify([['wrb.fr', 'EgIxfe', JSON.stringify(payload), null, null, null, 'generic']]);
    expect(decodeBoqResponse(frame, 'EgIxfe')).toEqual(payload);
  });

  it('encodes the expected envelope', () => {
    const body = encodeBoqRequest('EgIxfe', '["q"]');
    const encoded = body.slice('f.req='.length, -1);
    expect(JSON.parse(decodeURIComponent(encoded))).toEqual([
      [['EgIxfe', '["q"]', null, 'generic']],
    ]);
  });

  it('skips length headers and BOM when decoding', () => {
    const frame =
      "﻿)]}'\n26\n" +
      JSON.stringify([['wrb.fr', 'EgIxfe', JSON.stringify(['ok']), null, null, null, 'generic']]) +
      '\n\n';
    expect(decodeBoqResponse(frame, 'EgIxfe')).toEqual(['ok']);
  });

  it('rejects frames missing prefix or rpc id', () => {
    expect(() => decodeBoqResponse('no prefix', 'EgIxfe')).toThrow();
    const frame = boqFrame('Other', ['ok']);
    expect(() => decodeBoqResponse(frame, 'EgIxfe')).toThrow();
  });
});

describe('CodeWikiBackend.ask', () => {
  it('asks with prompt built from context and history', async () => {
    const { backend, calls } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response(boqFrame('EgIxfe', ['ok']), { status: 200 }),
    });
    const events: AskEvent[] = [];
    const answer = await backend.ask(
      req({
        context: 'project context',
        history: [{ question: 'prev q', answer: 'prev a' }],
      }),
      (e) => events.push(e),
      signal,
    );

    expect(answer.body).toBe('ok');
    expect(answer.references).toEqual([]);
    expect(answer.sources).toEqual([]);
    expect(answer.thread).toEqual({});
    expect(events).toEqual([]);

    const posts = postUrls(calls).filter((u) => u.searchParams.get('rpcids') === 'EgIxfe');
    expect(posts).toHaveLength(1);
    const url = posts[0];
    expect(url.origin + url.pathname).toBe(
      'https://codewiki.google/_/BoqAngularSdlcAgentsUi/data/batchexecute',
    );
    expect(url.searchParams.get('rpcids')).toBe('EgIxfe');
    expect(url.searchParams.get('source-path')).toBe('/github.com/owner/repo');
    expect(url.searchParams.get('bl')).toBe('bl1');
    expect(url.searchParams.get('f.sid')).toBe('sid1');
    expect(url.searchParams.get('hl')).toBe('en-US');
    expect(url.searchParams.get('rt')).toBe('c');
    expect(url.searchParams.get('_reqid')).toMatch(/^\d+$/);

    const post = calls.find((c) => c.init?.method === 'POST')!;
    const headers = post.init!.headers as Record<string, string>;
    expect(headers['Accept-Language']).toBe('en-US,en;q=0.9');
    expect(headers.Origin).toBe('https://codewiki.google');
    expect(headers.Referer).toBe('https://codewiki.google/github.com/owner/repo');
    expect(headers['X-Same-Domain']).toBe('1');
    expect(headers['Content-Type']).toBe(
      'application/x-www-form-urlencoded;charset=UTF-8',
    );

    const body = post.init!.body as string;
    expect(body.startsWith('f.req=')).toBe(true);
    expect(body.endsWith('&')).toBe(true);
    const outer = JSON.parse(decodeURIComponent(body.slice('f.req='.length, -1)));
    expect(outer[0][0][0]).toBe('EgIxfe');
    const inner = JSON.parse(outer[0][0][1]);
    expect(inner[1]).toEqual([null, 'https://github.com/owner/repo']);
    expect(inner[0][0][1]).toBe('user');
    const q: string = inner[0][0][0];
    expect(q).toContain('project context');
    expect(q).toContain('[Conversation history]');
    expect(q).toContain('[Question]\nmy question');
  });

  it('uses cached bootstrap without fetching site html', async () => {
    const cache = new MemoryBootstrapStore();
    const record: BootstrapRecord = { bl: 'cached-bl', sid: 'cached-sid', fetchedAt: 999_999 };
    await cache.set(record);
    const { backend, calls } = makeBackend(
      {
        post: () => new Response(boqFrame('EgIxfe', ['cached']), { status: 200 }),
      },
      { cache, now: () => 1_000_000 },
    );
    const answer = await backend.ask(req(), noop, signal);
    expect(answer.body).toBe('cached');
    const posts = postUrls(calls).filter((u) => u.searchParams.get('rpcids') === 'EgIxfe');
    expect(posts).toHaveLength(1);
    expect(calls[0].init?.method).toBe('POST');
    const url = posts[0];
    expect(url.searchParams.get('bl')).toBe('cached-bl');
    expect(url.searchParams.get('f.sid')).toBe('cached-sid');
  });

  it('refreshes stale cached bootstrap and caches fresh bootstrap', async () => {
    const cache = new MemoryBootstrapStore();
    await cache.set({ bl: 'old-bl', sid: 'old-sid', fetchedAt: 0 });
    const now = 7 * 60 * 60 * 1000;
    const { backend, calls } = makeBackend(
      {
        site: () => new Response(SITE_HTML, { status: 200 }),
        post: () => new Response(boqFrame('EgIxfe', ['fresh']), { status: 200 }),
      },
      { cache, now: () => now },
    );
    await backend.ask(req(), noop, signal);
    expect(calls.some((c) => c.init?.method !== 'POST')).toBe(true);
    expect(await cache.get()).toEqual({ bl: 'bl1', sid: 'sid1', fetchedAt: now });
    const url = postUrls(calls)[0];
    expect(url.searchParams.get('bl')).toBe('bl1');
    expect(url.searchParams.get('f.sid')).toBe('sid1');
  });

  it('falls back to hardcoded bootstrap when site fetch fails', async () => {
    const cache = new MemoryBootstrapStore();
    const { backend, calls } = makeBackend(
      {
        site: () => Promise.reject(new Error('network down')),
        post: () => new Response(boqFrame('EgIxfe', ['fb']), { status: 200 }),
      },
      { cache },
    );
    const answer = await backend.ask(req(), noop, signal);
    expect(answer.body).toBe('fb');
    const url = postUrls(calls)[0];
    expect(url.searchParams.get('bl')).toBe(FALLBACK_BL);
    expect(url.searchParams.get('f.sid')).toBe(FALLBACK_SID);
    expect(await cache.get()).toBeUndefined();
  });

  it('retries transient failures then succeeds', async () => {
    let posts = 0;
    const { backend, sleeps } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => {
        posts++;
        if (posts === 1) return new Response('busy', { status: 503 });
        return new Response(boqFrame('EgIxfe', ['ok']), { status: 200 });
      },
    });
    const answer = await backend.ask(req(), noop, signal);
    expect(answer.body).toBe('ok');
    expect(posts).toBe(3); // 2 EgIxfe attempts + best-effort commit lookup
    expect(sleeps).toHaveLength(1);
  });

  it('raises ConnectionError after transient retries are exhausted', async () => {
    let posts = 0;
    const { backend } = makeBackend(
      {
        site: () => new Response(SITE_HTML, { status: 200 }),
        post: () => {
          posts++;
          return new Response('err', { status: 500 });
        },
      },
      { retries: 3 },
    );
    await expect(backend.ask(req(), noop, signal)).rejects.toBeInstanceOf(ConnectionError);
    expect(posts).toBe(3);
  });

  it('retries network errors and raises ConnectionError when exhausted', async () => {
    let posts = 0;
    const { backend } = makeBackend(
      {
        site: () => new Response(SITE_HTML, { status: 200 }),
        post: () => {
          posts++;
          return Promise.reject(new Error('socket hang up'));
        },
      },
      { retries: 2 },
    );
    await expect(backend.ask(req(), noop, signal)).rejects.toBeInstanceOf(ConnectionError);
    expect(posts).toBe(2);
  });

  it('honors numeric Retry-After on 429 when larger than backoff', async () => {
    let posts = 0;
    const { backend, sleeps } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => {
        posts++;
        if (posts === 1) {
          return new Response('slow down', { status: 429, headers: { 'Retry-After': '12' } });
        }
        return new Response(boqFrame('EgIxfe', ['ok']), { status: 200 });
      },
    });
    await backend.ask(req(), noop, signal);
    expect(sleeps).toEqual([12]);
  });

  it('raises BackendError for non-retryable HTTP status', async () => {
    const { backend, calls } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response('bad', { status: 400 }),
    });
    await expect(backend.ask(req(), noop, signal)).rejects.toThrow(
      'CodeWiki returned HTTP 400',
    );
    expect(calls.filter((c) => c.init?.method === 'POST')).toHaveLength(1);
  });

  it('raises BackendError for non-array payload', async () => {
    const { backend } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response(boqFrame('EgIxfe', { answer: 'nope' }), { status: 200 }),
    });
    await expect(backend.ask(req(), noop, signal)).rejects.toThrow(
      'EgIxfe response did not contain an answer string',
    );
    await expect(backend.ask(req(), noop, signal)).rejects.toBeInstanceOf(BackendError);
  });

  it('raises BackendError for array payload without string answer', async () => {
    const { backend } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response(boqFrame('EgIxfe', [42]), { status: 200 }),
    });
    await expect(backend.ask(req(), noop, signal)).rejects.toBeInstanceOf(BackendError);
  });

  it('maps abort during response body read to CancelledError', async () => {
    const controller = new AbortController();
    const { backend } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => ({
        status: 200,
        headers: new Headers(),
        text: async () => {
          controller.abort();
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        },
      }) as unknown as Response,
    });
    await expect(backend.ask(req(), noop, controller.signal)).rejects.toBeInstanceOf(
      CancelledError,
    );
  });

  it('retries network errors during response body read then succeeds', async () => {
    let posts = 0;
    const { backend, sleeps } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => {
        posts++;
        if (posts === 1) {
          return {
            status: 200,
            headers: new Headers(),
            text: async () => {
              throw new Error('stream closed');
            },
          } as unknown as Response;
        }
        return new Response(boqFrame('EgIxfe', ['ok']), { status: 200 });
      },
    });
    const answer = await backend.ask(req(), noop, signal);
    expect(answer.body).toBe('ok');
    expect(posts).toBe(3); // 2 EgIxfe attempts + best-effort commit lookup
    expect(sleeps).toHaveLength(1);
  });

  it('raises ConnectionError for body-read network errors after retries', async () => {
    let posts = 0;
    const { backend } = makeBackend(
      {
        site: () => new Response(SITE_HTML, { status: 200 }),
        post: () => {
          posts++;
          return {
            status: 200,
            headers: new Headers(),
            text: async () => {
              throw new Error('stream closed');
            },
          } as unknown as Response;
        },
      },
      { retries: 2 },
    );
    await expect(backend.ask(req(), noop, signal)).rejects.toBeInstanceOf(ConnectionError);
    expect(posts).toBe(2);
  });

  it('raises CancelledError when aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { backend, calls } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response(boqFrame('EgIxfe', ['never']), { status: 200 }),
    });
    await expect(backend.ask(req(), noop, controller.signal)).rejects.toBeInstanceOf(
      CancelledError,
    );
    expect(calls).toHaveLength(0);
  });

  it('exposes backend capabilities', () => {
    const backend = new CodeWikiBackend();
    expect(backend.id).toBe('codewiki');
    expect(backend.supportsSearch).toBe(false);
    expect(backend.supportsThread).toBe(false);
  });

  it('captures the wiki commit commit from the VSX6ub response', async () => {
    const { backend } = makeBackend(
      {
        post: (call) => {
          const body = String(call.init?.body ?? '');
          const outer = JSON.parse(decodeURIComponent(body.slice('f.req='.length, -1)));
          const rpc = outer[0][0][0];
          if (rpc === 'VSX6ub') {
            return new Response(boqFrame('VSX6ub', [[['owner/repo', 'abc1234'], []]]), { status: 200 });
          }
          return new Response(boqFrame('EgIxfe', ['answer']), { status: 200 });
        },
      },
      { cache: new MemoryBootstrapStore() },
    );
    const answer = await backend.ask(req({ thread: {} }), noop, signal);
    expect(answer.thread).toEqual({ commit: 'abc1234' });
  });
});


describe('CodeWikiBackend history limits', () => {
  it('forwards historyMaxTurns / historyMaxChars to the prompt builder', async () => {
    const { backend, calls } = makeBackend({
      site: () => new Response(SITE_HTML, { status: 200 }),
      post: () => new Response(boqFrame('EgIxfe', ['ok']), { status: 200 }),
    });
    await backend.ask(
      req({
        history: [
          { question: 'older q', answer: 'older a' },
          { question: 'recent q', answer: 'recent a' },
        ],
        historyMaxTurns: 1,
        historyMaxChars: 8000,
      }),
      noop,
      signal,
    );
    const post = calls.find((c) => c.init?.method === 'POST')!;
    const outer = JSON.parse(
      decodeURIComponent((post.init!.body as string).slice('f.req='.length, -1)),
    );
    const question: string = JSON.parse(outer[0][0][1])[0][0][0];
    expect(question).toContain('recent q');
    expect(question).not.toContain('older q');
  });
});
