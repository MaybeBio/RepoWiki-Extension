import { describe, expect, it } from 'vitest';
import { ChatController } from '../src/host/controller';
import type { AttachmentProvider, ControllerConfig, HostUi } from '../src/host/controller';
import type {
  AskEvent,
  AskRequest,
  AskedAnswer,
  BackendId,
  RepoHit,
  WikiBackend,
} from '../src/backends/types';
import { AttachmentError } from '../src/attachments/types';
import { ConnectionError } from '../src/backends/errors';
import { buildPrompt } from '../src/backends/prompt';
import { ConversationStore } from '../src/state/store';
import type { MementoLike } from '../src/state/store';
import type { HostToWebview, WebviewToHost } from '../src/protocol/messages';
import type { PendingAttachment } from '../src/attachments/types';

class MemoryMemento implements MementoLike {
  saved: unknown = undefined;
  get<T>(_key: string, defaultValue: T): T {
    return (this.saved === undefined ? defaultValue : this.saved) as T;
  }
  async update(_key: string, value: unknown): Promise<void> {
    this.saved = value;
  }
}

interface AskCall {
  req: AskRequest;
  onEvent: (event: AskEvent) => void;
  signal: AbortSignal;
  resolve: (answer: AskedAnswer) => void;
  reject: (error: unknown) => void;
}

class FakeBackend implements WikiBackend {
  supportsSearch = false;
  readonly supportsThread = true;
  searchRepos?: (q: string, signal: AbortSignal) => Promise<RepoHit[]>;
  getCommitRef?: (repo: string, signal: AbortSignal) => Promise<string | undefined>;
  readonly calls: AskCall[] = [];
  autoCancel = true;
  private readonly handlers: ((call: AskCall) => void)[] = [];

  constructor(readonly id: BackendId) {}

  nextAsk(handler: (call: AskCall) => void): this {
    this.handlers.push(handler);
    return this;
  }

  ask(
    req: AskRequest,
    onEvent: (event: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    return new Promise<AskedAnswer>((resolve, reject) => {
      const call: AskCall = { req, onEvent, signal, resolve, reject };
      this.calls.push(call);
      if (this.autoCancel) {
        signal.addEventListener('abort', () => reject(new ConnectionError('aborted')));
      }
      const handler = this.handlers.shift();
      if (handler) handler(call);
    });
  }
}

class FakeUi implements HostUi {
  token: string | undefined = 'tok';
  inputResult: string | undefined = undefined;
  inputCalls: { prompt: string; password?: boolean; placeHolder?: string; value?: string }[] = [];
  storedTokens: string[] = [];
  openExternalCalls: string[] = [];
  openUrlCalls: string[] = [];
  openSettingsCalls = 0;
  logs: string[] = [];
  async inputBox(opts: {
    prompt: string;
    placeHolder?: string;
    value?: string;
    password?: boolean;
  }): Promise<string | undefined> {
    this.inputCalls.push(opts);
    return this.inputResult;
  }
  async confirm(): Promise<boolean> {
    return false;
  }
  async openExternal(url: string): Promise<void> {
    this.openExternalCalls.push(url);
  }
  async openUrl(url: string): Promise<void> {
    this.openUrlCalls.push(url);
  }
  async openSettings(): Promise<void> {
    this.openSettingsCalls++;
  }
  async getZreadToken(): Promise<string | undefined> {
    return this.token;
  }
  async storeZreadToken(value: string): Promise<void> {
    this.token = value;
    this.storedTokens.push(value);
  }
  log(message: string): void {
    this.logs.push(message);
  }
}

class FakeAttachments implements AttachmentProvider {
  result: { label: string; content: string }[] = [];
  error: Error | undefined = undefined;
  collectedKinds: string[] = [];

