import { describe, expect, it, vi } from 'vitest';
import { ZreadBackend, type ZreadDeps } from '../src/backends/zread';
import {
  AuthError,
  ChallengeError,
  ConnectionError,
  NotIndexedError,
  ThreadMissingError,
} from '../src/backends/errors';
import type { AskEvent, AskRequest } from '../src/backends/types';

function req(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    repo: 'o/r',
    question: 'what is this?',
    context: '',
    history: [],
    thread: {},
    lang: 'en',
    model: 'm',
    token: 'tok',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseResponse(sseText: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(sseText));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function errorAfterChunkResponse(): Response {
  const text = ['event: answer', 'data: {"id":"m1","text":"hi"}', ''].join('\n');
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        setTimeout(() => c.error(new Error('boom')), 0);
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(urlOf(input), init),
  ) as unknown as typeof fetch;
}

const noSleep = async () => {};

function makeBackend(fetchMock: typeof fetch, overrides: Partial<ZreadDeps> = {}): ZreadBackend {
  return new ZreadBackend({
    fetch: fetchMock,
    base: 'https://zread.ai',
    retries: 5,
    sleep: noSleep,
    ...overrides,
  });
}

function postedBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function readHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init?.headers;
  if (h instanceof Headers) {
    h.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(h)) {
    for (const [key, value] of h) out[key.toLowerCase()] = value;
    return out;
  }
  if (h && typeof h === 'object') {
    for (const [key, value] of Object.entries(h)) out[key.toLowerCase()] = String(value);
  }
  return out;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject');
}

const ANSWER_SSE = [
  'event: answer',
  'data: {"id":"m1","text":"hi"}',
  '',
  'event: finish',
  '',
].join('\n');

const FOLLOW_SSE = [
  'event: answer',
  'data: {"id":"m2","text":"again"}',
  '',
  'event: finish',
  '',
].join('\n');

