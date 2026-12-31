import { describe, expect, it } from 'vitest';
import { ConversationStore, STORE_KEY } from '../src/state/store';
import type { MementoLike } from '../src/state/store';
import type { AssistantMessage, Conversation, Message } from '../src/state/types';

const makeStore = (initial?: unknown) => {
  let n = 0;
  let t = 1000;
  let saved: unknown = initial;
  const memento: MementoLike = {
    get: <T>(_k: string, d: T) => (saved === undefined ? d : saved) as T,
    update: async (_k: string, v: unknown) => {
      saved = v;
    },
  };
  return {
    store: new ConversationStore(memento, () => t, () => 'id' + ++n),
    peek: () => saved as { conversations: Conversation[]; activeId: string | null } | undefined,
    tick: () => ++t,
  };
};

const assistant = (id: string, status: AssistantMessage['status']): AssistantMessage => ({
  id,
  role: 'assistant',
  body: '',
  references: [],
  status,
  createdAt: 1,
});

describe('ConversationStore', () => {
  it('create activates a default conversation and persists', async () => {
    const { store, peek } = makeStore();
    expect(store.conversations).toEqual([]);
    expect(store.activeId).toBeNull();

    const c = store.create();
    expect(c.id).toBe('id1');
    expect(c.title).toBe('New conversation');
    expect(c.repo).toBeNull();
    expect(c.backend).toBe('deepwiki');
    expect(c.mode).toBe('fast');
    expect(c.thread).toEqual({});
    expect(c.messages).toEqual([]);
    expect(c.createdAt).toBe(1000);
    expect(c.updatedAt).toBe(1000);
    expect(store.activeId).toBe('id1');
    expect(store.getActive()).toEqual(c);
    expect(store.get('id1')).toEqual(c);

    await store.flush();
    expect(peek()).toEqual({ conversations: [c], activeId: 'id1' });

    const configured = store.create({ backend: 'zread', mode: 'deep', repo: 'a/b' });
    expect(configured.backend).toBe('zread');
    expect(configured.mode).toBe('deep');
    expect(configured.repo).toBe('a/b');
    expect(store.activeId).toBe('id2');
    await store.flush();
    expect(peek()!.conversations).toHaveLength(2);
    expect(peek()!.activeId).toBe('id2');
  });

  it('rename trims and ignores empty titles', async () => {
    const { store, peek, tick } = makeStore();
    const c = store.create();
    tick();
    store.rename(c.id, '  hi  ');
    expect(store.get(c.id)!.title).toBe('hi');
    expect(store.get(c.id)!.updatedAt).toBe(1001);

    tick();
    store.rename(c.id, '   ');
    expect(store.get(c.id)!.title).toBe('hi');
    expect(store.get(c.id)!.updatedAt).toBe(1001);

    expect(() => store.rename('missing', 'x')).not.toThrow();

    await store.flush();
    expect(peek()!.conversations[0].title).toBe('hi');
  });

  it('remove selects neighbor and updates activeId', async () => {
    const { store, peek } = makeStore();
    const c1 = store.create();
    const c2 = store.create();
    const c3 = store.create();
    expect(store.activeId).toBe(c3.id);

    store.setActive(c2.id);
    store.remove(c2.id);
    expect(store.conversations.map(c => c.id)).toEqual([c1.id, c3.id]);
    expect(store.activeId).toBe(c3.id);

    store.remove(c3.id);
    expect(store.conversations.map(c => c.id)).toEqual([c1.id]);
    expect(store.activeId).toBe(c1.id);

    store.remove(c1.id);
    expect(store.conversations).toEqual([]);
    expect(store.activeId).toBeNull();

    await store.flush();
    expect(peek()).toEqual({ conversations: [], activeId: null });

    // Removing a non-active conversation keeps the active selection.
    const d1 = store.create();
    const d2 = store.create();
    store.setActive(d2.id);
    store.remove(d1.id);
    expect(store.activeId).toBe(d2.id);
    expect(store.getActive()!.id).toBe(d2.id);

    // Unknown ids are a no-op.
    store.remove('missing');
    expect(store.conversations).toHaveLength(1);
  });

  it('titleFromQuestion collapses whitespace and truncates to 30 chars', () => {
    expect(ConversationStore.titleFromQuestion('  a\n\nb   c ')).toBe('a b c');
    expect(ConversationStore.titleFromQuestion('x'.repeat(40))).toBe('x'.repeat(30));
    expect(ConversationStore.titleFromQuestion('   ')).toBe('New conversation');
  });

  it('addMessage / updateMessage / setThread mutate and persist', async () => {
    const { store, peek, tick } = makeStore();
    const c = store.create();
    const user: Message = { id: 'm1', role: 'user', text: 'q', createdAt: 1000 };
    tick();
    store.addMessage(c.id, user);
    store.addMessage(c.id, assistant('m2', 'streaming'));
    expect(store.get(c.id)!.messages).toHaveLength(2);
    expect(store.get(c.id)!.messages[0]).toEqual(user);
    expect(store.get(c.id)!.updatedAt).toBe(1001);

    tick();
    store.updateMessage(c.id, 'm2', {
      body: 'answer',
      summary: 'summary',
      status: 'done',
      references: [{ file_path: 'a.ts', range_start: 1, range_end: 2 }],
    });
    const updated = store.get(c.id)!.messages[1] as AssistantMessage;
    expect(updated.body).toBe('answer');
    expect(updated.summary).toBe('summary');
    expect(updated.status).toBe('done');
    expect(updated.references).toEqual([{ file_path: 'a.ts', range_start: 1, range_end: 2 }]);
    expect(updated.role).toBe('assistant');
    expect(updated.createdAt).toBe(1);
    expect(store.get(c.id)!.updatedAt).toBe(1002);

    store.updateMessage(c.id, 'missing', { body: 'nope' });
    store.addMessage('missing', user);

    tick();
    store.setThread(c.id, { queryId: 'qid', talkId: 'tid' });
    expect(store.get(c.id)!.thread).toEqual({ queryId: 'qid', talkId: 'tid' });
    expect(store.get(c.id)!.updatedAt).toBe(1003);

    await store.flush();
    const saved = peek()!.conversations[0];
    expect(saved.messages[1]).toMatchObject({ id: 'm2', body: 'answer', status: 'done' });
    expect(saved.thread).toEqual({ queryId: 'qid', talkId: 'tid' });
  });

  it('setConfig updates fields and persists', async () => {
    const { store, peek, tick } = makeStore();
    const c = store.create();
    tick();
    store.setConfig(c.id, { backend: 'codewiki', mode: 'deep', repo: 'x/y' });
    expect(store.get(c.id)).toMatchObject({ backend: 'codewiki', mode: 'deep', repo: 'x/y' });
    expect(store.get(c.id)!.updatedAt).toBe(1001);

    store.setConfig(c.id, { repo: null });
    expect(store.get(c.id)!.repo).toBeNull();
    expect(store.get(c.id)!.backend).toBe('codewiki');
    expect(store.get(c.id)!.mode).toBe('deep');

    store.setConfig('missing', { repo: 'z/z' });

    await store.flush();
    expect(peek()!.conversations[0]).toMatchObject({ backend: 'codewiki', mode: 'deep', repo: null });
  });

  it('setActive updates activeId and persists', async () => {
    const { store, peek } = makeStore();
    const c1 = store.create();
    const c2 = store.create();
    store.setActive(c1.id);
    expect(store.activeId).toBe(c1.id);
    expect(store.getActive()!.id).toBe(c1.id);
    await store.flush();
    expect(peek()!.activeId).toBe(c1.id);

    store.setActive(null);
    expect(store.activeId).toBeNull();
    expect(store.getActive()).toBeNull();
    await store.flush();
    expect(peek()!.activeId).toBeNull();
  });

  it('flush awaits the latest pending write', async () => {
    let saved: { conversations: Conversation[]; activeId: string | null } | undefined;
    let writes = 0;
    const memento: MementoLike = {
      get: <T>(_k: string, d: T) => (saved === undefined ? d : saved) as T,
      update: async (_k: string, v: unknown) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        saved = v as { conversations: Conversation[]; activeId: string | null };
        writes++;
      },
    };
    let n = 0;
    const store = new ConversationStore(memento, () => 1000, () => 'id' + ++n);
    const c = store.create();
    store.rename(c.id, 'first');
    store.rename(c.id, 'second');
    await store.flush();
    await store.flush();
    expect(writes).toBeGreaterThanOrEqual(1);
    expect(saved!.conversations[0].title).toBe('second');
    expect(saved!.activeId).toBe(c.id);
  });

  it('load marks stale streaming messages as cancelled and tolerates corrupt state', () => {
    const loaded: Conversation = {
      id: 'c1',
      title: 'old',
      repo: 'a/b',
      backend: 'deepwiki',
      mode: 'fast',
      thread: { talkId: 't1' },
      messages: [assistant('a1', 'streaming'), assistant('a2', 'done'), assistant('a3', 'error')],
      createdAt: 1,
      updatedAt: 2,
    };
    const { store } = makeStore({ conversations: [loaded], activeId: 'c1' });
    const c = store.get('c1')!;
    expect(c.messages.map(m => (m as AssistantMessage).status)).toEqual(['cancelled', 'done', 'error']);
    expect(c.thread).toEqual({ talkId: 't1' });
    expect(store.activeId).toBe('c1');

    const corrupt = makeStore('not json').store;
    expect(corrupt.conversations).toEqual([]);
    expect(corrupt.activeId).toBeNull();

    const malformed = makeStore({ conversations: 'nope', activeId: 42 }).store;
    expect(malformed.conversations).toEqual([]);
    expect(malformed.activeId).toBeNull();

    const dangling = makeStore({ conversations: [loaded], activeId: 'gone' }).store;
    expect(dangling.activeId).toBeNull();
    expect(dangling.getActive()).toBeNull();
  });
});


describe('ConversationStore mix mode', () => {
  it('persists mixMode and per-target threads', async () => {
    const { store, peek } = makeStore();
    const conv = store.create({ backend: 'deepwiki', mode: 'fast', repo: 'a/b', mixMode: true });
    expect(conv.mixMode).toBe(true);
    store.setTargetThread(conv.id, 'deepwiki:a/b:fast', { queryId: 'q1', commit: 'abc' });
    expect(store.get(conv.id)?.threads?.['deepwiki:a/b:fast']).toEqual({ queryId: 'q1', commit: 'abc' });
    expect(store.get(conv.id)?.thread).toEqual({ queryId: 'q1', commit: 'abc' });
    await store.flush();

    const { store: reloaded } = makeStore(peek());
    expect(reloaded.get(conv.id)?.mixMode).toBe(true);
    expect(reloaded.get(conv.id)?.threads?.['deepwiki:a/b:fast']?.queryId).toBe('q1');
  });
});