  async collect(kind: string): Promise<{ label: string; content: string }[]> {
    this.collectedKinds.push(kind);
    if (this.error) throw this.error;
    return this.result;
  }
}

const answer = (overrides: Partial<AskedAnswer> = {}): AskedAnswer => ({
  body: '',
  references: [],
  sources: [],
  thread: {},
  ...overrides,
});

const attachment = (overrides: Partial<PendingAttachment> = {}): PendingAttachment => ({
  id: 'att1',
  kind: 'currentFile',
  label: 'src/a.ts',
  content: 'const x = 1;',
  ...overrides,
});

function makeHarness() {
  const memento = new MemoryMemento();
  let storeIds = 0;
  let messageIds = 0;
  const store = new ConversationStore(
    memento,
    () => 1000,
    () => 'conv' + ++storeIds,
  );
  const backends: Record<BackendId, FakeBackend> = {
    deepwiki: new FakeBackend('deepwiki'),
    codewiki: new FakeBackend('codewiki'),
    zread: new FakeBackend('zread'),
  };
  const ui = new FakeUi();
  const attachments = new FakeAttachments();
  const config: ControllerConfig = {
    getZreadModel: () => 'model-x',
    getZreadLang: () => 'zh',
  };
  const posts: HostToWebview[] = [];
  const controller = new ChatController({
    store,
    backends,
    attachments,
    ui,
    config,
    post: (msg) => posts.push(msg),
    newId: () => 'm' + ++messageIds,
  });
  return { controller, store, memento, backends, ui, attachments, config, posts };
}

const send = (
  conversationId: string,
  text: string,
  overrides: Partial<Extract<WebviewToHost, { type: 'send' }>> = {},
): WebviewToHost => ({
  type: 'send',
  conversationId,
  text,
  backend: 'deepwiki',
  mode: 'fast',
  repo: 'a/b',
  ...overrides,
});

describe('ChatController search', () => {
  it('searchRepos returns hits for deepwiki and note for codewiki', async () => {
    const h = makeHarness();
    const hit: RepoHit = { repo: 'facebook/react', language: 'JS', stars: 10 };
    h.backends.deepwiki.supportsSearch = true;
    h.backends.deepwiki.searchRepos = async () => [hit];

    await h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r1',
      backend: 'deepwiki',
      query: 'react',
    });
    const result = h.posts.at(-1);
    expect(result).toMatchObject({ type: 'searchResults', requestId: 'r1', hits: [hit] });
    expect(result && result.type === 'searchResults' ? result.note : 'x').toBeUndefined();

    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r2',
      backend: 'codewiki',
      query: 'react',
    });
    expect(h.posts.at(-1)).toEqual({
      type: 'searchResults',
      requestId: 'r2',
      hits: [],
      note: 'CodeWiki does not support repository search — type owner/repo manually',
    });
  });

  it('searchRepos maps thrown errors to note', async () => {
    const h = makeHarness();
    h.backends.deepwiki.supportsSearch = true;
    h.backends.deepwiki.searchRepos = async () => {
      throw new Error('search exploded');
    };
    await h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r1',
      backend: 'deepwiki',
      query: 'react',
    });
    expect(h.posts.at(-1)).toEqual({
      type: 'searchResults',
      requestId: 'r1',
      hits: [],
      note: 'search exploded',
    });
  });

  it('searchRepos aborts the previous search', async () => {
    const h = makeHarness();
    const signals: AbortSignal[] = [];
    h.backends.deepwiki.supportsSearch = true;
    h.backends.deepwiki.searchRepos = (_q, signal) => {
      signals.push(signal);
      return new Promise<RepoHit[]>(() => {});
    };
    const p1 = h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r1',
      backend: 'deepwiki',
      query: 'one',
    });
    const p2 = h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r2',
      backend: 'deepwiki',
      query: 'two',
    });
    await Promise.resolve();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    // Do not leave dangling promises unresolved.
    await Promise.race([p1, p2, Promise.resolve()]);
  });
});

