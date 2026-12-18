import { backoff, sleep, TRANSIENT_STATUS } from '../util/retry';
import {
  AuthError,
  BackendError,
  CancelledError,
  ChallengeError,
  ConnectionError,
  NotIndexedError,
  ThreadMissingError,
  TimeoutError,
} from './errors';
import { buildPrompt } from './prompt';
import type { AskedAnswer, AskEvent, AskRequest, RepoHit, WikiBackend } from './types';

/** The server rejected the chat model (e.g. a retired model id). */
class ModelRejectedError extends BackendError {}

export interface ZreadSseHandlers {
  onChunk?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onMessageId?: (id: string) => void;
}

/**
 * Incrementally parse the Zread talk SSE stream.
 *
 * `answer` events carry incremental chunks — `data.text` is the answer and
 * `data.reasoning_content` is the model's thinking trace (streamed first, then
 * empty during the answer phase). `round_finish` carries the complete text,
 * `finish` ends the stream. Handlers, when given, are invoked with each
 * `answer` chunk / reasoning piece as it arrives.
 */
export class ZreadSseParser {
  private readonly handlers: ZreadSseHandlers;
  private event: string | undefined;
  private readonly finished: string[] = [];
  private readonly chunks: string[] = [];
  private readonly reasoningPieces: string[] = [];
  private messageIdInternal = '';

  constructor(handlers?: ZreadSseHandlers) {
    this.handlers = handlers ?? {};
  }

  /** Consume one raw SSE line; return true when the stream is done. */
  feed(line: string): boolean {
    const stripped = line.trim();
    if (!stripped) return false;
    if (stripped.startsWith('event:')) {
      this.event = stripped.slice(6).trim();
      if (this.event === 'finish') return true;
      if (this.event === 'error') {
        throw new BackendError('talk stream returned an error event');
      }
    } else if (stripped.startsWith('data:')) {
      let data: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(stripped.slice(5).trim());
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return false;
        }
        data = parsed as Record<string, unknown>;
      } catch {
        return false;
      }
      if (data.id) {
        this.messageIdInternal = String(data.id);
        this.handlers.onMessageId?.(this.messageIdInternal);
      }
      if (this.event === 'round_finish') {
        this.finished.push(typeof data.text === 'string' ? data.text : '');
      } else if (this.event === 'answer') {
        const reasoning = typeof data.reasoning_content === 'string' ? data.reasoning_content : '';
        if (reasoning) {
          this.reasoningPieces.push(reasoning);
          this.handlers.onReasoning?.(reasoning);
        }
        const text = typeof data.text === 'string' ? data.text : '';
        this.chunks.push(text);
        if (text) this.handlers.onChunk?.(text);
      }
    }
    return false;
  }

  /** `round_finish` joined by "\n" if any, else chunks joined, trimmed. */
  get text(): string {
    return (this.finished.join('\n') || this.chunks.join('')).trim();
  }

  /** Concatenated reasoning_content, trimmed. */
  get reasoning(): string {
    return this.reasoningPieces.join('').trim();
  }

  /** Last seen data.id. */
  get messageId(): string {
    return this.messageIdInternal;
  }
}

