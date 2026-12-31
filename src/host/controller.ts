import type {
  AskEvent,
  AskRequest,
  AskedAnswer,
  BackendId,
  DeepWikiMode,
  HistoryTurn,
  ThreadState,
  WikiBackend,
} from '../backends/types';
import {
  AuthError,
  CancelledError,
  ChallengeError,
  InvalidRepoError,
  NotIndexedError,
  ThreadMissingError,
  TimeoutError,
} from '../backends/errors';
import { normalizeRepo } from '../backends/repo';
import { formatHistory } from '../backends/prompt';
import { applyLimits, buildContextBlock } from '../attachments/format';
import { buildCopilotHandoff, type HandoffLimits } from '../util/handoff';
import { AttachmentError } from '../attachments/types';
import type {
  AttachmentDescriptor,
  AttachmentKind,
  CollectedAttachment,
  PendingAttachment,
} from '../attachments/types';
import type { HostToWebview, WebviewToHost } from '../protocol/messages';
import { ConversationStore } from '../state/store';
import type {
  AssistantMessage,
  Conversation,
  Message,
  StoredAttachment,
  TurnTarget,
  UserMessage,
} from '../state/types';

export interface HostUi {
  inputBox(opts: {
    prompt: string;
    placeHolder?: string;
    value?: string;
    password?: boolean;
  }): Promise<string | undefined>;
  confirm(message: string, confirmLabel: string): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  openUrl?(url: string): Promise<void>;
  openCopilotChat?(query: string): Promise<void>;
  openSettings(): Promise<void>;
  getZreadToken(): Promise<string | undefined>;
  storeZreadToken(value: string): Promise<void>;
  log(message: string): void;
}

export interface AttachmentProvider {
  collect(kind: AttachmentKind): Promise<CollectedAttachment[]>;
  listFiles?(): Promise<string[]>;
  collectPaths?(paths: string[]): Promise<CollectedAttachment[]>;
}

export interface ControllerConfig {
  getZreadModel(): string;
  getZreadLang(): string;
  getDefaultBackend?(): BackendId;
  getDefaultMode?(): DeepWikiMode;
  getTimeoutMs?(backend: BackendId, mode: DeepWikiMode): number;
  getHistoryLimits?(): { maxTurns?: number; maxChars?: number };
  getHandoffLimits?(): HandoffLimits;
  getAttachmentLimits?(): { maxChars?: number; totalChars?: number };
}

export interface ControllerDeps {
  store: ConversationStore;
  backends: Record<BackendId, WikiBackend>;
  attachments: AttachmentProvider;
  ui: HostUi;
  config: ControllerConfig;
  post: (msg: HostToWebview) => void;
  newId?: () => string;
}

interface InFlight {
  abort: AbortController;
  messageId: string;
  conversationId: string;
  settled: boolean;
  reasoning: string;
}

const DEFAULT_TITLE = 'New conversation';
const NEW_THREAD_BANNER = '> Started a new thread\n\n';
const INVALID_BACKEND_MESSAGE = 'Invalid backend';
const INVALID_MODE_MESSAGE = 'Invalid mode';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isBackendId(value: unknown): value is BackendId {
  return value === 'deepwiki' || value === 'codewiki' || value === 'zread';
}

function isDeepWikiMode(value: unknown): value is DeepWikiMode {
  return value === 'fast' || value === 'deep' || value === 'codemap';
}

function encodeRepoSegments(repo: string): string {
  return repo.split('/').map(encodeURIComponent).join('/');
}

function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** DeepWiki sometimes prefixes reference paths with "Repo owner/name: ". */
function cleanReferencePath(path: string): string {
  const stripped = path.includes(': ') ? path.split(': ').slice(1).join(': ') : path;
  return stripped.replace(/^\/+/, '');
}

/**
 * Pair each user message with the last completed assistant message before the
 * next user message (skipping errored/cancelled/streaming placeholders, e.g.
 * a failed attempt followed by a successful retry).
 */
function collectHistory(
  messages: Message[],
  opts?: { withTargets?: boolean; fallbackTarget?: TurnTarget },
): HistoryTurn[] {
  const history: HistoryTurn[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    let answer: AssistantMessage | undefined;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (next.role === 'user') break;
      if (next.status === 'done') answer = next;
    }
    if (answer) {
      const turn: HistoryTurn = { question: message.text, answer: answer.body };
      if (opts?.withTargets) {
        const target = answer.target ?? message.target ?? opts.fallbackTarget;
        if (target) {
          turn.repo = target.repo;
          if (target.extraRepos && target.extraRepos.length > 0) {
            turn.extraRepos = [...target.extraRepos];
          }
          turn.backend = target.backend;
          turn.mode = target.mode;
        }
      }
      history.push(turn);
    }
  }
  return history;
}

function targetRepos(target: TurnTarget): string[] {
  const all = [target.repo, ...(target.extraRepos ?? [])];
  return all.filter((repo, index) => repo.length > 0 && all.indexOf(repo) === index);
}

function targetKey(target: TurnTarget): string {
  const repos = targetRepos(target).join(',');
  // Only DeepWiki's mode changes the server-side thread type.
  return target.backend === 'deepwiki'
    ? `${target.backend}:${repos}:${target.mode}`
    : `${target.backend}:${repos}`;
}

