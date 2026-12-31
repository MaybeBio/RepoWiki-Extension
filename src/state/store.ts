import type { BackendId, DeepWikiMode, ThreadState } from '../backends/types';
import type { AssistantMessage, Conversation, Message } from './types';

export const STORE_KEY = 'repowiki.conversations.v1';

export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

interface PersistedState {
  conversations: Conversation[];
  activeId: string | null;
}

const DEFAULT_TITLE = 'New conversation';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBackendId(value: unknown): value is BackendId {
  return value === 'deepwiki' || value === 'codewiki' || value === 'zread';
}

function isDeepWikiMode(value: unknown): value is DeepWikiMode {
  return value === 'fast' || value === 'deep' || value === 'codemap';
}

function normalizeMessage(raw: unknown): Message | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  if (raw.role !== 'user' && raw.role !== 'assistant') return null;
  const message = { ...raw } as Record<string, unknown>;
  if (raw.role === 'assistant' && raw.status === 'streaming') {
    message.status = 'cancelled';
  }
  return message as unknown as Message;
}

function normalizeConversation(raw: unknown): Conversation | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !Array.isArray(raw.messages)) return null;
  const messages: Message[] = [];
  for (const rawMessage of raw.messages) {
    const message = normalizeMessage(rawMessage);
    if (message) messages.push(message);
  }
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : 0;
  let threads: Record<string, ThreadState> | undefined;
  if (isRecord(raw.threads)) {
    threads = {};
    for (const [key, value] of Object.entries(raw.threads)) {
      if (isRecord(value)) threads[key] = { ...value } as ThreadState;
    }
  }
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : DEFAULT_TITLE,
    repo: typeof raw.repo === 'string' ? raw.repo : null,
    backend: isBackendId(raw.backend) ? raw.backend : 'deepwiki',
    mode: isDeepWikiMode(raw.mode) ? raw.mode : 'fast',
    thread: isRecord(raw.thread) ? ({ ...raw.thread } as ThreadState) : {},
    messages,
    createdAt,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : createdAt,
    ...(raw.mixMode === true ? { mixMode: true } : {}),
    ...(threads !== undefined ? { threads } : {}),
  };
}

function loadState(raw: unknown): PersistedState {
  if (!isRecord(raw) || !Array.isArray(raw.conversations)) {
    return { conversations: [], activeId: null };
  }
  const conversations: Conversation[] = [];
  for (const rawConversation of raw.conversations) {
    const conversation = normalizeConversation(rawConversation);
    if (conversation) conversations.push(conversation);
  }
  const activeId =
    typeof raw.activeId === 'string' && conversations.some(c => c.id === raw.activeId)
      ? raw.activeId
      : null;
  return { conversations, activeId };
}

function cloneConversations(conversations: Conversation[]): Conversation[] {
  return structuredClone(conversations);
}

export class ConversationStore {
  private state: PersistedState;
  private pendingWrite: Promise<void> = Promise.resolve();
  private latestWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly memento: MementoLike,
    private readonly now: () => number = () => Date.now(),
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {
    this.state = loadState(memento.get<unknown>(STORE_KEY, undefined));
  }

  get conversations(): Conversation[] {
    return [...this.state.conversations];
  }

  get activeId(): string | null {
    return this.state.activeId;
  }

  getActive(): Conversation | null {
    if (this.state.activeId === null) return null;
    return this.get(this.state.activeId) ?? null;
  }

  get(id: string): Conversation | undefined {
    return this.state.conversations.find(c => c.id === id);
  }

  create(init?: { backend?: BackendId; mode?: DeepWikiMode; repo?: string | null; mixMode?: boolean }): Conversation {
    const timestamp = this.now();
    const conversation: Conversation = {
      id: this.newId(),
      title: DEFAULT_TITLE,
      repo: init?.repo ?? null,
      backend: init?.backend ?? 'deepwiki',
      mode: init?.mode ?? 'fast',
      thread: {},
      messages: [],
      createdAt: timestamp,
      updatedAt: timestamp,
      ...(init?.mixMode ? { mixMode: true } : {}),
    };
    this.state.conversations.push(conversation);
    this.state.activeId = conversation.id;
    this.persist();
    return conversation;
  }

  setActive(id: string | null): void {
    this.state.activeId = id;
    this.persist();
  }

  rename(id: string, title: string): void {
    const trimmed = title.trim();
    if (!trimmed) return;
    const conversation = this.get(id);
    if (!conversation) return;
    conversation.title = trimmed;
    conversation.updatedAt = this.now();
    this.persist();
  }

  remove(id: string): void {
    const index = this.state.conversations.findIndex(c => c.id === id);
    if (index === -1) return;
    this.state.conversations.splice(index, 1);
    if (this.state.activeId === id) {
      const next = this.state.conversations[index] ?? this.state.conversations[index - 1] ?? null;
      this.state.activeId = next ? next.id : null;
    }
    this.persist();
  }

  setConfig(id: string, cfg: {
    backend?: BackendId;
    mode?: DeepWikiMode;
    repo?: string | null;
    mixMode?: boolean;
    threads?: Record<string, ThreadState>;
  }): void {
    const conversation = this.get(id);
    if (!conversation) return;
    if (cfg.backend !== undefined) conversation.backend = cfg.backend;
    if (cfg.mode !== undefined) conversation.mode = cfg.mode;
    if (cfg.repo !== undefined) conversation.repo = cfg.repo;
    if (cfg.mixMode !== undefined) {
      if (cfg.mixMode) conversation.mixMode = true;
      else delete conversation.mixMode;
    }
    if (cfg.threads !== undefined) conversation.threads = cfg.threads;
    conversation.updatedAt = this.now();
    this.persist();
  }

  addMessage(conversationId: string, message: Message): void {
    const conversation = this.get(conversationId);
    if (!conversation) return;
    conversation.messages.push(message);
    conversation.updatedAt = this.now();
    this.persist();
  }

  updateMessage(conversationId: string, messageId: string, patch: Partial<AssistantMessage>): void {
    const conversation = this.get(conversationId);
    if (!conversation) return;
    const message = conversation.messages.find(m => m.id === messageId);
    if (!message) return;
    const { id: _ignoredId, ...rest } = patch;
    Object.assign(message, rest);
    conversation.updatedAt = this.now();
    this.persist();
  }

  setThread(id: string, thread: ThreadState): void {
    const conversation = this.get(id);
    if (!conversation) return;
    conversation.thread = thread;
    conversation.updatedAt = this.now();
    this.persist();
  }

  setTargetThread(id: string, key: string, thread: ThreadState): void {
    const conversation = this.get(id);
    if (!conversation) return;
    const threads = { ...(conversation.threads ?? {}) };
    threads[key] = thread;
    conversation.threads = threads;
    // Keep the top-level thread mirroring the most recent turn for legacy paths.
    conversation.thread = thread;
    conversation.updatedAt = this.now();
    this.persist();
  }

  flush(): Promise<void> {
    return this.latestWrite;
  }

  static titleFromQuestion(question: string): string {
    const collapsed = question.replace(/\s+/g, ' ').trim();
    return collapsed ? collapsed.slice(0, 30) : DEFAULT_TITLE;
  }

  private persist(): void {
    const snapshot: PersistedState = {
      conversations: cloneConversations(this.state.conversations),
      activeId: this.state.activeId,
    };
    const write = this.pendingWrite.then(() => this.memento.update(STORE_KEY, snapshot));
    this.pendingWrite = write.catch(() => undefined);
    this.latestWrite = write;
  }
}