describe('ChatController attachments', () => {
  it('attach adds limited descriptors and removeAttachment removes them', async () => {
    const h = makeHarness();
    h.attachments.result = [{ label: 'src/a.ts', content: 'x'.repeat(35000) }];

    await h.controller.handleMessage({ type: 'attach', kind: 'currentFile' });

    const posted = h.posts.at(-1);
    expect(posted).toMatchObject({
      type: 'attachments',
      items: [
        {
          id: expect.any(String),
          kind: 'currentFile',
          label: 'src/a.ts',
          detail: '30000/35000 chars (truncated)',
        },
      ],
    });
    expect(h.controller.pendingAttachments).toHaveLength(1);
    expect(h.controller.pendingAttachments[0].content).toHaveLength(30000);
    expect(h.controller.pendingAttachments[0].truncated).toBe(true);
    expect(h.controller.pendingAttachments[0].originalChars).toBe(35000);
    const id = h.controller.pendingAttachments[0].id;

    h.posts.length = 0;
    await h.controller.handleMessage({ type: 'removeAttachment', id });
    expect(h.posts.at(-1)).toEqual({ type: 'attachments', items: [] });
    expect(h.controller.pendingAttachments).toHaveLength(0);
  });

  it('attach maps AttachmentError to error and leaves pending unchanged', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment());
    h.attachments.error = new AttachmentError('No active editor');

    await h.controller.handleMessage({ type: 'attach', kind: 'currentFile' });

    expect(h.posts.at(-1)).toEqual({
      type: 'error',
      conversationId: conv.id,
      messageId: null,
      message: 'No active editor',
      retryable: false,
    });
    expect(h.controller.pendingAttachments).toHaveLength(1);
  });

  it('send includes attachment context and stored attachments on user message', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.attachments.result = [{ label: 'src/a.ts', content: 'x'.repeat(35000) }];
    await h.controller.handleMessage({ type: 'attach', kind: 'currentFile' });
    h.posts.length = 0;
    h.backends.deepwiki.nextAsk((call) => call.resolve(answer({ body: 'ok' })));

    await h.controller.handleMessage(send(conv.id, 'q'));

    const req = h.backends.deepwiki.calls[0].req;
    expect(req.context.startsWith('## Project context')).toBe(true);
    expect(req.context).toContain('### File: src/a.ts');

    const userAdded = h.posts.find(
      (p): p is Extract<HostToWebview, { type: 'messageAdded' }> =>
        p.type === 'messageAdded' && p.message.role === 'user',
    );
    expect(userAdded).toBeDefined();
    const userMsg = userAdded!.message;
    expect(userMsg.role === 'user' && userMsg.attachments).toHaveLength(1);
    expect(userMsg.role === 'user' && userMsg.attachments![0].content).toHaveLength(30000);
    expect(userMsg.role === 'user' && userMsg.attachments![0].truncated).toBe(true);
    expect(req.context).toContain('### File: src/a.ts (truncated: showing 30000 of 35000 chars)');

    expect(h.posts.at(-1)).toEqual({ type: 'attachments', items: [] });
    expect(h.controller.pendingAttachments).toHaveLength(0);
  });
});

describe('ChatController retry', () => {
  it('retry reuses stored attachments and current thread', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment());
    h.store.setThread(conv.id, { queryId: 'q1' });
    h.backends.deepwiki.nextAsk((call) => call.reject(new ConnectionError('conn down')));

    await h.controller.handleMessage(send(conv.id, 'What is X?'));
    const messagesAfterFailure = h.store.get(conv.id)!.messages;
    expect(messagesAfterFailure).toHaveLength(2);
    expect(messagesAfterFailure[1]).toMatchObject({ status: 'error' });
    const errorAssistantId = messagesAfterFailure[1].id;
    const firstCall = h.backends.deepwiki.calls[0].req;

    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'retried ok', thread: { queryId: 'q2' } })),
    );
    h.posts.length = 0;

    await h.controller.handleMessage({
      type: 'retry',
      conversationId: conv.id,
      messageId: errorAssistantId,
    });

    expect(h.backends.deepwiki.calls).toHaveLength(2);
    const retryReq = h.backends.deepwiki.calls[1].req;
    expect(retryReq.question).toBe('What is X?');
    expect(retryReq.context).toBe(firstCall.context);
    expect(retryReq.context).toContain('## Project context');
    expect(retryReq.thread).toEqual({ queryId: 'q1' });
    expect(retryReq).toMatchObject({
      repo: 'a/b',
      mode: 'fast',
      lang: 'zh',
      model: 'model-x',
      token: 'tok',
    });

    const messages = h.store.get(conv.id)!.messages;
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({ id: errorAssistantId, status: 'error' });
    expect(messages[2]).toMatchObject({ role: 'assistant', status: 'done', body: 'retried ok' });
    expect(h.store.get(conv.id)!.thread).toEqual({ queryId: 'q2' });

    expect(h.posts.some((p) => p.type === 'answer')).toBe(true);
    const added = h.posts.filter((p) => p.type === 'messageAdded');
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      type: 'messageAdded',
      conversationId: conv.id,
      message: { role: 'assistant', status: 'streaming', body: '' },
    });
    // Retry should not clear unrelated pending attachments.
    expect(h.controller.pendingAttachments).toHaveLength(1);
  });

  it('retried successful answer is included in later CodeWiki history', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'codewiki', mode: 'fast', repo: 'a/b' });
    h.backends.codewiki.nextAsk((call) => call.reject(new ConnectionError('conn down')));
    await h.controller.handleMessage(
      send(conv.id, 'What is X?', { backend: 'codewiki' }),
    );
    const errorAssistantId = h.store.get(conv.id)!.messages[1].id;

    h.backends.codewiki.nextAsk((call) => call.resolve(answer({ body: 'retried ok' })));
    await h.controller.handleMessage({
      type: 'retry',
      conversationId: conv.id,
      messageId: errorAssistantId,
    });
    const messages = h.store.get(conv.id)!.messages;
    expect(messages.map((m) => m.role + ':' + (m.role === 'assistant' ? m.status : ''))).toEqual([
      'user:',
      'assistant:error',
      'assistant:done',
    ]);

    h.backends.codewiki.nextAsk((call) => call.resolve(answer({ body: 'second ok' })));
    await h.controller.handleMessage(
      send(conv.id, 'What is Y?', { backend: 'codewiki' }),
    );

    const req = h.backends.codewiki.calls[2].req;
    expect(req.history).toEqual([{ question: 'What is X?', answer: 'retried ok' }]);
    const prompt = buildPrompt(req.question, req.context, req.history);
    expect(prompt).toContain('[Conversation history]');
    expect(prompt).toContain('Q: What is X?');
    expect(prompt).toContain('A: retried ok');
    expect(prompt).toContain('[Question]\nWhat is Y?');
  });

  it('retry with unknown message posts an error with messageId null', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    await h.controller.handleMessage({
      type: 'retry',
      conversationId: conv.id,
      messageId: 'missing',
    });
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      conversationId: conv.id,
      messageId: null,
    });
    expect(h.backends.deepwiki.calls).toHaveLength(0);
  });
});

