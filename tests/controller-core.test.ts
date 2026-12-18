import { describe, expect, it } from 'vitest';
import { ChatController } from '../src/host/controller';
import type { AttachmentProvider, ControllerConfig, HostUi } from '../src/host/controller';
import type {
  AskEvent,
  AskRequest,
  AskedAnswer,
  BackendId,
  WikiBackend,
} from '../src/backends/types';
import {
  AuthError,
  CancelledError,
  ChallengeError,
  ConnectionError,
  NotIndexedError,
  ThreadMissingError,
  TimeoutError,
} from '../src/backends/errors';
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
  readonly supportsSearch = false;
  readonly supportsThread = true;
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
        signal.addEventListener('abort', () => reject(new CancelledError('cancelled')));
      }
      const handler = this.handlers.shift();
      if (handler) handler(call);
    });
  }
}

class FakeUi implements HostUi {
  token: string | undefined = 'tok';
  logs: string[] = [];
  async inputBox(): Promise<string | undefined> {
    return undefined;
  }
  async confirm(): Promise<boolean> {
    return false;
  }
  async openExternal(): Promise<void> {}
  async openSettings(): Promise<void> {}
  async getZreadToken(): Promise<string | undefined> {
    return this.token;
  }
  async storeZreadToken(value: string): Promise<void> {
    this.token = value;
  }
  log(message: string): void {
    this.logs.push(message);
  }
}

