import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepWikiBackend, type DeepWikiDeps, type WebSocketLike } from '../src/backends/deepwiki';
import {
  BackendError,
  CancelledError,
  ConnectionError,
  ThreadMissingError,
  TimeoutError,
} from '../src/backends/errors';
import type { AskEvent, AskRequest } from '../src/backends/types';

type WsScriptItem =
  | { event: 'message'; data: unknown; raw?: boolean }
  | { event: 'error' }
  | { event: 'close' };

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  static nextScript: WsScriptItem[] = [];
  static nextAuto = true;

  static reset(script: WsScriptItem[] = [], auto = true): void {
    FakeWebSocket.instances = [];
    FakeWebSocket.nextScript = script;
    FakeWebSocket.nextAuto = auto;
  }

  readonly url: string;
  closed = false;
  private readonly script: WsScriptItem[];
  private readonly auto: boolean;
  private scheduled = false;
  private readonly handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(url: string) {
    this.url = url;
    this.script = FakeWebSocket.nextScript;
    this.auto = FakeWebSocket.nextAuto;
    FakeWebSocket.instances.push(this);
  }

  on(event: 'message', cb: (data: unknown) => void): void;
  on(event: 'close' | 'error', cb: (...args: unknown[]) => void): void;
  on(event: string, cb: (...args: unknown[]) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    if (event === 'message' && this.auto && !this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        if (!this.closed) this.respond();
      });
    }
  }

  close(): void {
    this.closed = true;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of [...(this.handlers.get(event) ?? [])]) {
      cb(...args);
    }
  }

  respond(): void {
    for (const item of this.script) {
      if (this.closed) break;
      if (item.event === 'message') {
        this.emit('message', item.raw ? item.data : JSON.stringify(item.data));
      } else if (item.event === 'error') {
        this.emit('error', new Error('ws failed'));
      } else {
        this.emit('close', 1006, 'abnormal');
      }
    }
  }
}