describe('ChatController token and references', () => {
  it('setZreadToken stores non-empty value and posts tokenStatus', async () => {
    const h = makeHarness();
    h.ui.inputResult = ' abc ';
    await h.controller.handleMessage({ type: 'setZreadToken' });

    expect(h.ui.inputCalls.at(-1)).toMatchObject({
      prompt: 'Enter Zread token',
      password: true,
    });
    expect(h.ui.storedTokens).toEqual(['abc']);
    expect(h.posts.at(-1)).toEqual({ type: 'tokenStatus', set: true });

    h.ui.inputResult = undefined;
    h.posts.length = 0;
    await h.controller.handleMessage({ type: 'setZreadToken' });
    expect(h.ui.storedTokens).toEqual(['abc']);
    expect(h.posts).toHaveLength(0);

    h.ui.inputResult = '   ';
    await h.controller.handleMessage({ type: 'setZreadToken' });
    expect(h.ui.storedTokens).toEqual(['abc']);
    expect(h.posts).toHaveLength(0);

    h.ui.inputResult = '';
    await h.controller.handleMessage({ type: 'setZreadToken' });
    expect(h.ui.storedTokens).toEqual(['abc']);
    expect(h.posts).toHaveLength(0);
  });

  it('openReference builds GitHub URLs with line fragments', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'a/b',
      path: 'src/a.ts',
      start: 10,
      end: 20,
    });
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'a/b',
      path: 'src/a.ts',
      start: 5,
      end: null,
    });
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'a/b',
      path: 'src/a.ts',
      start: null,
      end: null,
    });
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'a b/c',
      path: 'dir/with space/#frag.ts',
      start: 1,
      end: 2,
    });
    expect(h.ui.openUrlCalls).toEqual([
      'https://github.com/a/b/blob/HEAD/src/a.ts#L10-L20',
      'https://github.com/a/b/blob/HEAD/src/a.ts#L5',
      'https://github.com/a/b/blob/HEAD/src/a.ts',
      'https://github.com/a%20b/c/blob/HEAD/dir/with%20space/%23frag.ts#L1-L2',
    ]);
    expect(h.ui.openExternalCalls).toEqual([]);
  });

  it('openReference prefers the wiki-indexed commit and caches the lookup', async () => {
    const h = makeHarness();
    let lookups = 0;
    h.backends.deepwiki.getCommitRef = async (repo) => {
      lookups += 1;
      expect(repo).toBe('Junjie-Zhu/IDPFold2');
      return '5315b279';
    };
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'Junjie-Zhu/IDPFold2',
      path: 'Junjie-Zhu/IDPFold2: scripts/process_training_trajs.py',
      start: 18,
      end: 31,
      backend: 'deepwiki',
    });
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'Junjie-Zhu/IDPFold2',
      path: 'src/train.py',
      start: null,
      end: null,
      backend: 'deepwiki',
    });
    expect(lookups).toBe(1);
    expect(h.ui.openUrlCalls).toEqual([
      'https://github.com/Junjie-Zhu/IDPFold2/blob/5315b279/scripts/process_training_trajs.py#L18-L31',
      'https://github.com/Junjie-Zhu/IDPFold2/blob/5315b279/src/train.py',
    ]);
  });

  it('openReference falls back to HEAD when the commit lookup fails', async () => {
    const h = makeHarness();
    h.backends.zread.getCommitRef = async () => {
      throw new Error('offline');
    };
    await h.controller.handleMessage({
      type: 'openReference',
      repo: 'a/b',
      path: 'src/a.ts',
      start: 1,
      end: 2,
      backend: 'zread',
    });
    expect(h.ui.openUrlCalls).toEqual(['https://github.com/a/b/blob/HEAD/src/a.ts#L1-L2']);
  });

  it('openUrl only forwards http(s)', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({ type: 'openUrl', url: 'javascript:alert(1)' });
    await h.controller.handleMessage({ type: 'openUrl', url: 'file:///etc/passwd' });
    await h.controller.handleMessage({ type: 'openUrl', url: 'not a url' });
    expect(h.ui.openUrlCalls).toEqual([]);
    expect(h.ui.openExternalCalls).toEqual([]);

    await h.controller.handleMessage({ type: 'openUrl', url: 'https://x.test/p' });
    await h.controller.handleMessage({ type: 'openUrl', url: 'http://x.test/p' });
    expect(h.ui.openUrlCalls).toEqual(['https://x.test/p', 'http://x.test/p']);
  });

  it('openSettings calls ui.openSettings', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({ type: 'openSettings' });
    expect(h.ui.openSettingsCalls).toBe(1);
  });
});