function mapAskError(err: unknown, backendId: BackendId): { message: string; retryable: boolean } {
  if (err instanceof AuthError) {
    return { message: 'Zread requires a login token: click to set it', retryable: false };
  }
  if (err instanceof NotIndexedError) {
    const message =
      backendId === 'zread'
        ? 'This repository is not indexed on Zread'
        : backendId === 'deepwiki'
          ? 'This repository is not indexed on DeepWiki yet'
          : 'This repository is not indexed yet';
    return { message, retryable: false };
  }
  if (err instanceof ChallengeError) {
    return {
      message:
        backendId === 'zread'
          ? 'Zread returned a Cloudflare challenge, try again later'
          : 'Site returned a Cloudflare challenge, try again later',
      retryable: true,
    };
  }
  if (err instanceof TimeoutError) {
    return { message: 'Request timed out — switch Deep/Fast or retry', retryable: true };
  }
  return {
    message: err instanceof Error ? err.message : String(err),
    retryable: true,
  };
}

export class ChatController {
  readonly pendingAttachments: PendingAttachment[] = [];
  private readonly store: ConversationStore;
  private readonly backends: Record<BackendId, WikiBackend>;
  private readonly attachments: AttachmentProvider;
  private readonly ui: HostUi;
  private readonly config: ControllerConfig;
  private readonly post: (msg: HostToWebview) => void;
  private readonly newId: () => string;
  private readonly inFlight = new Map<string, InFlight>();
  private readonly searchAborts = new Map<string, AbortController>();
  private readonly commitRefs = new Map<string, string>();