describe('ZreadBackend', () => {
  it('search maps repo results', async () => {
    let requestedUrl = '';
    const fetchMock = makeFetch((url) => {
      requestedUrl = url;
      return jsonResponse({
        code: 0,
        data: [
          { name: 'o/r', language: 'Go', stars: 7, description: 'd' },
          { owner: 'a', name: 'b' },
          { owner: 'a', full_name: 'a/b' },
          { owner: 'a', repo: 'a/b' },
          { id: 1 },
        ],
      });
    });

    const backend = makeBackend(fetchMock);
    const hits = await backend.searchRepos('o/r', new AbortController().signal);

    expect(hits).toEqual([
      { repo: 'o/r', language: 'Go', stars: 7, description: 'd' },
      { repo: 'a/b', language: undefined, stars: undefined, description: undefined },
      { repo: 'a/b', language: undefined, stars: undefined, description: undefined },
      { repo: 'a/b', language: undefined, stars: undefined, description: undefined },
    ]);
    expect(requestedUrl).toBe('https://zread.ai/api/v1/repo?q=o%2Fr');
  });

  it('ask requires token', async () => {
    const fetchMock = makeFetch(() => {
      throw new Error('should not fetch');
    });
    const backend = makeBackend(fetchMock);

    await expect(
      backend.ask({ ...req(), token: undefined }, () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(AuthError);
    expect((fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it('first ask creates talk and returns thread ids', async () => {
    let messageBody: Record<string, unknown> = {};
    let messageHeaders: Record<string, string> = {};
    let talkBody: Record<string, unknown> | undefined;
    const calls: string[] = [];

    const fetchMock = makeFetch((url, init) => {
      calls.push(url);
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({
          code: 0,
          data: { pages: [{ page_id: 'p2', order: 2 }, { page_id: 'p1', order: 1 }] },
        });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        talkBody = postedBody(init);
        return jsonResponse({ code: 0, data: { talk_id: 't1' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageBody = postedBody(init);
        messageHeaders = readHeaders(init);
        return sseResponse(ANSWER_SSE);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const events: AskEvent[] = [];
    const answer = await backend.ask(req(), (e) => events.push(e), new AbortController().signal);

    expect(answer.body).toBe('hi');
    expect(answer.thread).toEqual({ talkId: 't1', parentMessageId: 'm1' });
    expect(events).toContainEqual({ type: 'chunk', text: 'hi' });

    expect(talkBody).toEqual({ query: ' ' });
    expect(messageBody.parent_message_id).toBe('');
    expect(messageBody.context).toMatchObject({
      wiki: { page_id: 'p1', wiki_id: 'w1' },
      repo: { repo_id: 'r1' },
    });

    expect(messageHeaders['x-locale']).toBe('en');
    expect(messageHeaders['cookie']).toBe('X-Locale=en');
    expect(messageHeaders['authorization']).toBe('Bearer tok');
    expect(messageHeaders['accept']).toBe('text/event-stream');
    expect(messageHeaders['content-type']).toBe('application/json');
    expect(calls.filter((c) => c.endsWith('/api/v1/talk'))).toHaveLength(1);
  });

  it('follow-up reuses talkId and sends parent_message_id', async () => {
    let messageBody: Record<string, unknown> = {};
    let talkPosts = 0;

    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        talkPosts += 1;
        return jsonResponse({ code: 0, data: { talk_id: 'should-not-be-created' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageBody = postedBody(init);
        return sseResponse(FOLLOW_SSE);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const answer = await backend.ask(
      req({ thread: { talkId: 't1', parentMessageId: 'm1' } }),
      () => {},
      new AbortController().signal,
    );

    expect(talkPosts).toBe(0);
    expect(messageBody.parent_message_id).toBe('m1');
    expect(answer.thread).toEqual({ talkId: 't1', parentMessageId: 'm2' });
  });

  it('missing wiki_id raises NotIndexedError', async () => {
    const fetchMock = makeFetch((url) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: {} });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    await expect(
      backend.ask(req(), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(NotIndexedError);
  });

  it('404 on talk message raises ThreadMissingError', async () => {
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        return jsonResponse({ msg: 'nope' }, 404);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const err = await rejectionOf(
      backend.ask(req({ thread: { talkId: 't1' } }), () => {}, new AbortController().signal),
    );
    expect(err).toBeInstanceOf(ThreadMissingError);
    expect((err as Error).message).toBe('talk not found: t1');
  });

  it('401 on JSON requests raises AuthError', async () => {
    const fetchMock = makeFetch((url) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ msg: 'unauthorized' }, 401);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock, { retries: 2 });
    const err = await rejectionOf(
      backend.ask(req({ thread: { talkId: 't1' } }), () => {}, new AbortController().signal),
    );
    expect(err).toBeInstanceOf(AuthError);
  });

  it('401 on the message stream raises AuthError without retrying', async () => {
    let messageCalls = 0;
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageCalls += 1;
        return jsonResponse({ msg: 'expired' }, 401);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock, { retries: 3 });
    const err = await rejectionOf(
      backend.ask(req({ thread: { talkId: 't1' } }), () => {}, new AbortController().signal),
    );
    expect(err).toBeInstanceOf(AuthError);
    expect(messageCalls).toBe(1);
  });

  it('503 after retries raises ChallengeError and transient retries succeed', async () => {
    let messageCalls = 0;
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageCalls += 1;
        if (messageCalls === 1) return jsonResponse({}, 503);
        return sseResponse(ANSWER_SSE);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const answer = await backend.ask(
      req({ thread: { talkId: 't1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(answer.body).toBe('hi');
    expect(messageCalls).toBe(2);

    let all503Calls = 0;
    const all503 = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        all503Calls += 1;
        return jsonResponse({}, 503);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend2 = makeBackend(all503, { retries: 3 });
    const err = await rejectionOf(
      backend2.ask(req({ thread: { talkId: 't1' } }), () => {}, new AbortController().signal),
    );
    expect(err).toBeInstanceOf(ChallengeError);
    expect(all503Calls).toBe(3);
  });

  it('does not retry after emitting a chunk', async () => {
    let messageCalls = 0;
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        return jsonResponse({ code: 0, data: { talk_id: 't1' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageCalls += 1;
        if (messageCalls === 1) return sseResponse(ANSWER_SSE);
        return errorAfterChunkResponse();
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock, { retries: 3 });
    const first = await backend.ask(req(), () => {}, new AbortController().signal);
    expect(first.thread.talkId).toBe('t1');
    const messageCallsSoFar = messageCalls;

    (fetchMock as unknown as ReturnType<typeof vi.fn>).mockClear();

    const err = await rejectionOf(
      backend.ask(req({ thread: first.thread }), () => {}, new AbortController().signal),
    );
    expect(err).toBeInstanceOf(ConnectionError);
    expect(messageCalls - messageCallsSoFar).toBe(1);
    expect((fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('surfaces a non-SSE JSON error body instead of an empty answer', async () => {
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        return jsonResponse({ code: 0, data: { talk_id: 't1' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        return jsonResponse({ code: 1004, msg: 'no permission' });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const err = await rejectionOf(
      backend.ask(req({ thread: { talkId: 't1' } }), () => {}, new AbortController().signal),
    );
    expect((err as Error).message).toContain('code 1004');
  });

  it('auto-detects the model when none is configured', async () => {
    let messageModel = '';
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/chat/model')) {
        return jsonResponse({ code: 0, data: [{ id: 'glm-5.3-flash' }] });
      }
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        return jsonResponse({ code: 0, data: { talk_id: 't1' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        messageModel = postedBody(init).model as string;
        return sseResponse(ANSWER_SSE);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const answer = await backend.ask(
      req({ model: '', thread: { talkId: 't1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(messageModel).toBe('glm-5.3-flash');
    expect(answer.body).toBe('hi');
  });

  it('re-detects the model when a configured model is rejected', async () => {
    const models: string[] = [];
    const fetchMock = makeFetch((url, init) => {
      if (url.includes('/api/v1/chat/model')) {
        return jsonResponse({ code: 0, data: [{ id: 'glm-5.3-flash' }] });
      }
      if (url.includes('/api/v1/repo/github/')) {
        return jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } });
      }
      if (url.includes('/api/v1/wiki/')) {
        return jsonResponse({ code: 0, data: { pages: [{ page_id: 'p1', order: 1 }] } });
      }
      if (init?.method === 'POST' && url.endsWith('/api/v1/talk')) {
        return jsonResponse({ code: 0, data: { talk_id: 't1' } });
      }
      if (init?.method === 'POST' && url.includes('/api/v1/talk/') && url.endsWith('/message')) {
        const model = postedBody(init).model as string;
        models.push(model);
        if (model === 'glm-5.1') return jsonResponse({ code: 1004, msg: 'no permission' });
        return sseResponse(ANSWER_SSE);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const answer = await backend.ask(
      req({ model: 'glm-5.1', thread: { talkId: 't1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(models).toEqual(['glm-5.1', 'glm-5.3-flash']);
    expect(answer.body).toBe('hi');
  });
});
describe('ZreadBackend.getCommitRef', () => {
  it('returns last_commit.hash from repo metadata', async () => {
    const fetchMock = makeFetch((url) => {
      expect(url).toContain('/api/v1/repo/github/Junjie-Zhu/IDPFold2');
      return jsonResponse({
        code: 0,
        data: { repo_id: 'r1', wiki_id: 'w1', last_commit: { hash: '17694da47dc137985f776f8e844831d25e691e92' } },
      });
    });
    const sha = await makeBackend(fetchMock).getCommitRef(
      'Junjie-Zhu/IDPFold2',
      new AbortController().signal,
    );
    expect(sha).toBe('17694da47dc137985f776f8e844831d25e691e92');
  });

  it('returns undefined when metadata has no last_commit or the request fails', async () => {
    const noCommit = makeFetch(() => jsonResponse({ code: 0, data: { repo_id: 'r1', wiki_id: 'w1' } }));
    expect(await makeBackend(noCommit).getCommitRef('a/b', new AbortController().signal)).toBeUndefined();
    const failed = makeFetch(() => jsonResponse({ code: 1, msg: 'nope' }, 500));
    expect(await makeBackend(failed).getCommitRef('a/b', new AbortController().signal)).toBeUndefined();
  });
});