describe('ChatController continueInCopilot', () => {
  it('sends a bounded handoff prompt to Copilot Chat', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.store.addMessage(conv.id, { id: 'u1', role: 'user', text: 'Where is main?', createdAt: 1 });
    h.store.addMessage(conv.id, {
      id: 'a1',
      role: 'assistant',
      body: 'It is in src/main.ts.',
      references: [{ file_path: 'src/main.ts', range_start: 1, range_end: 5 }],
      status: 'done',
      createdAt: 2,
    });
    let opened = '';
    (h.ui as unknown as { openCopilotChat?: (q: string) => Promise<void> }).openCopilotChat =
      async (q: string) => {
        opened = q;
      };

    await h.controller.handleMessage({
      type: 'continueInCopilot',
      conversationId: conv.id,
      messageId: 'a1',
    });

    expect(opened).toContain('Repository: a/b');
    expect(opened).toContain('Where is main?');
    expect(opened).toContain('It is in src/main.ts.');
    expect(opened).toContain('src/main.ts:1-5');
  });

  it('posts an error when the answer is missing', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    await h.controller.handleMessage({
      type: 'continueInCopilot',
      conversationId: conv.id,
      messageId: 'nope',
    });
    expect(h.posts.at(-1)).toMatchObject({ type: 'error', messageId: null });
  });
});