class FakeAttachments implements AttachmentProvider {
  result: { label: string; content: string }[] = [];
  async collect(): Promise<{ label: string; content: string }[]> {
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

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const waitFor = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor timed out');
};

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

describe('ChatController core', () => {
  it('ready posts hydrate with stored state and token flag', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.store.addMessage(conv.id, { id: 'u1', role: 'user', text: 'hi', createdAt: 1 });
    await h.store.flush();

    await h.controller.handleMessage({ type: 'ready' });
    const hydrate = h.posts.at(-1);
    expect(hydrate).toMatchObject({
      type: 'hydrate',
      activeId: conv.id,
      zreadTokenSet: true,
    });
    expect(hydrate && hydrate.type === 'hydrate' ? hydrate.conversations : []).toHaveLength(1);

    h.ui.token = undefined;
    await h.controller.handleMessage({ type: 'ready' });
    expect(h.posts.at(-1)).toMatchObject({ type: 'hydrate', zreadTokenSet: false });
  });

  it('send rejects invalid repo without adding messages', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({
      type: 'send',
      conversationId: '',
      text: 'q',
      backend: 'deepwiki',
      mode: 'fast',
      repo: 'bad',
    });
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      messageId: null,
      retryable: false,
    });
    const allMessages = h.store.conversations.flatMap((c) => c.messages);
    expect(allMessages).toHaveLength(0);
    expect(h.backends.deepwiki.calls).toHaveLength(0);
  });

  it('send rejects empty text without adding messages', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    await h.controller.handleMessage(send(conv.id, '   '));
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      conversationId: conv.id,
      messageId: null,
      retryable: false,
    });
    expect(h.store.get(conv.id)!.messages).toHaveLength(0);
    expect(h.backends.deepwiki.calls).toHaveLength(0);
  });

  it('send streams chunks, stores answer and thread, clears pending attachments', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment());
    h.backends.deepwiki.nextAsk((call) => {
      call.onEvent({ type: 'chunk', text: 'Hi' });
      call.resolve(
        answer({
          body: 'Hi there',
          summary: 'sum',
          references: [{ file_path: 'src/a.ts', range_start: null, range_end: null }],
          stats: { tokens: 3 },
          thread: { queryId: 'q9' },
        }),
      );
    });

    await h.controller.handleMessage(
      send(conv.id, 'What is X?', { repo: 'https://github.com/a/b.git' }),
    );

    const messageAdded = h.posts.filter((p) => p.type === 'messageAdded');
    expect(messageAdded).toHaveLength(2);
    expect(messageAdded[0]).toMatchObject({
      conversationId: conv.id,
      message: {
        role: 'user',
        text: 'What is X?',
        attachments: [{ kind: 'currentFile', label: 'src/a.ts', content: 'const x = 1;' }],
      },
    });
    expect(messageAdded[1]).toMatchObject({
      conversationId: conv.id,
      message: { role: 'assistant', status: 'streaming', body: '', references: [] },
    });
    expect(h.posts).toContainEqual({
      type: 'stream',
      conversationId: conv.id,
      messageId: (messageAdded[1] as Extract<HostToWebview, { type: 'messageAdded' }>).message.id,
      event: { type: 'chunk', text: 'Hi' },
    });
    expect(h.posts).toContainEqual(
      expect.objectContaining({
        type: 'answer',
        conversationId: conv.id,
        answer: expect.objectContaining({ body: 'Hi there', thread: { queryId: 'q9' } }),
      }),
    );
    expect(h.posts.at(-1)).toEqual({ type: 'attachments', items: [] });

    const stored = h.store.get(conv.id)!;
    expect(stored.title).toBe(ConversationStore.titleFromQuestion('What is X?'));
    expect(stored.thread).toEqual({ queryId: 'q9' });
    expect(stored.messages).toHaveLength(2);
    expect(stored.messages[1]).toMatchObject({
      role: 'assistant',
      status: 'done',
      body: 'Hi there',
      summary: 'sum',
      references: [{ file_path: 'src/a.ts', range_start: null, range_end: null }],
      stats: { tokens: 3 },
    });
    expect(h.posts.some((p) => p.type === 'conversationUpsert')).toBe(true);
    expect(h.controller.pendingAttachments).toHaveLength(0);

    const req = h.backends.deepwiki.calls[0].req;
    expect(req).toMatchObject({
      repo: 'a/b',
      question: 'What is X?',
      mode: 'fast',
      history: [],
      thread: {},
      lang: 'zh',
      model: 'model-x',
      token: 'tok',
    });
    expect(req.context).toContain('## Project context');
    expect(req.context).toContain('### File: src/a.ts');
  });

  it('send builds request with prior done history and skips non-done pairs', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'zread', mode: 'deep', repo: 'a/b' });
    h.store.addMessage(conv.id, { id: 'u0', role: 'user', text: 'first q', createdAt: 1 });
    h.store.addMessage(conv.id, {
      id: 'a0',
      role: 'assistant',
      body: 'first a',
      references: [],
      status: 'done',
      createdAt: 2,
    });
    h.store.addMessage(conv.id, {
      id: 'a1',
      role: 'assistant',
      body: 'error a',
      references: [],
      status: 'error',
      error: 'boom',
      createdAt: 3,
    });
    h.controller.pendingAttachments.push(
      attachment({ id: 'p1', kind: 'tree', label: 'tree', content: 'src/\n' }),
    );
    h.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'second a' })));

    await h.controller.handleMessage(
      send(conv.id, 'second q', { backend: 'zread', mode: 'deep' }),
    );

    const req = h.backends.zread.calls[0].req;
    expect(req.history).toEqual([{ question: 'first q', answer: 'first a' }]);
    expect(req.context).toContain('### Directory tree');
    expect(req).toMatchObject({
      repo: 'a/b',
      question: 'second q',
      mode: 'deep',
      lang: 'zh',
      model: 'model-x',
      token: 'tok',
    });
  });

  it('send aborts previous in-flight request in same conversation', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.backends.deepwiki.nextAsk(() => {});
    h.backends.deepwiki.nextAsk((call) => call.resolve(answer({ body: 'second', thread: { queryId: 'q2' } })));

    const p1 = h.controller.handleMessage(send(conv.id, 'first'));
    await waitFor(() => h.backends.deepwiki.calls.length === 1);
    const call1 = h.backends.deepwiki.calls[0];
    const msg1 = h.store.get(conv.id)!.messages[1].id;

    const p2 = h.controller.handleMessage(send(conv.id, 'second'));
    await waitFor(() => h.backends.deepwiki.calls.length === 2);
    expect(call1.signal.aborted).toBe(true);
    expect(h.backends.deepwiki.calls[1].signal.aborted).toBe(false);

    await Promise.all([p1, p2]);
    expect(h.backends.deepwiki.calls).toHaveLength(2);

    const cancelled = h.posts.filter((p) => p.type === 'cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ conversationId: conv.id, messageId: msg1 });

    const messages = h.store.get(conv.id)!.messages;
    expect(messages.find((m) => m.id === msg1)).toMatchObject({ status: 'cancelled' });
    const lastAssistant = messages.filter((m) => m.role === 'assistant').at(-1)!;
    expect(lastAssistant).toMatchObject({ status: 'done', body: 'second' });
    expect(h.store.get(conv.id)!.thread).toEqual({ queryId: 'q2' });
  });

  it('cancel marks message cancelled and posts cancelled once', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment());
    h.backends.deepwiki.nextAsk(() => {});

    const p = h.controller.handleMessage(send(conv.id, 'q'));
    await waitFor(() => h.backends.deepwiki.calls.length === 1);
    const assistantId = h.store.get(conv.id)!.messages[1].id;

    await h.controller.handleMessage({ type: 'cancel', conversationId: conv.id });
    await p;
    await h.controller.handleMessage({ type: 'cancel', conversationId: conv.id });
    await flush();

    const cancelled = h.posts.filter((pMsg) => pMsg.type === 'cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ conversationId: conv.id, messageId: assistantId });
    expect(h.store.get(conv.id)!.messages[1]).toMatchObject({ status: 'cancelled' });
    expect(h.controller.pendingAttachments).toHaveLength(1);
    expect(h.posts.some((pMsg) => pMsg.type === 'attachments')).toBe(false);
  });

  it('ThreadMissingError resets thread and retries once with banner', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.store.setThread(conv.id, { queryId: 'old' });
    h.backends.deepwiki.nextAsk((call) => call.reject(new ThreadMissingError('missing')));
    h.backends.deepwiki.nextAsk((call) =>
      call.resolve(answer({ body: 'ok', thread: { queryId: 'new' } })),
    );

    await h.controller.handleMessage(send(conv.id, 'q'));

    expect(h.backends.deepwiki.calls).toHaveLength(2);
    expect(h.backends.deepwiki.calls[0].req.thread).toEqual({ queryId: 'old' });
    expect(h.backends.deepwiki.calls[1].req.thread).toEqual({});
    expect(h.store.get(conv.id)!.thread).toEqual({ queryId: 'new' });
    const expectedBody = '> Started a new thread\n\nok';
    expect(h.store.get(conv.id)!.messages[1]).toMatchObject({
      status: 'done',
      body: expectedBody,
    });
    const answerPost = h.posts.find((p) => p.type === 'answer');
    expect(answerPost).toMatchObject({ answer: { body: expectedBody } });
    expect(h.posts.some((p) => p.type === 'error')).toBe(false);
  });

  it('ThreadMissingError with empty thread does not retry', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.backends.deepwiki.nextAsk((call) => call.reject(new ThreadMissingError('missing')));

    await h.controller.handleMessage(send(conv.id, 'q'));

    expect(h.backends.deepwiki.calls).toHaveLength(1);
    expect(h.store.get(conv.id)!.messages[1]).toMatchObject({
      status: 'error',
      error: 'missing',
      retryable: true,
    });
    expect(h.posts.some((p) => p.type === 'error')).toBe(true);
  });

  it('errors map retryable flag and localized UI messages', async () => {
    const cases = [
      {
        name: 'AuthError',
        error: new AuthError('auth'),
        message: 'Zread requires a login token: click to set it',
        retryable: false,
      },
      {
        name: 'NotIndexedError deepwiki',
        error: new NotIndexedError('not indexed'),
        message: 'This repository is not indexed on DeepWiki yet',
        retryable: false,
      },
      {
        name: 'NotIndexedError zread',
        error: new NotIndexedError('not indexed'),
        backend: 'zread' as const,
        message: 'This repository is not indexed on Zread',
        retryable: false,
      },
      {
        name: 'NotIndexedError codewiki',
        error: new NotIndexedError('not indexed'),
        backend: 'codewiki' as const,
        message: 'This repository is not indexed yet',
        retryable: false,
      },
      {
        name: 'ChallengeError zread',
        error: new ChallengeError('challenge'),
        backend: 'zread' as const,
        message: 'Zread returned a Cloudflare challenge, try again later',
        retryable: true,
      },
      {
        name: 'ChallengeError deepwiki',
        error: new ChallengeError('challenge'),
        message: 'Site returned a Cloudflare challenge, try again later',
        retryable: true,
      },
      {
        name: 'TimeoutError',
        error: new TimeoutError('timeout'),
        message: 'Request timed out — switch Deep/Fast or retry',
        retryable: true,
      },
      {
        name: 'ConnectionError keeps message',
        error: new ConnectionError('conn'),
        message: 'conn',
        retryable: true,
      },
    ];

    for (const testCase of cases) {
      const h = makeHarness();
      const backend = testCase.backend ?? 'deepwiki';
      const conv = h.store.create({ backend, mode: 'fast', repo: 'a/b' });
      h.controller.pendingAttachments.push(attachment());
      h.backends[backend].nextAsk((call) => call.reject(testCase.error));

      await h.controller.handleMessage(send(conv.id, 'q', { backend }));

      const assistant = h.store.get(conv.id)!.messages[1];
      expect(assistant, testCase.name).toMatchObject({
        status: 'error',
        error: testCase.message,
        retryable: testCase.retryable,
      });
      expect(h.posts.at(-1), testCase.name).toMatchObject({
        type: 'error',
        conversationId: conv.id,
        messageId: assistant.id,
        message: testCase.message,
        retryable: testCase.retryable,
      });
      expect(h.controller.pendingAttachments, testCase.name).toHaveLength(1);
    }
  });

  it('send posts activeChanged when it creates a new conversation', async () => {
    const h = makeHarness();
    h.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'ok' })));

    await h.controller.handleMessage(
      send('', 'What is X?', { backend: 'zread', mode: 'deep', repo: 'facebook/react' }),
    );

    const created = h.store.conversations[0];
    expect(created).toMatchObject({ backend: 'zread', mode: 'deep', repo: 'facebook/react' });
    expect(h.posts).toContainEqual({ type: 'conversationUpsert', conversation: expect.objectContaining({ id: created.id }) });
    expect(h.posts).toContainEqual({ type: 'activeChanged', activeId: created.id });
    const upsertIndex = h.posts.findIndex((p) => p.type === 'conversationUpsert');
    const activeIndex = h.posts.findIndex((p) => p.type === 'activeChanged');
    expect(activeIndex).toBeGreaterThan(upsertIndex);

    // A send that switches config on a non-empty conversation keeps the
    // conversation (carrying history over) and resets the old thread.
    const second = makeHarness();
    const nonEmpty = second.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    second.store.setThread(nonEmpty.id, { queryId: 'old' });
    second.store.addMessage(nonEmpty.id, { id: 'u1', role: 'user', text: 'old', createdAt: 1 });
    second.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'ok' })));
    await second.controller.handleMessage(
      send(nonEmpty.id, 'new q', { backend: 'zread', mode: 'deep', repo: 'x/y' }),
    );
    const active = second.store.getActive()!;
    expect(active.id).toBe(nonEmpty.id);
    expect(active).toMatchObject({ backend: 'zread', mode: 'deep', repo: 'x/y', thread: {} });
    expect(active.messages[0]).toMatchObject({ id: 'u1' });
  });

  it('accumulates streamed reasoning into the stored message on done, error and cancel', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'zread', mode: 'fast', repo: 'a/b' });
    h.backends.zread.nextAsk((call) => {
      call.onEvent({ type: 'reasoning', text: 'think ' });
      call.onEvent({ type: 'reasoning', text: 'more' });
      call.onEvent({ type: 'chunk', text: 'answer' });
      call.resolve(answer({ body: 'answer', thread: { talkId: 't1', parentMessageId: 'p1' } }));
    });

    await h.controller.handleMessage(send(conv.id, 'q', { backend: 'zread' }));
    expect(h.store.get(conv.id)!.messages[1]).toMatchObject({
      role: 'assistant',
      status: 'done',
      body: 'answer',
      reasoning: 'think more',
    });

    const errHarness = makeHarness();
    const errConv = errHarness.store.create({ backend: 'zread', mode: 'fast', repo: 'a/b' });
    errHarness.backends.zread.nextAsk((call) => {
      call.onEvent({ type: 'reasoning', text: 'partial ' });
      call.reject(new ConnectionError('conn down'));
    });
    await errHarness.controller.handleMessage(
      send(errConv.id, 'q', { backend: 'zread' }),
    );
    expect(errHarness.store.get(errConv.id)!.messages[1]).toMatchObject({
      status: 'error',
      error: 'conn down',
      retryable: true,
      reasoning: 'partial ',
    });

    const cancelHarness = makeHarness();
    const cancelConv = cancelHarness.store.create({ backend: 'zread', mode: 'fast', repo: 'a/b' });
    cancelHarness.backends.zread.nextAsk((call) => {
      call.onEvent({ type: 'reasoning', text: 'before cancel' });
    });
    const pending = cancelHarness.controller.handleMessage(
      send(cancelConv.id, 'q', { backend: 'zread' }),
    );
    await waitFor(() => cancelHarness.backends.zread.calls.length === 1);
    await cancelHarness.controller.handleMessage({ type: 'cancel', conversationId: cancelConv.id });
    await pending;
    expect(cancelHarness.store.get(cancelConv.id)!.messages[1]).toMatchObject({
      status: 'cancelled',
      reasoning: 'before cancel',
    });
  });

  it('send only removes attachments included in the successful send', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment({ id: 'sent1', label: 'src/a.ts' }));
    h.backends.deepwiki.nextAsk((call) => {
      // User stages another attachment while the answer is streaming.
      void h.controller
        .handleMessage({ type: 'attach', kind: 'tree' })
        .then(() => call.resolve(answer({ body: 'ok' })));
    });
    h.attachments.result = [{ label: 'tree', content: 'src/\n' }];

    await h.controller.handleMessage(send(conv.id, 'q'));

    expect(h.controller.pendingAttachments).toHaveLength(1);
    expect(h.controller.pendingAttachments[0].label).toBe('tree');
    const lastAttachments = [...h.posts].reverse().find((p) => p.type === 'attachments');
    expect(lastAttachments).toMatchObject({
      type: 'attachments',
      items: [expect.objectContaining({ label: 'tree' })],
    });

    // A subsequent send consumes the remaining attachment.
    h.posts.length = 0;
    h.backends.deepwiki.nextAsk((call) => call.resolve(answer({ body: 'ok2' })));
    await h.controller.handleMessage(send(conv.id, 'q2'));
    expect(h.controller.pendingAttachments).toHaveLength(0);
    expect(h.posts.at(-1)).toEqual({ type: 'attachments', items: [] });
  });

  it('deleteConversation aborts an in-flight ask for that conversation', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.backends.deepwiki.nextAsk(() => {});

    const pending = h.controller.handleMessage(send(conv.id, 'q'));
    await waitFor(() => h.backends.deepwiki.calls.length === 1);
    const call = h.backends.deepwiki.calls[0];
    expect(call.signal.aborted).toBe(false);

    await h.controller.handleMessage({ type: 'deleteConversation', id: conv.id });
    expect(call.signal.aborted).toBe(true);
    expect(h.store.get(conv.id)).toBeUndefined();
    await pending;
  });

  it('rejects invalid backend/mode values at the message boundary', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({
      type: 'send',
      conversationId: '',
      text: 'q',
      backend: 'bogus' as BackendId,
      mode: 'fast',
      repo: 'a/b',
    });
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      messageId: null,
      message: 'Invalid backend',
      retryable: false,
    });
    expect(h.store.conversations).toHaveLength(0);
    expect(h.backends.deepwiki.calls).toHaveLength(0);

    await h.controller.handleMessage({
      type: 'send',
      conversationId: '',
      text: 'q',
      backend: 'deepwiki',
      mode: 'turbo' as never,
      repo: 'a/b',
    });
    expect(h.posts.at(-1)).toMatchObject({
      type: 'error',
      messageId: null,
      message: 'Invalid mode',
      retryable: false,
    });
    expect(h.store.conversations).toHaveLength(0);

    const valid = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'setConfig',
      conversationId: valid.id,
      backend: 'bogus' as BackendId,
    });
    expect(h.posts.at(-1)).toMatchObject({ type: 'error', message: 'Invalid backend' });
    expect(h.store.get(valid.id)).toMatchObject({ backend: 'deepwiki' });
    await h.controller.handleMessage({
      type: 'setConfig',
      conversationId: valid.id,
      mode: 'turbo' as never,
    });
    expect(h.posts.at(-1)).toMatchObject({ type: 'error', message: 'Invalid mode' });
    expect(h.store.get(valid.id)).toMatchObject({ mode: 'fast' });

    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'newConversation',
      backend: 'bogus' as BackendId,
      mode: 'fast',
    });
    expect(h.posts.at(-1)).toMatchObject({ type: 'error', message: 'Invalid backend' });
    expect(h.store.conversations).toHaveLength(1);
    await h.controller.handleMessage({
      type: 'newConversation',
      backend: 'deepwiki',
      mode: 'turbo' as never,
    });
    expect(h.posts.at(-1)).toMatchObject({ type: 'error', message: 'Invalid mode' });
    expect(h.store.conversations).toHaveLength(1);

    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'searchRepos',
      requestId: 'r1',
      backend: 'bogus' as BackendId,
      query: 'react',
    });
    expect(h.posts.at(-1)).toEqual({
      type: 'searchResults',
      requestId: 'r1',
      hits: [],
      note: 'Invalid backend',
    });
  });

  it('setConfig updates conversation in place and carries message history', async () => {
    const h = makeHarness();
    const conv = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.store.setThread(conv.id, { queryId: 'old' });
    h.store.addMessage(conv.id, { id: 'u1', role: 'user', text: 'previous', createdAt: 1 });

    await h.controller.handleMessage({
      type: 'setConfig',
      conversationId: conv.id,
      mode: 'deep',
      repo: 'https://github.com/x/y',
    });

    expect(h.store.conversations).toHaveLength(1);
    const updated = h.store.get(conv.id)!;
    expect(updated).toMatchObject({ backend: 'deepwiki', mode: 'deep', repo: 'x/y', thread: {} });
    expect(updated.messages).toHaveLength(1);
    expect(h.posts).toContainEqual({
      type: 'conversationUpsert',
      conversation: expect.objectContaining({ id: conv.id, mode: 'deep', repo: 'x/y' }),
    });
    expect(h.posts.some((p) => p.type === 'activeChanged')).toBe(false);

    const emptyHarness = makeHarness();
    const empty = emptyHarness.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    await emptyHarness.controller.handleMessage({
      type: 'setConfig',
      conversationId: empty.id,
      backend: 'zread',
      mode: 'deep',
    });
    expect(emptyHarness.store.conversations).toHaveLength(1);
    expect(emptyHarness.store.get(empty.id)).toMatchObject({
      backend: 'zread',
      mode: 'deep',
      repo: 'a/b',
    });
    expect(emptyHarness.posts.filter((p) => p.type === 'conversationUpsert')).toHaveLength(1);
    expect(emptyHarness.posts.filter((p) => p.type === 'activeChanged')).toHaveLength(0);
    expect(emptyHarness.posts.at(-1)).toMatchObject({
      type: 'conversationUpsert',
      conversation: { id: empty.id, backend: 'zread', mode: 'deep' },
    });

    await emptyHarness.controller.handleMessage({
      type: 'setConfig',
      conversationId: empty.id,
      repo: 'bad',
    });
    expect(emptyHarness.posts.at(-1)).toMatchObject({
      type: 'error',
      conversationId: empty.id,
      messageId: null,
      retryable: false,
    });
  });

  it('send updates config in place and carries earlier history to the new backend', async () => {
    const h = makeHarness();
    const empty = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'ok' })));
    await h.controller.handleMessage(
      send(empty.id, 'q', { backend: 'zread', mode: 'deep', repo: 'x/y' }),
    );
    expect(h.store.conversations).toHaveLength(1);
    expect(h.store.get(empty.id)).toMatchObject({ backend: 'zread', mode: 'deep', repo: 'x/y' });

    const second = makeHarness();
    const nonEmpty = second.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    second.store.addMessage(nonEmpty.id, { id: 'u1', role: 'user', text: 'old', createdAt: 1 });
    second.store.addMessage(nonEmpty.id, {
      id: 'a1', role: 'assistant', body: 'old answer', references: [],
      status: 'done', createdAt: 2,
    });
    second.store.setThread(nonEmpty.id, { queryId: 'q-old' });
    second.backends.zread.nextAsk((call) => call.resolve(answer({ body: 'ok' })));
    await second.controller.handleMessage(
      send(nonEmpty.id, 'q', { backend: 'zread', mode: 'deep', repo: 'x/y' }),
    );
    expect(second.store.conversations).toHaveLength(1);
    const active = second.store.getActive()!;
    expect(active.id).toBe(nonEmpty.id);
    expect(active).toMatchObject({ backend: 'zread', mode: 'deep', repo: 'x/y', thread: {} });
    expect(active.messages).toHaveLength(4); // old user+assistant preserved, new turn added
    const call = second.backends.zread.calls[0];
    expect(call.req.history).toEqual([{ question: 'old', answer: 'old answer' }]);
    expect(call.req.thread).toEqual({});
    expect(second.posts).toContainEqual({
      type: 'conversationUpsert',
      conversation: expect.objectContaining({ id: active.id, backend: 'zread', mode: 'deep' }),
    });
  });

  it('new/select/rename/delete conversation post expected events', async () => {
    const h = makeHarness();
    await h.controller.handleMessage({
      type: 'newConversation',
      backend: 'zread',
      mode: 'deep',
      repo: 'x/y',
    });
    const created = h.store.getActive()!;
    expect(created).toMatchObject({
      backend: 'zread',
      mode: 'deep',
      repo: 'x/y',
      title: 'New conversation',
    });
    expect(h.posts).toContainEqual({
      type: 'conversationUpsert',
      conversation: expect.objectContaining({ id: created.id, title: 'New conversation' }),
    });
    expect(h.posts).toContainEqual({ type: 'activeChanged', activeId: created.id });
    expect(h.posts.at(-1)).toEqual({ type: 'attachments', items: [] });

    const first = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b' });
    h.controller.pendingAttachments.push(attachment());
    h.posts.length = 0;
    await h.controller.handleMessage({ type: 'selectConversation', id: first.id });
    expect(h.store.activeId).toBe(first.id);
    expect(h.posts).toContainEqual({ type: 'activeChanged', activeId: first.id });
    expect(h.posts.some((p) => p.type === 'attachments')).toBe(false);
    expect(h.controller.pendingAttachments).toHaveLength(1);

    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'renameConversation',
      id: first.id,
      title: '  My Title  ',
    });
    expect(h.store.get(first.id)!.title).toBe('My Title');
    expect(h.posts).toEqual([
      {
        type: 'conversationUpsert',
        conversation: expect.objectContaining({ id: first.id, title: 'My Title' }),
      },
    ]);
    h.posts.length = 0;
    await h.controller.handleMessage({
      type: 'renameConversation',
      id: first.id,
      title: 'My Title',
    });
    expect(h.posts).toHaveLength(0);

    const second = h.store.create({ backend: 'deepwiki', mode: 'fast', repo: 'c/d' });
    h.store.setActive(second.id);
    h.posts.length = 0;
    await h.controller.handleMessage({ type: 'deleteConversation', id: second.id });
    expect(h.store.get(second.id)).toBeUndefined();
    expect(h.store.activeId).toBe(first.id);
    expect(h.posts).toContainEqual({
      type: 'conversationDeleted',
      id: second.id,
      activeId: first.id,
    });
    expect(h.posts.some((p) => p.type === 'attachments')).toBe(false);
    expect(h.controller.pendingAttachments).toHaveLength(1);
  });
});