  constructor(deps: ControllerDeps) {
    this.store = deps.store;
    this.backends = deps.backends;
    this.attachments = deps.attachments;
    this.ui = deps.ui;
    this.config = deps.config;
    this.post = deps.post;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  async handleMessage(msg: WebviewToHost): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.handleReady();
        return;
      case 'send':
        await this.handleSend(msg);
        return;
      case 'cancel':
        this.abortInFlight(msg.conversationId);
        return;
      case 'newConversation':
        this.handleNewConversation(msg);
        return;
      case 'selectConversation':
        this.handleSelectConversation(msg);
        return;
      case 'renameConversation':
        this.handleRenameConversation(msg);
        return;
      case 'deleteConversation':
        this.handleDeleteConversation(msg);
        return;
      case 'setConfig':
        this.handleSetConfig(msg);
        return;
      case 'searchRepos':
        await this.handleSearchRepos(msg);
        return;
      case 'attach':
        await this.handleAttach(msg);
        return;
      case 'listFiles':
        await this.handleListFiles(msg);
        return;
      case 'attachFiles':
        await this.handleAttachFiles(msg);
        return;
      case 'removeAttachment':
        this.handleRemoveAttachment(msg);
        return;
      case 'retry':
        await this.handleRetry(msg);
        return;
      case 'continueInCopilot':
        await this.handleContinueInCopilot(msg);
        return;
      case 'setZreadToken':
        await this.handleSetZreadToken();
        return;
      case 'openReference':
        await this.handleOpenReference(msg);
        return;
      case 'openUrl':
        await this.handleOpenUrl(msg);
        return;
      case 'openSettings':
        await this.handleOpenSettings();
        return;
      default:
        return;
    }
  }

  dispose(): void {
    for (const entry of this.inFlight.values()) {
      entry.abort.abort();
    }
    for (const controller of this.searchAborts.values()) {
      controller.abort();
    }
    this.searchAborts.clear();
  }

  private async handleReady(): Promise<void> {
    const token = await this.ui.getZreadToken();
    this.post({
      type: 'hydrate',
      conversations: clone(this.store.conversations),
      activeId: this.store.activeId,
      zreadTokenSet: Boolean(token),
      defaultBackend: this.config.getDefaultBackend?.() ?? 'deepwiki',
      defaultMode: this.config.getDefaultMode?.() ?? 'fast',
    });
  }

  private async handleSend(msg: Extract<WebviewToHost, { type: 'send' }>): Promise<void> {
    if (!isBackendId(msg.backend)) {
      this.postConfigError(msg.conversationId, INVALID_BACKEND_MESSAGE);
      return;
    }
    if (!isDeepWikiMode(msg.mode)) {
      this.postConfigError(msg.conversationId, INVALID_MODE_MESSAGE);
      return;
    }
    let repo: string;
    try {
      repo = normalizeRepo(msg.repo);
    } catch (err) {
      if (err instanceof InvalidRepoError) {
        this.post({
          type: 'error',
          conversationId: msg.conversationId,
          messageId: null,
          message: err.message,
          retryable: false,
        });
        return;
      }
      throw err;
    }

    const extraRepos: string[] = [];
    for (const rawExtra of msg.extraRepos ?? []) {
      let normalizedExtra: string;
      try {
        normalizedExtra = normalizeRepo(rawExtra);
      } catch (err) {
        if (err instanceof InvalidRepoError) {
          this.post({
            type: 'error',
            conversationId: msg.conversationId,
            messageId: null,
            message: `Invalid extra repository: ${err.message}`,
            retryable: false,
          });
          return;
        }
        throw err;
      }
      if (normalizedExtra !== repo && !extraRepos.includes(normalizedExtra)) {
        extraRepos.push(normalizedExtra);
      }
    }

    const question = msg.text.trim();
    if (!question) {
      this.post({
        type: 'error',
        conversationId: msg.conversationId,
        messageId: null,
        message: 'Question must not be empty',
        retryable: false,
      });
      return;
    }

    if (msg.conversationId) {
      this.abortInFlight(msg.conversationId);
    }

    let conversation = this.store.get(msg.conversationId);
    let needsUpsert = false;
    let created = false;
    if (!conversation) {
      conversation = this.store.create({
        backend: msg.backend,
        mode: msg.mode,
        repo,
        ...(msg.mixMode ? { mixMode: true } : {}),
      });
      needsUpsert = true;
      created = true;
    }
    if (conversation.mixMode) {
      await this.handleMixSend(conversation, msg, repo, question, extraRepos, { created, needsUpsert });
      return;
    }
    if (!created) {
      const differs =
        conversation.backend !== msg.backend ||
        conversation.mode !== msg.mode ||
        conversation.repo !== repo;
      if (differs) {
        // Keep the same conversation so earlier turns stay in view and are
        // passed as history to the new backend/mode; the old server-side
        // thread is no longer valid after a switch, so reset it.
        this.store.setConfig(conversation.id, {
          backend: msg.backend,
          mode: msg.mode,
          repo,
        });
        this.store.setThread(conversation.id, {});
        needsUpsert = true;
      }
    }
    const conversationId = conversation.id;
    if (needsUpsert) {
      this.postConversationUpsert(conversationId);
    }
    if (created) {
      this.post({ type: 'activeChanged', activeId: conversationId });
    }

    const priorMessages = conversation.messages.slice();
    const history = collectHistory(priorMessages);
    const priorHasUser = priorMessages.some((m) => m.role === 'user');
    const thread = { ...conversation.thread };

    const pendingForSend = applyLimits(this.pendingAttachments, this.config.getAttachmentLimits?.());
    const sentAttachmentIds = pendingForSend.map((item) => item.id);
    const storedAttachments: StoredAttachment[] = pendingForSend.map(
      ({ kind, label, content, truncated, originalChars }) => ({
        kind,
        label,
        content,
        ...(truncated ? { truncated } : {}),
        ...(originalChars !== undefined ? { originalChars } : {}),
      }),
    );
    const context = buildContextBlock(pendingForSend);

    const createdAt = Date.now();
    const userMessage: UserMessage = {
      id: this.newId(),
      role: 'user',
      text: question,
      createdAt,
      ...(storedAttachments.length > 0 ? { attachments: storedAttachments } : {}),
    };
    this.store.addMessage(conversationId, userMessage);
    this.post({ type: 'messageAdded', conversationId, message: clone(userMessage) });

    if (!priorHasUser && conversation.title === DEFAULT_TITLE) {
      this.store.rename(conversationId, ConversationStore.titleFromQuestion(question));
      this.postConversationUpsert(conversationId);
    }

    await this.launchAsk({
      conversation,
      question,
      context,
      history,
      thread,
      createdAt,
      removeAttachmentIdsOnSuccess: sentAttachmentIds,
    });
  }

  private async handleMixSend(
    conversation: Conversation,
    msg: Extract<WebviewToHost, { type: 'send' }>,
    repo: string,
    question: string,
    extraRepos: string[],
    flags: { created: boolean; needsUpsert: boolean },
  ): Promise<void> {
    const conversationId = conversation.id;
    if (extraRepos.length > 0 && msg.backend !== 'deepwiki') {
      this.post({
        type: 'error',
        conversationId,
        messageId: null,
        message: 'Multi-repository questions are currently supported with DeepWiki only',
        retryable: false,
      });
      return;
    }
    const target: TurnTarget = {
      repo,
      ...(extraRepos.length > 0 ? { extraRepos } : {}),
      backend: msg.backend,
      mode: msg.mode,
    };
    const key = targetKey(target);
    const fallbackTarget: TurnTarget = {
      repo: conversation.repo ?? repo,
      backend: conversation.backend,
      mode: conversation.mode,
    };
    let needsUpsert = flags.needsUpsert;
    const differs =
      conversation.backend !== target.backend ||
      conversation.mode !== target.mode ||
      conversation.repo !== target.repo;
    if (differs) {
      this.store.setConfig(conversationId, {
        backend: target.backend,
        mode: target.mode,
        repo: target.repo,
      });
      needsUpsert = true;
    }
    if (needsUpsert) this.postConversationUpsert(conversationId);
    if (flags.created) {
      this.post({ type: 'activeChanged', activeId: conversationId });
    }

    const priorMessages = conversation.messages.slice();
    const thread = { ...((conversation.threads ?? {})[key] ?? {}) };
    const hasThread = Object.keys(thread).length > 0;
    const limits = this.config.getHistoryLimits?.() ?? {};
    let historyTurns = collectHistory(priorMessages, { withTargets: true, fallbackTarget });
    if (hasThread) {
      historyTurns = historyTurns.filter(
        (turn) =>
          targetKey({
            repo: turn.repo ?? '',
            ...(turn.extraRepos && turn.extraRepos.length > 0
              ? { extraRepos: turn.extraRepos }
              : {}),
            backend: turn.backend ?? 'deepwiki',
            mode: turn.mode ?? 'fast',
          }) !== key,
      );
    }
    const historyBlock = formatHistory(historyTurns, limits.maxTurns, limits.maxChars);

    const pendingForSend = applyLimits(this.pendingAttachments, this.config.getAttachmentLimits?.());
    const sentAttachmentIds = pendingForSend.map((item) => item.id);
    const storedAttachments: StoredAttachment[] = pendingForSend.map(
      ({ kind, label, content, truncated, originalChars }) => ({
        kind,
        label,
        content,
        ...(truncated ? { truncated } : {}),
        ...(originalChars !== undefined ? { originalChars } : {}),
      }),
    );
    let context = buildContextBlock(pendingForSend);
    if (historyBlock.trim()) {
      context = [context, historyBlock].filter((part) => part.trim().length > 0).join('\n\n');
    }

    const createdAt = Date.now();
    const userMessage: UserMessage = {
      id: this.newId(),
      role: 'user',
      text: question,
      target,
      createdAt,
      ...(storedAttachments.length > 0 ? { attachments: storedAttachments } : {}),
    };
    this.store.addMessage(conversationId, userMessage);
    this.post({ type: 'messageAdded', conversationId, message: clone(userMessage) });

    const priorHasUser = priorMessages.some((m) => m.role === 'user');
    if (!priorHasUser && conversation.title === DEFAULT_TITLE) {
      this.store.rename(conversationId, ConversationStore.titleFromQuestion(question));
      this.postConversationUpsert(conversationId);
    }

    await this.launchAsk({
      conversation,
      question,
      context,
      history: [],
      thread,
      createdAt,
      removeAttachmentIdsOnSuccess: sentAttachmentIds,
      turnTarget: target,
      threadKey: key,
    });
  }

  private async launchAsk(params: {
    conversation: Conversation;
    question: string;
    context: string;
    history: HistoryTurn[];
    thread: ThreadState;
    createdAt: number;
    removeAttachmentIdsOnSuccess?: string[];
    turnTarget?: TurnTarget;
    threadKey?: string;
  }): Promise<void> {
    const { conversation, question } = params;
    const conversationId = conversation.id;
    const target: TurnTarget =
      params.turnTarget ?? {
        repo: conversation.repo ?? '',
        backend: conversation.backend,
        mode: conversation.mode,
      };
    const assistantId = this.newId();
    const assistantMessage: AssistantMessage = {
      id: assistantId,
      role: 'assistant',
      body: '',
      references: [],
      status: 'streaming',
      createdAt: params.createdAt,
      ...(params.turnTarget ? { target: params.turnTarget } : {}),
    };
    this.store.addMessage(conversationId, assistantMessage);
    this.post({ type: 'messageAdded', conversationId, message: clone(assistantMessage) });

    const entry: InFlight = {
      abort: new AbortController(),
      messageId: assistantId,
      conversationId,
      settled: false,
      reasoning: '',
    };
    this.inFlight.set(conversationId, entry);

    const token = await this.ui.getZreadToken();
    if (entry.abort.signal.aborted) {
      this.settleCancelled(entry);
      return;
    }
    const historyLimits = this.config.getHistoryLimits?.() ?? {};
    const request: AskRequest = {
      repo: target.repo,
      ...(target.extraRepos && target.extraRepos.length > 0
        ? { repos: targetRepos(target) }
        : {}),
      question,
      mode: target.mode,
      context: params.context,
      history: params.history,
      thread: params.thread,
      lang: this.config.getZreadLang(),
      model: this.config.getZreadModel(),
      token,
      timeoutMs: this.config.getTimeoutMs?.(target.backend, target.mode),
      historyMaxTurns: historyLimits.maxTurns,
      historyMaxChars: historyLimits.maxChars,
    };

    const backend = this.backends[target.backend];
    await this.runAsk(
      entry,
      backend,
      request,
      params.removeAttachmentIdsOnSuccess,
      params.turnTarget,
      params.threadKey,
    );
  }

  private async runAsk(
    entry: InFlight,
    backend: WikiBackend,
    initialRequest: AskRequest,
    removeAttachmentIdsOnSuccess?: string[],
    turnTarget?: TurnTarget,
    threadKey?: string,
  ): Promise<void> {
    const { conversationId, messageId } = entry;
    const signal = entry.abort.signal;
    const hadThread = Object.keys(initialRequest.thread).length > 0;
    let request = initialRequest;
    let retried = false;

    const onEvent = (event: AskEvent): void => {
      if (entry.settled || signal.aborted) return;
      if (event.type === 'reasoning') entry.reasoning += event.text;
      this.post({ type: 'stream', conversationId, messageId, event: clone(event) });
    };

    for (;;) {
      try {
        const result = await backend.ask(request, onEvent, signal);
        if (entry.settled) return;
        if (signal.aborted) {
          this.settleCancelled(entry);
          return;
        }
        const body = retried ? NEW_THREAD_BANNER + result.body : result.body;
        const storedAnswer: AskedAnswer = { ...result, body };
        const reasoning = result.reasoning ?? entry.reasoning;
        const patch: Partial<AssistantMessage> = {
          status: 'done',
          body,
          references: result.references,
          ...(reasoning ? { reasoning } : {}),
          ...(result.summary !== undefined ? { summary: result.summary } : {}),
          ...(result.stats !== undefined ? { stats: result.stats } : {}),
          ...(turnTarget ? { target: turnTarget } : {}),
          ...(turnTarget && result.thread.commit ? { commit: result.thread.commit } : {}),
        };
        this.store.updateMessage(conversationId, messageId, patch);
        if (threadKey) {
          this.store.setTargetThread(conversationId, threadKey, result.thread);
        } else {
          this.store.setThread(conversationId, result.thread);
        }
        this.finish(entry);
        this.post({
          type: 'answer',
          conversationId,
          messageId,
          answer: clone(storedAnswer),
        });
        if (removeAttachmentIdsOnSuccess !== undefined) {
          this.removePendingAttachments(removeAttachmentIdsOnSuccess);
        }
        return;
      } catch (err) {
        if (entry.settled) return;
        if (err instanceof CancelledError || signal.aborted) {
          this.settleCancelled(entry);
          return;
        }
        if (err instanceof ThreadMissingError && !retried && hadThread) {
          retried = true;
          if (threadKey) {
            this.store.setTargetThread(conversationId, threadKey, {});
          } else {
            this.store.setThread(conversationId, {});
          }
          request = { ...request, thread: {} };
          continue;
        }
        const { message, retryable } = mapAskError(err, backend.id);
        this.store.updateMessage(conversationId, messageId, {
          status: 'error',
          error: message,
          retryable,
          ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
        });
        this.finish(entry);
        this.post({
          type: 'error',
          conversationId,
          messageId,
          message,
          retryable,
        });
        return;
      }
    }
  }

  private settleCancelled(entry: InFlight): void {
    if (entry.settled) return;
    const { conversationId, messageId } = entry;
    this.finish(entry);
    this.store.updateMessage(conversationId, messageId, {
      status: 'cancelled',
      ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
    });
    this.post({ type: 'cancelled', conversationId, messageId });
  }

  private finish(entry: InFlight): void {
    entry.settled = true;
    if (this.inFlight.get(entry.conversationId) === entry) {
      this.inFlight.delete(entry.conversationId);
    }
  }

  private abortInFlight(conversationId: string): void {
    this.inFlight.get(conversationId)?.abort.abort();
  }

  private clearPendingAttachments(): void {
    this.pendingAttachments.splice(0, this.pendingAttachments.length);
    this.post({ type: 'attachments', items: [] });
  }

  private removePendingAttachments(ids: string[]): void {
    if (ids.length > 0) {
      const sent = new Set(ids);
      const remaining = this.pendingAttachments.filter((item) => !sent.has(item.id));
      this.pendingAttachments.splice(0, this.pendingAttachments.length, ...remaining);
    }
    this.postAttachments();
  }

  private postConfigError(conversationId: string, message: string): void {
    this.post({
      type: 'error',
      conversationId,
      messageId: null,
      message,
      retryable: false,
    });
  }

  private postConversationUpsert(id: string): void {
    const conversation = this.store.get(id);
    if (!conversation) return;
    this.post({ type: 'conversationUpsert', conversation: clone(conversation) });
  }

  private async handleSearchRepos(
    msg: Extract<WebviewToHost, { type: 'searchRepos' }>,
  ): Promise<void> {
    for (const controller of this.searchAborts.values()) {
      controller.abort();
    }
    this.searchAborts.clear();

    const backend = isBackendId(msg.backend) ? this.backends[msg.backend] : undefined;
    if (!backend) {
      this.post({
        type: 'searchResults',
        requestId: msg.requestId,
        hits: [],
        note: INVALID_BACKEND_MESSAGE,
      });
      return;
    }
    if (!backend.supportsSearch || !backend.searchRepos) {
      this.post({
        type: 'searchResults',
        requestId: msg.requestId,
        hits: [],
        note: 'CodeWiki does not support repository search — type owner/repo manually',
      });
      return;
    }

    const abort = new AbortController();
    this.searchAborts.set(msg.requestId, abort);
    try {
      const hits = await backend.searchRepos(msg.query, abort.signal);
      if (abort.signal.aborted) return;
      this.post({ type: 'searchResults', requestId: msg.requestId, hits });
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      this.post({
        type: 'searchResults',
        requestId: msg.requestId,
        hits: [],
        note: message,
      });
    } finally {
      if (this.searchAborts.get(msg.requestId) === abort) {
        this.searchAborts.delete(msg.requestId);
      }
    }
  }

  private attachmentDescriptors(): AttachmentDescriptor[] {
    return this.pendingAttachments.map(({ id, kind, label, content, truncated, originalChars }) => ({
      id,
      kind,
      label,
      detail:
        truncated && originalChars !== undefined
          ? `${content.length}/${originalChars} chars (truncated)`
          : `${content.length} chars`,
    }));
  }

  private postAttachments(): void {
    this.post({ type: 'attachments', items: this.attachmentDescriptors() });
  }

  private async handleAttach(msg: Extract<WebviewToHost, { type: 'attach' }>): Promise<void> {
    let collected: CollectedAttachment[];
    try {
      collected = await this.attachments.collect(msg.kind);
    } catch (err) {
      if (err instanceof AttachmentError) {
        this.post({
          type: 'error',
          conversationId: this.store.activeId ?? '',
          messageId: null,
          message: err.message,
          retryable: false,
        });
        return;
      }
      throw err;
    }

    const added: PendingAttachment[] = collected.map((item) => ({
      id: this.newId(),
      kind: msg.kind,
      label: item.label,
      content: item.content,
      ...(item.truncated ? { truncated: true } : {}),
      ...(item.originalChars !== undefined ? { originalChars: item.originalChars } : {}),
    }));
    const limited = applyLimits([...this.pendingAttachments, ...added], this.config.getAttachmentLimits?.());
    this.pendingAttachments.splice(0, this.pendingAttachments.length, ...limited);
    this.postAttachments();
  }

  private async handleListFiles(msg: Extract<WebviewToHost, { type: 'listFiles' }>): Promise<void> {
    if (!this.attachments.listFiles) {
      this.post({ type: 'workspaceFiles', requestId: msg.requestId, files: [], note: 'File listing is not available' });
      return;
    }
    try {
      const files = await this.attachments.listFiles();
      this.post({ type: 'workspaceFiles', requestId: msg.requestId, files });
    } catch (err) {
      if (err instanceof AttachmentError) {
        this.post({ type: 'workspaceFiles', requestId: msg.requestId, files: [], note: err.message });
        return;
      }
      throw err;
    }
  }

  private async handleAttachFiles(msg: Extract<WebviewToHost, { type: 'attachFiles' }>): Promise<void> {
    if (!this.attachments.collectPaths) {
      this.post({
        type: 'error', conversationId: this.store.activeId ?? '', messageId: null,
        message: 'File selection is not available', retryable: false,
      });
      return;
    }
    let collected: CollectedAttachment[];
    try {
      collected = await this.attachments.collectPaths(msg.paths);
    } catch (err) {
      if (err instanceof AttachmentError) {
        this.post({
          type: 'error', conversationId: this.store.activeId ?? '', messageId: null,
          message: err.message, retryable: false,
        });
        return;
      }
      throw err;
    }
    const added: PendingAttachment[] = collected.map((item) => ({
      id: this.newId(),
      kind: 'files',
      label: item.label,
      content: item.content,
      ...(item.truncated ? { truncated: true } : {}),
      ...(item.originalChars !== undefined ? { originalChars: item.originalChars } : {}),
    }));
    const limited = applyLimits([...this.pendingAttachments, ...added], this.config.getAttachmentLimits?.());
    this.pendingAttachments.splice(0, this.pendingAttachments.length, ...limited);
    this.postAttachments();
  }

  private handleRemoveAttachment(msg: Extract<WebviewToHost, { type: 'removeAttachment' }>): void {
    const remaining = this.pendingAttachments.filter((item) => item.id !== msg.id);
    this.pendingAttachments.splice(0, this.pendingAttachments.length, ...remaining);
    this.postAttachments();
  }

  private async handleRetry(msg: Extract<WebviewToHost, { type: 'retry' }>): Promise<void> {
    const fail = (message: string): void => {
      this.post({
        type: 'error',
        conversationId: msg.conversationId,
        messageId: null,
        message,
        retryable: false,
      });
    };

    const conversation = this.store.get(msg.conversationId);
    if (!conversation) {
      fail('Cannot retry: conversation not found');
      return;
    }
    const assistantIndex = conversation.messages.findIndex(
      (m) => m.role === 'assistant' && m.id === msg.messageId,
    );
    if (assistantIndex === -1) {
      fail('Cannot retry: message not found');
      return;
    }
    let userIndex = -1;
    for (let i = assistantIndex - 1; i >= 0; i--) {
      if (conversation.messages[i].role === 'user') {
        userIndex = i;
        break;
      }
    }
    if (userIndex === -1) {
      fail('Cannot retry: matching question not found');
      return;
    }
    const retryUser = conversation.messages[userIndex] as UserMessage;
    const retryAssistant = conversation.messages[assistantIndex] as AssistantMessage;
    if (conversation.mixMode) {
      const target = retryUser.target ?? retryAssistant.target;
      if (!target) {
        fail('Cannot retry: repository not set');
        return;
      }
      this.abortInFlight(conversation.id);
      const key = targetKey(target);
      const thread = { ...((conversation.threads ?? {})[key] ?? {}) };
      const hasThread = Object.keys(thread).length > 0;
      const priorMessages = conversation.messages.slice(0, userIndex);
      const fallbackTarget: TurnTarget = {
        repo: conversation.repo ?? target.repo,
        backend: conversation.backend,
        mode: conversation.mode,
      };
      let historyTurns = collectHistory(priorMessages, {
        withTargets: true,
        fallbackTarget,
      });
      if (hasThread) {
        historyTurns = historyTurns.filter(
          (turn) =>
            targetKey({
              repo: turn.repo ?? '',
              ...(turn.extraRepos && turn.extraRepos.length > 0
                ? { extraRepos: turn.extraRepos }
                : {}),
              backend: turn.backend ?? 'deepwiki',
              mode: turn.mode ?? 'fast',
            }) !== key,
        );
      }
      const limits = this.config.getHistoryLimits?.() ?? {};
      const historyBlock = formatHistory(historyTurns, limits.maxTurns, limits.maxChars);
      const storedAttachments = retryUser.attachments ?? [];
      const contextItems: PendingAttachment[] = storedAttachments.map((item, index) => ({
        id: `${retryUser.id}-att-${index}`,
        kind: item.kind,
        label: item.label,
        content: item.content,
        ...(item.truncated ? { truncated: item.truncated } : {}),
        ...(item.originalChars !== undefined ? { originalChars: item.originalChars } : {}),
      }));
      let context = buildContextBlock(contextItems);
      if (historyBlock.trim()) {
        context = [context, historyBlock].filter((part) => part.trim().length > 0).join('\n\n');
      }
      await this.launchAsk({
        conversation,
        question: retryUser.text,
        context,
        history: [],
        thread,
        createdAt: Date.now(),
        turnTarget: target,
        threadKey: key,
      });
      return;
    }
    if (!conversation.repo) {
      fail('Cannot retry: repository not set');
      return;
    }

    this.abortInFlight(conversation.id);

    const userMessage = retryUser;
    const storedAttachments = userMessage.attachments ?? [];
    const contextItems: PendingAttachment[] = storedAttachments.map((item, index) => ({
      id: `${userMessage.id}-att-${index}`,
      kind: item.kind,
      label: item.label,
      content: item.content,
      ...(item.truncated ? { truncated: item.truncated } : {}),
      ...(item.originalChars !== undefined ? { originalChars: item.originalChars } : {}),
    }));
    const context = buildContextBlock(contextItems);
    const history = collectHistory(conversation.messages.slice(0, userIndex));
    const thread = { ...conversation.thread };

    await this.launchAsk({
      conversation,
      question: userMessage.text,
      context,
      history,
      thread,
      createdAt: Date.now(),
    });
  }

  private async handleContinueInCopilot(
    msg: Extract<WebviewToHost, { type: 'continueInCopilot' }>,
  ): Promise<void> {
    const conversation = this.store.get(msg.conversationId);
    const answer = conversation?.messages.find(
      (m) => m.id === msg.messageId && m.role === 'assistant',
    );
    if (!conversation || !answer || answer.role !== 'assistant') {
      this.post({
        type: 'error',
        conversationId: msg.conversationId,
        messageId: null,
        message: 'Cannot continue: answer message not found',
        retryable: false,
      });
      return;
    }
    const prompt = buildCopilotHandoff(
      conversation,
      answer,
      this.config.getHandoffLimits?.() ?? this.config.getHistoryLimits?.(),
    );
    if (!this.ui.openCopilotChat) {
      this.post({
        type: 'error',
        conversationId: msg.conversationId,
        messageId: null,
        message: 'Copilot Chat integration is not available',
        retryable: false,
      });
      return;
    }
    try {
      await this.ui.openCopilotChat(prompt);
    } catch (err) {
      this.post({
        type: 'error',
        conversationId: msg.conversationId,
        messageId: null,
        message: `Could not open Copilot Chat: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      });
    }
  }

  private async handleSetZreadToken(): Promise<void> {
    const value = await this.ui.inputBox({ prompt: 'Enter Zread token', password: true });
    const trimmed = value?.trim();
    if (!trimmed) return;
    await this.ui.storeZreadToken(trimmed);
    this.post({ type: 'tokenStatus', set: true });
  }

  private async handleOpenReference(
    msg: Extract<WebviewToHost, { type: 'openReference' }>,
  ): Promise<void> {
    const ref = msg.commit || (await this.resolveCommitRef(msg.repo, msg.backend)) || 'HEAD';
    const path = cleanReferencePath(msg.path);
    let url =
      `https://github.com/${encodeRepoSegments(msg.repo)}/blob/${encodeURIComponent(ref)}/${encodePathSegments(path)}`;
    if (msg.start !== null && msg.end !== null) {
      url += `#L${msg.start}-L${msg.end}`;
    } else if (msg.start !== null) {
      url += `#L${msg.start}`;
    }
    await this.openInBrowser(url);
  }

  /**
   * Best-effort lookup of the commit the wiki was indexed at. Citations point
   * into that snapshot; linking at `HEAD` 404s once upstream files move.
   */
  private async resolveCommitRef(
    repo: string,
    backendHint?: BackendId,
  ): Promise<string | undefined> {
    const backendId = backendHint ?? this.activeBackendId(repo) ?? 'deepwiki';
    const cacheKey = `${backendId}:${repo}`;
    const cached = this.commitRefs.get(cacheKey);
    if (cached) return cached;
    const backend = this.backends[backendId];
    if (!backend?.getCommitRef) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const ref = await backend.getCommitRef(repo, controller.signal);
      if (ref) {
        this.commitRefs.set(cacheKey, ref);
        return ref;
      }
    } catch {
      // best-effort only — fall back to HEAD
    } finally {
      clearTimeout(timer);
    }
    return undefined;
  }

  private activeBackendId(repo: string): BackendId | undefined {
    const active = this.store.getActive();
    if (active && active.repo === repo) return active.backend;
    for (const conversation of this.store.conversations) {
      if (conversation.repo === repo) return conversation.backend;
    }
    return undefined;
  }

  private async openInBrowser(url: string): Promise<void> {
    if (this.ui.openUrl) {
      await this.ui.openUrl(url);
    } else {
      await this.ui.openExternal(url);
    }
  }

  private async handleOpenUrl(msg: Extract<WebviewToHost, { type: 'openUrl' }>): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(msg.url);
    } catch {
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    await this.openInBrowser(msg.url);
  }

  private async handleOpenSettings(): Promise<void> {
    await this.ui.openSettings();
  }

  private handleNewConversation(msg: Extract<WebviewToHost, { type: 'newConversation' }>): void {
    if (msg.backend !== undefined && !isBackendId(msg.backend)) {
      this.postConfigError(this.store.activeId ?? '', INVALID_BACKEND_MESSAGE);
      return;
    }
    if (msg.mode !== undefined && !isDeepWikiMode(msg.mode)) {
      this.postConfigError(this.store.activeId ?? '', INVALID_MODE_MESSAGE);
      return;
    }
    let repo = msg.repo;
    if (repo !== undefined) {
      try {
        repo = normalizeRepo(repo);
      } catch (err) {
        if (err instanceof InvalidRepoError) {
          this.post({
            type: 'error',
            conversationId: this.store.activeId ?? '',
            messageId: null,
            message: err.message,
            retryable: false,
          });
          return;
        }
        throw err;
      }
    }
    const conversation = this.store.create({
      backend: msg.backend,
      mode: msg.mode,
      repo,
      ...(msg.mixMode ? { mixMode: true } : {}),
    });
    this.postConversationUpsert(conversation.id);
    this.post({ type: 'activeChanged', activeId: conversation.id });
    this.clearPendingAttachments();
  }

  private handleSelectConversation(msg: Extract<WebviewToHost, { type: 'selectConversation' }>): void {
    if (this.store.get(msg.id)) {
      this.store.setActive(msg.id);
    }
    this.post({ type: 'activeChanged', activeId: this.store.activeId });
  }

  private handleRenameConversation(msg: Extract<WebviewToHost, { type: 'renameConversation' }>): void {
    const before = this.store.get(msg.id)?.title;
    this.store.rename(msg.id, msg.title);
    const after = this.store.get(msg.id);
    if (after && after.title !== before) {
      this.postConversationUpsert(after.id);
    }
  }

  private handleDeleteConversation(msg: Extract<WebviewToHost, { type: 'deleteConversation' }>): void {
    this.abortInFlight(msg.id);
    this.store.remove(msg.id);
    this.post({ type: 'conversationDeleted', id: msg.id, activeId: this.store.activeId });
  }

  private handleSetConfig(msg: Extract<WebviewToHost, { type: 'setConfig' }>): void {
    if (msg.backend !== undefined && !isBackendId(msg.backend)) {
      this.postConfigError(msg.conversationId, INVALID_BACKEND_MESSAGE);
      return;
    }
    if (msg.mode !== undefined && !isDeepWikiMode(msg.mode)) {
      this.postConfigError(msg.conversationId, INVALID_MODE_MESSAGE);
      return;
    }
    let normalizedRepo: string | undefined;
    if (msg.repo !== undefined) {
      try {
        normalizedRepo = normalizeRepo(msg.repo);
      } catch (err) {
        if (err instanceof InvalidRepoError) {
          this.post({
            type: 'error',
            conversationId: msg.conversationId,
            messageId: null,
            message: err.message,
            retryable: false,
          });
          return;
        }
        throw err;
      }
    }

    const conversation = this.store.get(msg.conversationId) ?? this.store.getActive();
    if (!conversation) {
      const created = this.store.create({
        backend: msg.backend,
        mode: msg.mode,
        repo: normalizedRepo,
        ...(msg.mixMode ? { mixMode: true } : {}),
      });
      this.postConversationUpsert(created.id);
      this.post({ type: 'activeChanged', activeId: created.id });
      return;
    }

    const merged = {
      backend: msg.backend ?? conversation.backend,
      mode: msg.mode ?? conversation.mode,
      repo: normalizedRepo !== undefined ? normalizedRepo : conversation.repo,
    };
    const nextMixMode =
      msg.mixMode !== undefined ? msg.mixMode : Boolean(conversation.mixMode);
    const differs =
      merged.backend !== conversation.backend ||
      merged.mode !== conversation.mode ||
      merged.repo !== conversation.repo;
    const mixChanged = nextMixMode !== Boolean(conversation.mixMode);

    if (mixChanged && nextMixMode) {
      // Seed the per-target thread map from the legacy single thread so
      // turning Mix on mid-conversation keeps the current server thread.
      const threads = { ...(conversation.threads ?? {}) };
      if (Object.keys(conversation.thread).length > 0) {
        const currentTarget: TurnTarget = {
          repo: conversation.repo ?? '',
          backend: conversation.backend,
          mode: conversation.mode,
        };
        threads[targetKey(currentTarget)] = { ...conversation.thread };
      }
      this.store.setConfig(conversation.id, {
        ...merged,
        mixMode: true,
        threads,
      });
      this.postConversationUpsert(conversation.id);
      return;
    }

    if (mixChanged && !nextMixMode) {
      this.store.setConfig(conversation.id, { ...merged, mixMode: false });
      this.postConversationUpsert(conversation.id);
      return;
    }

    if (differs && !nextMixMode) {
      // Keep the conversation and its messages so context carries over to the
      // newly selected backend/mode; drop the now-invalid server thread.
      this.store.setConfig(conversation.id, merged);
      this.store.setThread(conversation.id, {});
      this.postConversationUpsert(conversation.id);
      return;
    }

    if (differs && nextMixMode) {
      // Mix mode keeps per-target threads; changing the next-turn target does
      // not invalidate any stored thread.
      this.store.setConfig(conversation.id, merged);
      this.postConversationUpsert(conversation.id);
      return;
    }

    this.store.setConfig(conversation.id, merged);
    this.postConversationUpsert(conversation.id);
  }
}