export interface ZreadDeps {
  fetch?: typeof fetch;
  base?: string;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const DEFAULT_BASE = 'https://zread.ai';
const DEFAULT_TIMEOUT_MS = 300000;
const DEFAULT_MODEL = 'glm-5.3-flash';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const AUTH_MESSAGE =
  'Zread token is required to ask. Set the Zread token in the extension settings. ' +
  'Get it from zread.ai after login.';

interface MetaCache {
  repoId: string;
  wikiId: string;
  pageId: string;
  commit?: string;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function firstString(item: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = stringValue(item[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/**
 * Resolve the search-result repo name.
 *
 * - When both `owner` and `name` are present: a `name` that already contains
 *   `/` is a full slug and is kept as-is; a bare `name` becomes `owner/name`.
 * - Otherwise the first non-empty string among the fallback keys
 *   (`name`, `repo`, `repo_name`, `full_name`, `slug`) is used.
 * - Rows with no resolvable name are dropped.
 */
function pickRepoName(item: Record<string, unknown>): string | undefined {
  const owner = stringValue(item.owner);
  const name = stringValue(item.name);
  if (owner && name) {
    return name.includes('/') ? name : `${owner}/${name}`;
  }
  return firstString(item, ['name', 'repo', 'repo_name', 'full_name', 'slug']);
}

function firstNumber(item: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    if (typeof item[key] === 'number') return item[key] as number;
  }
  return undefined;
}

function asId(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function splitRepo(repo: string): { owner: string; name: string } {
  const slash = repo.indexOf('/');
  if (slash <= 0 || slash === repo.length - 1) {
    throw new BackendError(`invalid repo: ${repo}`);
  }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) };
}

/**
 * Opinionated Zread backend: search + per-repo talk threads over the
 * zread.ai REST/SSE API.
 */
export class ZreadBackend implements WikiBackend {
  readonly id = 'zread' as const;
  readonly supportsSearch = true;
  readonly supportsThread = true;

  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly retries: number;
  private readonly delay: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly timeoutMs: number;
  private detectedModel: string | undefined;

  /**
   * Per-repo metadata cache (repoId/wikiId/pageId) so follow-up turns can build
   * the talk message `context` without re-fetching; re-fetched lazily when a
   * repo starts a follow-up turn with no cache entry yet.
   */
  private readonly meta = new Map<string, MetaCache>();

  constructor(deps: ZreadDeps = {}) {
    this.base = deps.base ?? DEFAULT_BASE;
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.retries = deps.retries ?? 5;
    this.delay = deps.sleep ?? ((ms, signal) => sleep(ms, signal));
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async searchRepos(q: string, signal: AbortSignal): Promise<RepoHit[]> {
    const data = await this.requestJson('GET', `/api/v1/repo?q=${encodeURIComponent(q)}`, {
      signal,
    });
    if (!Array.isArray(data)) return [];

    const hits: RepoHit[] = [];
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const repo = pickRepoName(item);
      if (!repo) continue;

      const hit: RepoHit = { repo };
      const language = firstString(item, ['language', 'lang']);
      if (language !== undefined) hit.language = language;
      const stars = firstNumber(item, ['stars', 'stargazers_count']);
      if (stars !== undefined) hit.stars = stars;
      if (typeof item.description === 'string') hit.description = item.description;
      hits.push(hit);
    }
    return hits;
  }

  async getCommitRef(repo: string, signal: AbortSignal): Promise<string | undefined> {
    const cached = this.meta.get(repo)?.commit;
    if (cached) return cached;
    try {
      const { owner, name } = splitRepo(repo);
      const info = (await this.requestJson('GET', `/api/v1/repo/github/${owner}/${name}`, {
        lang: 'en',
        signal,
      })) as Record<string, unknown> | undefined;
      const lastCommit = (info ?? {}).last_commit as Record<string, unknown> | undefined;
      const hash =
        lastCommit && typeof lastCommit.hash === 'string' && lastCommit.hash
          ? lastCommit.hash
          : undefined;
      if (!hash) return undefined;
      const cell = this.meta.get(repo);
      if (cell) cell.commit = hash;
      return hash;
    } catch {
      return undefined;
    }
  }

  async ask(
    req: AskRequest,
    onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    const timeoutMs = req.timeoutMs ?? this.timeoutMs;
    const inner = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      inner.abort();
    }, timeoutMs);
    const onAbort = () => inner.abort();
    if (signal.aborted) inner.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.askOnce(req, onEvent, inner.signal);
    } catch (err) {
      if (timedOut) throw new TimeoutError('timed out waiting for answer');
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async askOnce(
    req: AskRequest,
    onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    this.throwIfAborted(signal);
    if (!req.token) throw new AuthError(AUTH_MESSAGE);

    let cache = this.meta.get(req.repo);
    if (!cache) {
      cache = await this.resolveMeta(req, signal);
    }

    const isNewTalk = !req.thread.talkId;
    let talkId = req.thread.talkId;
    if (!talkId) {
      talkId = await this.createTalk(req.lang, req.token, signal);
    }

    let query = buildPrompt(
      req.question,
      req.context,
      isNewTalk ? req.history : [],
      { maxTurns: req.historyMaxTurns, maxChars: req.historyMaxChars },
    );
    if (req.lang === 'zh') {
      query = `请用简体中文回答。\n\n${query}`;
    }
    let model = await this.resolveModel(req.model, req.token, signal);
    let modelRetried = false;
    for (;;) {
      const payload = {
        parent_message_id: req.thread.parentMessageId ?? '',
        query,
        context: {
          wiki: { page_id: cache.pageId, wiki_id: cache.wikiId },
          repo: { repo_id: cache.repoId },
        },
        model,
      };
      const headers = this.headers(req.lang, req.token, {
        Accept: 'text/event-stream',
        'content-type': 'application/json',
      });

      try {
        const { text, messageId } = await this.sendMessage(
          talkId, payload, headers, onEvent, signal,
        );
        return {
          body: text,
          references: [],
          sources: [],
          thread: {
            talkId,
            parentMessageId: messageId || req.thread.parentMessageId,
            ...(cache.commit ? { commit: cache.commit } : {}),
          },
        };
      } catch (err) {
        // A rejected model (the server retired it, e.g. a stale value in
        // settings) → re-detect once and retry with the current model.
        if (!modelRetried && err instanceof ModelRejectedError) {
          modelRetried = true;
          this.detectedModel = undefined;
          const next = await this.resolveModel(undefined, req.token, signal);
          if (next !== model) {
            model = next;
            continue;
          }
        }
        if (err instanceof ModelRejectedError) {
          const hint = req.model && req.model.trim()
            ? ' Clear repowiki.zreadModel to auto-detect the current model.'
            : '';
          throw new BackendError(`${err.message} (model "${model}").${hint}`);
        }
        throw err;
      }
    }
  }

  /** Resolve the chat model, auto-detecting from /chat/model when unset. */
  private async resolveModel(
    configured: string | undefined,
    token: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (configured && configured.trim()) return configured.trim();
    if (this.detectedModel) return this.detectedModel;
    try {
      const data = await this.requestJson('GET', '/api/v1/chat/model', {
        auth: token,
        signal,
      });
      const models = Array.isArray(data) ? data : [];
      for (const entry of models) {
        if (entry && typeof entry === 'object') {
          const id = (entry as Record<string, unknown>).id;
          if (typeof id === 'string' && id) {
            this.detectedModel = id;
            return id;
          }
        }
      }
    } catch {
      // fall through to the default below
    }
    this.detectedModel = DEFAULT_MODEL;
    return this.detectedModel;
  }

  private async resolveMeta(req: AskRequest, signal: AbortSignal): Promise<MetaCache> {
    const { owner, name } = splitRepo(req.repo);
    const info = (await this.requestJson('GET', `/api/v1/repo/github/${owner}/${name}`, {
      lang: req.lang,
      signal,
    })) as Record<string, unknown> | undefined;

    const repoId = asId((info ?? {}).repo_id);
    const wikiId = asId((info ?? {}).wiki_id);
    if (!repoId || !wikiId) {
      throw new NotIndexedError(`${req.repo} is not indexed on zread.ai`);
    }

    const pageId = await this.firstPage(req.repo, wikiId, req.lang, signal);
    const lastCommit = (info ?? {}).last_commit as Record<string, unknown> | undefined;
    const commit = lastCommit && typeof lastCommit.hash === 'string' ? lastCommit.hash : undefined;
    const cell: MetaCache = { repoId, wikiId, pageId, ...(commit ? { commit } : {}) };
    this.meta.set(req.repo, cell);
    return cell;
  }

  private async firstPage(
    repo: string,
    wikiId: string,
    lang: string,
    signal: AbortSignal,
  ): Promise<string> {
    const data = await this.requestJson('GET', `/api/v1/wiki/${wikiId}`, { lang, signal });
    const rawPages =
      data && typeof data === 'object' && Array.isArray((data as { pages?: unknown }).pages)
        ? ((data as { pages: unknown[] }).pages)
        : [];

    const pages: { pageId: string; order: number; index: number }[] = [];
    rawPages.forEach((page, index) => {
      if (!page || typeof page !== 'object') return;
      const item = page as Record<string, unknown>;
      const pageId = asId(item.page_id);
      if (!pageId) return;
      const order = typeof item.order === 'number' ? item.order : Number(item.order ?? index);
      pages.push({ pageId, order: Number.isFinite(order) ? order : index, index });
    });
    pages.sort((a, b) => a.order - b.order || a.index - b.index);

    if (pages.length === 0) {
      throw new NotIndexedError(`${repo} has no wiki pages`);
    }
    return pages[0].pageId;
  }

  private async createTalk(lang: string, token: string, signal: AbortSignal): Promise<string> {
    const data = await this.requestJson('POST', '/api/v1/talk', {
      lang,
      auth: token,
      signal,
      json: { query: ' ' },
    });
    const talkId = asId((data as Record<string, unknown> | undefined)?.talk_id);
    if (!talkId) {
      throw new BackendError('talk creation returned no talk_id');
    }
    return talkId;
  }

  private async sendMessage(
    talkId: string,
    payload: Record<string, unknown>,
    headers: Record<string, string>,
    onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<{ text: string; messageId: string }> {
    const url = `${this.base}/api/v1/talk/${talkId}/message`;
    const body = JSON.stringify(payload);

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      this.throwIfAborted(signal);
      // Once chunks have reached the caller, a retry would replay them, so a
      // drop is only recoverable while nothing has been emitted yet.
      let emitted = false;
      const parser = new ZreadSseParser({
        onChunk: (text) => {
          emitted = true;
          onEvent({ type: 'chunk', text });
        },
        onReasoning: (text) => {
          emitted = true;
          onEvent({ type: 'reasoning', text });
        },
      });

      let resp: Response;
      try {
        resp = await this.fetchImpl(url, { method: 'POST', headers, body, signal });
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
        if (attempt >= this.retries) {
          throw new ConnectionError(`Failed to connect to Zread: ${errorMessage(err)}`);
        }
        await this.delay(backoff(attempt), signal);
        this.throwIfAborted(signal);
        continue;
      }
      this.throwIfAborted(signal);

      if (resp.status === 429 && attempt < this.retries) {
        await this.delay(Math.max(backoff(attempt), this.retryAfter(resp)), signal);
        this.throwIfAborted(signal);
        continue;
      }
      if (TRANSIENT_STATUS.has(resp.status) && attempt < this.retries) {
        await this.delay(backoff(attempt), signal);
        this.throwIfAborted(signal);
        continue;
      }
      if (resp.status === 401) {
        const text = await this.readText(resp, signal);
        throw new AuthError(
          `Zread returned HTTP 401 for ${url}${this.detailSuffix(text)}`,
        );
      }
      if (resp.status === 404) {
        throw new ThreadMissingError(`talk not found: ${talkId}`);
      }
      if (resp.status === 403 || resp.status === 429 || resp.status === 503) {
        throw new ChallengeError(`Zread returned HTTP ${resp.status} (Cloudflare)`);
      }
      if (!resp.ok) {
        const text = await this.readText(resp, signal);
        throw new BackendError(
          `Zread returned HTTP ${resp.status} for ${url}${this.detailSuffix(text)}`,
        );
      }

      // A JSON body instead of an SSE stream is an error (e.g. a retired model
      // returns {"code":1004,"msg":"no permission"}); surface it rather than
      // silently returning an empty answer.
      const contentType = resp.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream')) {
        const text = await this.readText(resp, signal);
        throw this.nonSseError(text);
      }

      try {
        await this.consumeStream(resp, parser, signal);
        return { text: parser.text, messageId: parser.messageId };
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
        if (err instanceof BackendError) throw err; // e.g. parser `error` event
        if (emitted || attempt >= this.retries) {
          throw new ConnectionError(`Failed to connect to Zread: ${errorMessage(err)}`);
        }
        await this.delay(backoff(attempt), signal);
        this.throwIfAborted(signal);
        continue;
      }
    }

    throw new ConnectionError(`Zread talk request failed after ${this.retries} attempts`);
  }