function req(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    repo: 'o/r',
    question: 'what is this?',
    context: 'some context',
    history: [],
    thread: {},
    lang: 'en',
    model: 'm',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

function makeBackend(fetchMock: typeof fetch, overrides: Partial<DeepWikiDeps> = {}): DeepWikiBackend {
  return new DeepWikiBackend({
    fetch: fetchMock,
    WebSocket: FakeWebSocket,
    pollIntervalMs: 1,
    newId: () => 'generated-id',
    ...overrides,
  });
}

async function waitForWs(): Promise<FakeWebSocket> {
  for (let i = 0; i < 200; i += 1) {
    if (FakeWebSocket.instances.length > 0) return FakeWebSocket.instances[0];
    await Promise.resolve();
  }
  throw new Error('WebSocket was not created');
}

beforeEach(() => {
  FakeWebSocket.reset();
});

describe('DeepWikiBackend.ask', () => {
  it('streams chunks over WebSocket and returns a parsed answer', async () => {
    FakeWebSocket.reset([
      { event: 'message', data: { type: 'chunk', data: 'Hi ' } },
      {
        event: 'message',
        data: {
          type: 'reference',
          data: { file_path: 'a.py', range_start: 1, range_end: 2 },
        },
      },
      { event: 'message', data: { type: 'chunk', data: 'there' } },
      { event: 'message', data: { type: 'done' } },
    ]);

    let postedUrl = '';
    let postedBody: Record<string, unknown> = {};
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        postedUrl = url;
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({});
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const ac = new AbortController();
    const events: AskEvent[] = [];
    const ans = await backend.ask(
      req({ thread: { queryId: 'q1' } }),
      (e) => events.push(e),
      ac.signal,
    );

    expect(events.map((e) => e.text).join('')).toBe('Hi [1]there');
    expect(ans.body).toBe('Hi [1]there');
    expect(ans.references).toHaveLength(1);
    expect(ans.thread.queryId).toBe('q1');

    expect(postedUrl).toBe('https://api.devin.ai/ada/query');
    expect(postedBody).toMatchObject({
      engine_id: 'omni',
      user_query: 'some context\n\n[Question]\nwhat is this?',
      keywords: [],
      repo_names: ['o/r'],
      additional_context: '',
      query_id: 'q1',
      use_notes: false,
      attached_context: [],
      generate_summary: true,
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe('wss://api.devin.ai/ada/ws/query/q1');
    expect((fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('sends every repo in repo_names for multi-repo requests', async () => {
    FakeWebSocket.reset([
      { event: 'message', data: { type: 'chunk', data: 'both' } },
      { event: 'message', data: { type: 'done' } },
    ]);
    let postedBody: Record<string, unknown> = {};
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({});
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const backend = makeBackend(fetchMock);
    const ans = await backend.ask(
      req({ repo: 'a/b', repos: ['a/b', 'c/d'], thread: { queryId: 'q1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(postedBody.repo_names).toEqual(['a/b', 'c/d']);
    expect(ans.body).toBe('both');
  });

  it('generates and records a queryId when the thread has none', async () => {
    FakeWebSocket.reset([
      { event: 'message', data: { type: 'chunk', data: 'ok' } },
      { event: 'message', data: { type: 'done' } },
    ]);

    let postedBody: Record<string, unknown> = {};
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({});
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock, { newId: () => 'fresh-id' });
    const request = req();
    const ans = await backend.ask(request, () => {}, new AbortController().signal);

    expect(postedBody.query_id).toBe('fresh-id');
    expect(ans.thread.queryId).toBe('fresh-id');
    expect(request.thread.queryId).toBe('fresh-id');
    expect(FakeWebSocket.instances[0].url).toBe('wss://api.devin.ai/ada/ws/query/fresh-id');
  });

  it('falls back to polling when WebSocket fails', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);

    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) {
        return jsonResponse({
          queries: [{ state: 'done', response: [{ type: 'chunk', data: 'polled' }] }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const ans = await backend.ask(
      req({ thread: { queryId: 'q1' } }),
      () => {},
      new AbortController().signal,
    );

    expect(ans.body).toBe('polled');
    expect(ans.thread.queryId).toBe('q1');
    expect(FakeWebSocket.instances[0].closed).toBe(true);
  });

  it('falls back to polling when WebSocket closes prematurely', async () => {
    FakeWebSocket.reset([{ event: 'close' }]);

    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) {
        return jsonResponse({
          queries: [{ state: 'done', response: [{ type: 'chunk', data: 'after-close' }] }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const ans = await backend.ask(
      req({ thread: { queryId: 'q1' } }),
      () => {},
      new AbortController().signal,
    );

    expect(ans.body).toBe('after-close');
  });

  it('aborting rejects with CancelledError', async () => {
    FakeWebSocket.reset([], false);

    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const ac = new AbortController();
    const pending = backend.ask(
      req({ thread: { queryId: 'q1' } }),
      () => {},
      ac.signal,
    );
    const settled = pending.then(
      () => null,
      (err: unknown) => err,
    );

    const ws = await waitForWs();
    ac.abort();

    expect(await settled).toBeInstanceOf(CancelledError);
    expect(ws.closed).toBe(true);
  });

  it('poll 404 on an existing queryId raises ThreadMissingError', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);

    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) return jsonResponse({ detail: 'Not Found' }, 404);
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    await expect(
      backend.ask(req({ thread: { queryId: 'q1' } }), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ThreadMissingError);
  });

  it('POST 404 raises ThreadMissingError', async () => {
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        return jsonResponse({ detail: 'Query not found' }, 404);
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    await expect(
      backend.ask(req({ thread: { queryId: 'gone' } }), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ThreadMissingError);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('empty queries in poll response raises ThreadMissingError', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);

    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) return jsonResponse({ queries: [] });
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    await expect(
      backend.ask(req({ thread: { queryId: 'q1' } }), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ThreadMissingError);
  });

  it('polls until the query is done and surfaces query errors', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);

    let polls = 0;
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) {
        polls += 1;
        if (polls < 3) return jsonResponse({ queries: [{ state: 'running' }] });
        return jsonResponse({ queries: [{ state: 'done', response: [{ type: 'chunk', data: 'late' }] }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock);
    const ans = await backend.ask(
      req({ thread: { queryId: 'q1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(ans.body).toBe('late');
    expect(polls).toBe(3);

    FakeWebSocket.reset([{ event: 'error' }]);
    const errorFetch = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) {
        return jsonResponse({ queries: [{ state: 'error', error: 'boom' }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const errorBackend = makeBackend(errorFetch);
    await expect(
      errorBackend.ask(req({ thread: { queryId: 'q1' } }), () => {}, new AbortController().signal),
    ).rejects.toThrow('boom');
  });

  it('timeout raises TimeoutError and deep mode uses deepTimeoutMs', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) {
        return jsonResponse({ queries: [{ state: 'running' }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });

    const backend = makeBackend(fetchMock, { timeoutMs: 2, pollIntervalMs: 1 });
    await expect(
      backend.ask(req({ thread: { queryId: 'q1' } }), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(TimeoutError);

    let postedBody: Record<string, unknown> = {};
    FakeWebSocket.reset([{ event: 'error' }]);
    const deepFetch = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        postedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({});
      }
      if (url.endsWith('/ada/query/q1')) {
        return jsonResponse({ queries: [{ state: 'done', response: [{ type: 'chunk', data: 'deep-ok' }] }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const deepBackend = makeBackend(deepFetch, {
      timeoutMs: 1,
      deepTimeoutMs: 200,
      pollIntervalMs: 1,
    });
    const ans = await deepBackend.ask(
      req({ mode: 'deep', thread: { queryId: 'q1' } }),
      () => {},
      new AbortController().signal,
    );
    expect(postedBody.engine_id).toBe('omni');
    expect(ans.body).toBe('deep-ok');
  });

  it('surfaces FastAPI 422 validation detail arrays', async () => {
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        return jsonResponse(
          { detail: [{ msg: "Value error, Invalid engine_id 'x'. Must be one of: codemap, multihop, omni" }] },
          422,
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    await expect(
      makeBackend(fetchMock).ask(req(), () => {}, new AbortController().signal),
    ).rejects.toThrow("Invalid engine_id 'x'");
  });

  it('emits progress status for long-running codemap streams', async () => {
    FakeWebSocket.reset([
      { event: 'message', data: { type: 'loading_indexes' } },
      { event: 'message', data: { type: 'tool_call', tool_name: 'read_file', tool_input: { file_path: 'package.json' } } },
      { event: 'message', data: { type: 'progress' } },
      { event: 'message', data: { type: 'chunk', data: '{"traces":[{"id":1,"title":"Startup","traceGuide":"go"}]}' } },
      { event: 'message', data: { type: 'done' } },
    ]);
    const fetchMock = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      throw new Error(`unexpected fetch ${url}`);
    });
    const statuses: string[] = [];
    const ans = await makeBackend(fetchMock).ask(
      req({ mode: 'codemap', thread: { queryId: 'q1' } }),
      (e) => { if (e.type === 'status') statuses.push(e.text); },
      new AbortController().signal,
    );
    expect(statuses).toContain('Loading repository index…');
    expect(statuses).toContain('Mapping repository: package.json');
    expect(statuses).toContain('Generating code map…');
    expect(ans.body).toContain('## 1. Startup');
  });

  it('throws BackendError/ConnectionError on bad upstreams', async () => {
    FakeWebSocket.reset([{ event: 'error' }]);
    const nonJsonPoll = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') return jsonResponse({});
      if (url.endsWith('/ada/query/q1')) return new Response('not json', { status: 200 });
      throw new Error(`unexpected fetch ${url}`);
    });
    const backend = makeBackend(nonJsonPoll);
    await expect(
      backend.ask(req({ thread: { queryId: 'q1' } }), () => {}, new AbortController().signal),
    ).rejects.toThrow('invalid JSON response from DeepWiki');

    const post500 = makeFetch((url, init) => {
      if (url.endsWith('/ada/query') && init?.method === 'POST') {
        return jsonResponse({ detail: 'bad upstream' }, 500);
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    await expect(
      makeBackend(post500).ask(req(), () => {}, new AbortController().signal),
    ).rejects.toMatchObject({ message: expect.stringContaining('bad upstream') });

    const networkFail = makeFetch(() => {
      throw new Error('network down');
    });
    await expect(
      makeBackend(networkFail).ask(req(), () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ConnectionError);
  });
});

describe('DeepWikiBackend.searchRepos', () => {
  it('maps search results', async () => {
    let requestedUrl = '';
    const fetchMock = makeFetch((url) => {
      requestedUrl = url;
      return jsonResponse({
        indices: [
          { repo_name: 'a/b', language: 'TS', stargazers_count: 5, description: 'd' },
          { repo_name: '', language: 'TS', stargazers_count: 1, description: 'skip' },
          { repo_name: null, language: 'TS', stargazers_count: 2, description: 'skip' },
        ],
      });
    });

    const backend = makeBackend(fetchMock);
    const hits = await backend.searchRepos('a/b', new AbortController().signal);

    expect(hits).toEqual([{ repo: 'a/b', language: 'TS', stars: 5, description: 'd' }]);
    expect(requestedUrl).toBe('https://api.devin.ai/ada/list_public_indexes?search_repo=a%2Fb');
  });

  it('throws BackendError on non-2xx and ConnectionError on network failure', async () => {
    const badStatus = makeFetch(() => jsonResponse({ detail: 'nope' }, 503));
    await expect(
      makeBackend(badStatus).searchRepos('x', new AbortController().signal),
    ).rejects.toBeInstanceOf(BackendError);

    const networkFail = makeFetch(() => {
      throw new Error('offline');
    });
    await expect(
      makeBackend(networkFail).searchRepos('x', new AbortController().signal),
    ).rejects.toBeInstanceOf(ConnectionError);

    const badJson = makeFetch(() => new Response('oops', { status: 200 }));
    await expect(
      makeBackend(badJson).searchRepos('x', new AbortController().signal),
    ).rejects.toThrow('invalid JSON response from DeepWiki');
  });
});

describe('DeepWikiBackend.getCommitRef', () => {
  it('extracts the indexed commit sha from the matching index id', async () => {
    const fetchMock = makeFetch((url) => {
      expect(url).toContain('/ada/list_public_indexes?search_repo=Junjie-Zhu%2FIDPFold2');
      return jsonResponse({
        indices: [
          { repo_name: 'other/repo', id: 'v1/PUBLIC/other/repo/aaaaaaaa' },
          { repo_name: 'Junjie-Zhu/IDPFold2', id: 'v1.9.9.5/PUBLIC/Junjie-Zhu/IDPFold2/5315b279::main' },
        ],
      });
    });
    const sha = await makeBackend(fetchMock).getCommitRef(
      'Junjie-Zhu/IDPFold2',
      new AbortController().signal,
    );
    expect(sha).toBe('5315b279');
  });

  it('returns undefined when the repo is missing, id is invalid, or fetch fails', async () => {
    const missing = makeFetch(() => jsonResponse({ indices: [{ repo_name: 'a/b', id: 'v1/a/b/not-a-sha' }] }));
    expect(await makeBackend(missing).getCommitRef('a/b', new AbortController().signal)).toBeUndefined();
    const failed = makeFetch(() => jsonResponse({}, 500));
    expect(await makeBackend(failed).getCommitRef('a/b', new AbortController().signal)).toBeUndefined();
  });
});