describe('ChatController mix mode', () => {
  it('keeps per-target threads and sends labelled cross-repo history', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/one' });
    await h.controller.handleMessage({ type: 'setConfig', conversationId: conv.id, mixMode: true });
    expect(h.store.get(conv.id)?.mixMode).toBe(true);

    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'ans A1', thread: { queryId: 'qA', commit: 'shaA' } })),
    );
    await h.controller.handleMessage(
      send(conv.id, 'q1', { repo: 'a/one', backend: 'deepwiki', mode: 'fast' }),
    );
    const req1 = h.backends.deepwiki.calls[0].req;
    expect(req1.repo).toBe('a/one');
    expect(req1.thread).toEqual({});
    const after1 = h.store.get(conv.id)!;
    expect(after1.messages[1].role === 'assistant' && after1.messages[1].target).toEqual({
      repo: 'a/one',
      backend: 'deepwiki',
      mode: 'fast',
    });
    expect(after1.threads?.['deepwiki:a/one:fast']).toEqual({
      queryId: 'qA',
      commit: 'shaA',
    });

    h.backends.zread.nextAsk((call) =>
      call.resolve(answer({ body: 'ans B1', thread: { talkId: 'tB' } })),
    );
    await h.controller.handleMessage(
      send(conv.id, 'q2', { repo: 'b/two', backend: 'zread', mode: 'fast' }),
    );
    const req2 = h.backends.zread.calls[0].req;
    expect(req2.repo).toBe('b/two');
    expect(req2.thread).toEqual({});
    expect(req2.context).toContain('[a/one · deepwiki/fast]');
    expect(req2.context).toContain('q1');
    expect(h.store.get(conv.id)?.threads?.['zread:b/two']).toEqual({ talkId: 'tB' });

    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'ans A2', thread: { queryId: 'qA2' } })),
    );
    await h.controller.handleMessage(
      send(conv.id, 'q3', { repo: 'a/one', backend: 'deepwiki', mode: 'fast' }),
    );
    const req3 = h.backends.deepwiki.calls[1].req;
    expect(req3.repo).toBe('a/one');
    expect(req3.thread).toEqual({ queryId: 'qA', commit: 'shaA' });
    expect(req3.context).toContain('[b/two · zread/fast]');
    expect(req3.context).not.toContain('[a/one · deepwiki/fast]');
    expect(h.store.get(conv.id)?.threads?.['deepwiki:a/one:fast']?.queryId).toBe('qA2');
  });

  it('supports multi-repo turns and labels them in later history', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/one' });
    await h.controller.handleMessage({ type: 'setConfig', conversationId: conv.id, mixMode: true });

    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'ans both', thread: { queryId: 'qBoth' } })),
    );
    await h.controller.handleMessage(
      send(conv.id, 'compare', {
        repo: 'a/one',
        extraRepos: ['b/two'],
        backend: 'deepwiki',
        mode: 'fast',
      }),
    );
    const req1 = h.backends.deepwiki.calls[0].req;
    expect(req1.repo).toBe('a/one');
    expect(req1.repos).toEqual(['a/one', 'b/two']);
    const stored = h.store.get(conv.id)!;
    const assistant = stored.messages[1];
    expect(assistant.role === 'assistant' && assistant.target).toEqual({
      repo: 'a/one',
      extraRepos: ['b/two'],
      backend: 'deepwiki',
      mode: 'fast',
    });
    expect(stored.threads?.['deepwiki:a/one,b/two:fast']?.queryId).toBe('qBoth');

    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'ans c', thread: { queryId: 'qC' } })),
    );
    await h.controller.handleMessage(
      send(conv.id, 'now c', { repo: 'c/three', backend: 'deepwiki', mode: 'fast' }),
    );
    const req2 = h.backends.deepwiki.calls[1].req;
    expect(req2.context).toContain('[a/one, b/two · deepwiki/fast]');
  });

  it('rejects multi-repo turns on backends other than DeepWiki', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/one' });
    await h.controller.handleMessage({ type: 'setConfig', conversationId: conv.id, mixMode: true });
    await h.controller.handleMessage(
      send(conv.id, 'compare', {
        repo: 'a/one',
        extraRepos: ['b/two'],
        backend: 'zread',
        mode: 'fast',
      }),
    );
    expect(h.backends.zread.calls).toHaveLength(0);
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      messageId: null,
      message: expect.stringContaining('DeepWiki only'),
    });
  });

  it('seeds the thread map when Mix is enabled mid-conversation', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/one' });
    h.store.setThread(conv.id, { queryId: 'legacy' });
    await h.controller.handleMessage({ type: 'setConfig', conversationId: conv.id, mixMode: true });
    expect(h.store.get(conv.id)?.threads?.['deepwiki:a/one:fast']).toEqual({
      queryId: 'legacy',
    });
  });

  it('retries a mixed turn against its original target', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/one' });
    h.store.setConfig(conv.id, { mixMode: true, backend: 'zread', repo: 'b/two' });
    h.store.addMessage(conv.id, {
      id: 'u1',
      role: 'user',
      text: 'ask b',
      target: { repo: 'b/two', backend: 'zread', mode: 'fast' },
      createdAt: 1,
    });
    h.store.addMessage(conv.id, {
      id: 'a1',
      role: 'assistant',
      body: '',
      references: [],
      status: 'error',
      error: 'boom',
      target: { repo: 'b/two', backend: 'zread', mode: 'fast' },
      createdAt: 2,
    });
    h.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'retried', thread: {} })));
    await h.controller.handleMessage({ type: 'retry', conversationId: conv.id, messageId: 'a1' });
    expect(h.backends.zread.calls[0].req.repo).toBe('b/two');
    expect(h.backends.deepwiki.calls).toHaveLength(0);
  });
});