  private async consumeStream(
    resp: Response,
    parser: ZreadSseParser,
    signal: AbortSignal,
  ): Promise<void> {
    const body = resp.body;
    if (!body) return;

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        this.throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (parser.feed(line)) return;
          newline = buffer.indexOf('\n');
        }
      }

      buffer += decoder.decode();
      for (const line of buffer.split('\n')) {
        if (parser.feed(line)) return;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on an already-errored/closed stream
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore release errors
      }
    }
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    opts: { lang?: string; auth?: string; json?: unknown; signal: AbortSignal },
  ): Promise<unknown> {
    const url = `${this.base}${path}`;
    const headers = this.headers(opts.lang ?? 'en', opts.auth);
    const body = opts.json !== undefined ? JSON.stringify(opts.json) : undefined;
    if (body !== undefined) headers['content-type'] = 'application/json';

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      this.throwIfAborted(opts.signal);
      let resp: Response;
      try {
        resp = await this.fetchImpl(url, { method, headers, body, signal: opts.signal });
      } catch (err) {
        if (opts.signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
        if (attempt >= this.retries) {
          throw new ConnectionError(`Failed to connect to Zread: ${errorMessage(err)}`);
        }
        await this.delay(backoff(attempt), opts.signal);
        this.throwIfAborted(opts.signal);
        continue;
      }
      this.throwIfAborted(opts.signal);

      if (resp.status === 429 && attempt < this.retries) {
        await this.delay(Math.max(backoff(attempt), this.retryAfter(resp)), opts.signal);
        this.throwIfAborted(opts.signal);
        continue;
      }
      if (TRANSIENT_STATUS.has(resp.status) && attempt < this.retries) {
        await this.delay(backoff(attempt), opts.signal);
        this.throwIfAborted(opts.signal);
        continue;
      }

      const text = await this.readText(resp, opts.signal);
      this.throwIfAborted(opts.signal);

      if (resp.status === 401) {
        throw new AuthError(`Zread returned HTTP 401 for ${url}${this.detailSuffix(text)}`);
      }
      if (resp.status === 404) {
        throw new NotIndexedError(`Zread returned HTTP 404 for ${url}`);
      }
      if (resp.status === 403 || resp.status === 429 || resp.status === 503) {
        throw new ChallengeError(`Zread returned HTTP ${resp.status} (Cloudflare)`);
      }
      if (!resp.ok) {
        throw new BackendError(
          `Zread returned HTTP ${resp.status} for ${url}${this.detailSuffix(text)}`,
        );
      }
      return this.unwrap(text);
    }

    throw new ConnectionError(`Zread request failed after ${this.retries} attempts`);
  }

  private headers(lang: string, auth?: string, extra?: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {
      'User-Agent': USER_AGENT,
      'x-locale': lang,
      cookie: `X-Locale=${lang}`,
    };
    if (auth) result.Authorization = `Bearer ${auth}`;
    if (extra) Object.assign(result, extra);
    return result;
  }

  private retryAfter(resp: Response): number {
    const raw = resp.headers.get('Retry-After');
    if (raw === null) return 0;
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private async readText(resp: Response, signal: AbortSignal): Promise<string> {
    try {
      return await resp.text();
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
      throw new ConnectionError(`Failed to connect to Zread: ${errorMessage(err)}`);
    }
  }

  private detailSuffix(text: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      for (const key of ['msg', 'detail', 'message', 'error']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return `: ${value.trim()}`;
      }
    }
    const trimmed = text.trim();
    return trimmed ? `: ${trimmed.slice(0, 500)}` : '';
  }

  /** Turn a non-SSE JSON body into a descriptive error (model vs. generic). */
  private nonSseError(text: string): BackendError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const code = record.code;
      const msg = typeof record.msg === 'string' && record.msg.trim() ? record.msg.trim() : 'unknown';
      if (code !== undefined && code !== 0 && code !== null) {
        const err = new ModelRejectedError(`Zread API error (code ${code}): ${msg}`);
        return err;
      }
    }
    const trimmed = text.trim();
    return new BackendError(`Zread returned a non-SSE response: ${trimmed.slice(0, 500)}`);
  }

  private unwrap(text: string): unknown {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BackendError('invalid JSON response from Zread');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new BackendError('invalid JSON response from Zread');
    }
    const record = parsed as Record<string, unknown>;
    if (record.code !== 0) {
      throw new BackendError(`Zread API error: ${record.msg ?? 'unknown'}`);
    }
    return record.data;
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new CancelledError('cancelled');
  }
}
