import WebSocket from 'ws';
import { sleep } from '../util/retry';
import {
  BackendError,
  CancelledError,
  ConnectionError,
  ThreadMissingError,
  TimeoutError,
} from './errors';
import { buildPrompt } from './prompt';
import type {
  AskedAnswer,
  AskEvent,
  AskRequest,
  DeepWikiMode,
  Reference,
  RepoHit,
  SourceFile,
  WikiBackend,
} from './types';

export const ENGINE_MAP: Record<DeepWikiMode, string> = {
  fast: 'omni',
  deep: 'omni',
  codemap: 'codemap',
};

const CITE_RE = /<cite\s+([^>]*?)\s*\/?>/g;
const CITE_ATTR_RE = /(\w+)="([^"]*)"/g;

function splitReferencePath(filePath: string): { repo?: string; path: string } {
  // The reverse API emits "Repo owner/name: pkg/f.js" (especially for
  // multi-repo queries); keep the bare path and preserve the repo when present.
  if (filePath.startsWith('Repo ')) {
    const idx = filePath.indexOf(': ');
    if (idx !== -1) {
      return {
        repo: filePath.slice('Repo '.length, idx).trim(),
        path: filePath.slice(idx + 2),
      };
    }
  }
  return { path: filePath };
}

export function parseCites(body: string): { body: string; references: Reference[] } {
  const references: Reference[] = [];

  const replaced = body.replace(CITE_RE, (match, rawAttrs: string) => {
    const attrs: Record<string, string> = {};
    for (const attr of rawAttrs.matchAll(CITE_ATTR_RE)) {
      attrs[attr[1]] = attr[2];
    }
    const path = attrs.path;
    if (!path) return match;

    let rangeStart: number | null = null;
    let rangeEnd: number | null = null;
    const parts = (attrs.start ?? '').split('-');
    const first = parseIntStrict(parts[0]);
    if (first !== null) {
      if (parts.length > 1) {
        const second = parseIntStrict(parts[1]);
        if (second !== null) {
          rangeStart = first;
          rangeEnd = second;
        }
      } else {
        rangeStart = first;
        rangeEnd = first;
      }
    }

    const parsed = splitReferencePath(path);
    references.push({
      file_path: parsed.path,
      range_start: rangeStart,
      range_end: rangeEnd,
      ...(parsed.repo ? { repo: parsed.repo } : {}),
    });
    return `[${references.length}]`;
  });

  return { body: replaced, references };
}

function parseIntStrict(raw: string): number | null {
  if (!/^\s*[+-]?\d+\s*$/.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

export function parseResponse(
  query: Record<string, unknown>,
  queryId: string | null,
): AskedAnswer {
  const events = query && Array.isArray(query.response) ? query.response : [];
  const bodyParts: string[] = [];
  const summaryParts: string[] = [];
  const reasoningParts: string[] = [];
  const references: Reference[] = [];
  const sources: SourceFile[] = [];
  const seen = new Set<string>();
  const stats: Record<string, number> = {};
  let inThoughts = false;

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const ev = event as Record<string, unknown>;
    const kind = ev.type;
    const data = ev.data;

    if (kind === 'chunk') {
      // ``omni`` wraps its agentic monologue in thoughts_start/thoughts_end;
      // those chunks are reasoning, not the answer.
      if (typeof data === 'string') {
        if (inThoughts) reasoningParts.push(data);
        else bodyParts.push(data);
      }
    } else if (kind === 'summary_chunk') {
      if (typeof data === 'string') summaryParts.push(data);
    } else if (kind === 'thoughts_start') {
      inThoughts = true;
    } else if (kind === 'thoughts_end') {
      inThoughts = false;
    } else if (kind === 'reference') {
      if (!data || typeof data !== 'object') continue;
      const ref = data as Record<string, unknown>;
      if (typeof ref.file_path !== 'string') continue;
      const parsedRef = splitReferencePath(ref.file_path);
      references.push({
        file_path: parsedRef.path,
        range_start: typeof ref.range_start === 'number' ? ref.range_start : null,
        range_end: typeof ref.range_end === 'number' ? ref.range_end : null,
        ...(parsedRef.repo ? { repo: parsedRef.repo } : {}),
      });
      bodyParts.push(`[${references.length}]`);
    } else if (kind === 'file_contents') {
      if (
        !Array.isArray(data) ||
        data.length < 3 ||
        typeof data[0] !== 'string' ||
        typeof data[1] !== 'string' ||
        typeof data[2] !== 'string'
      ) {
        continue;
      }
      const [repo, path, content] = data as [string, string, string];
      const key = `${repo}\0${path}`;
      if (!seen.has(key)) {
        seen.add(key);
        sources.push({ repo, path, content });
      }
    } else if (kind === 'stats') {
      if (!data || typeof data !== 'object') continue;
      const stat = data as Record<string, unknown>;
      if (typeof stat.key === 'string' && typeof stat.value === 'number') {
        stats[stat.key] = stat.value;
      }
    } else if (kind === 'done') {
      break;
    }
  }

  let body = bodyParts.join('');
  if (references.length === 0 && body.includes('<cite')) {
    const parsed = parseCites(body);
    body = parsed.body;
    references.push(...parsed.references);
  }

  const summary = summaryParts.join('');
  const reasoning = reasoningParts.join('');
  const commit = extractCommitSha(query);
  return {
    body,
    summary: summary || undefined,
    reasoning: reasoning || undefined,
    references,
    sources,
    stats,
    thread: { queryId: queryId ?? undefined, ...(commit ? { commit } : {}) },
  };
}

/** Pull the indexed commit sha out of ``repo_context_ids`` (…/owner/repo/<sha>::branch). */
function extractCommitSha(query: Record<string, unknown>): string | undefined {
  const ids = query.repo_context_ids;
  if (!Array.isArray(ids)) return undefined;
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const sha = shortShaFromIndexId(id);
    if (sha) return sha;
  }
  return undefined;
}

/** Extract the trailing commit sha from an index id (…/owner/repo/<sha>::branch). */
function shortShaFromIndexId(id: string): string | undefined {
  const beforeBranch = id.split('::')[0];
  const slash = beforeBranch.lastIndexOf('/');
  if (slash === -1) return undefined;
  const sha = beforeBranch.slice(slash + 1);
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
}

/** Render a codemap JSON blob as readable Markdown, or null when not a codemap. */
export function codemapToMarkdown(text: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.traces)) return null;

  const parts: string[] = [];
  if (typeof record.title === 'string' && record.title) parts.push(`# ${record.title}`);
  if (typeof record.description === 'string' && record.description) {
    parts.push(record.description);
  }
  const metadata =
    record.metadata && typeof record.metadata === 'object'
      ? (record.metadata as Record<string, unknown>)
      : {};
  if (typeof metadata.totalGenerationDurationMs === 'number') {
    parts.push(`_generated in ${(metadata.totalGenerationDurationMs / 1000).toFixed(1)}s_`);
  }

  for (const trace of record.traces) {
    if (!trace || typeof trace !== 'object') continue;
    const t = trace as Record<string, unknown>;
    const tid = typeof t.id === 'string' || typeof t.id === 'number' ? String(t.id) : '';
    const title = typeof t.title === 'string' ? t.title : '';
    parts.push(`## ${tid && title ? `${tid}. ${title}` : tid || title || 'Trace'}`);
    if (typeof t.traceGuide === 'string' && t.traceGuide) parts.push(t.traceGuide);
    if (typeof t.traceTextDiagram === 'string' && t.traceTextDiagram) {
      parts.push(`\`\`\`text\n${t.traceTextDiagram}\n\`\`\``);
    }
  }

  return parts.join('\n\n');
}

export interface WebSocketLike {
  on(event: 'message', cb: (data: unknown) => void): void;
  on(event: 'close' | 'error', cb: (...args: unknown[]) => void): void;
  close(): void;
}

export interface DeepWikiDeps {
  apiBase?: string;
  fetch?: typeof fetch;
  WebSocket?: new (url: string) => WebSocketLike;
  newId?: () => string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  deepTimeoutMs?: number;
}

const DEFAULT_API_BASE = 'https://api.devin.ai';
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_DEEP_TIMEOUT_MS = 300000;
const INVALID_JSON = 'invalid JSON response from DeepWiki';
const TIMEOUT_MESSAGE = 'timed out waiting for answer';

/** Internal signal that the WebSocket failed and polling should take over. */
class StreamFallback extends Error {}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class DeepWikiBackend implements WikiBackend {
  readonly id = 'deepwiki' as const;
  readonly supportsSearch = true;
  readonly supportsThread = true;

  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly WebSocketCtor: new (url: string) => WebSocketLike;
  private readonly newId: () => string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly deepTimeoutMs: number;

  constructor(deps: DeepWikiDeps = {}) {
    this.apiBase = deps.apiBase ?? DEFAULT_API_BASE;
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
    this.WebSocketCtor =
      deps.WebSocket ?? (WebSocket as unknown as new (url: string) => WebSocketLike);
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.deepTimeoutMs = deps.deepTimeoutMs ?? DEFAULT_DEEP_TIMEOUT_MS;
  }

  async searchRepos(q: string, signal: AbortSignal): Promise<RepoHit[]> {
    const url = `${this.apiBase}/ada/list_public_indexes?search_repo=${encodeURIComponent(q)}`;
    const resp = await this.doFetch(url, undefined, signal);
    if (!resp.ok) throw await this.statusError(resp);
    const data = await this.readJson(resp, signal);
    const indices =
      data && typeof data === 'object' && Array.isArray((data as { indices?: unknown }).indices)
        ? ((data as { indices: unknown[] }).indices)
        : [];

    const hits: RepoHit[] = [];
    for (const entry of indices) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const repo = item.repo_name;
      if (typeof repo !== 'string' || repo.trim().length === 0) continue;
      const hit: RepoHit = { repo };
      if (typeof item.language === 'string') hit.language = item.language;
      if (typeof item.stargazers_count === 'number') hit.stars = item.stargazers_count;
      if (typeof item.description === 'string') hit.description = item.description;
      hits.push(hit);
    }
    return hits;
  }

  async getCommitRef(repo: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      const url = `${this.apiBase}/ada/list_public_indexes?search_repo=${encodeURIComponent(repo)}`;
      const resp = await this.doFetch(url, undefined, signal);
      if (!resp.ok) return undefined;
      const data = await this.readJson(resp, signal);
      const indices =
        data && typeof data === 'object' && Array.isArray((data as { indices?: unknown }).indices)
          ? (data as { indices: unknown[] }).indices
          : [];
      for (const entry of indices) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as Record<string, unknown>;
        if (item.repo_name !== repo || typeof item.id !== 'string') continue;
        const sha = shortShaFromIndexId(item.id);
        if (sha) return sha;
      }
    } catch {
      // best-effort only
    }
    return undefined;
  }

  async ask(
    req: AskRequest,
    onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    if (signal.aborted) throw new CancelledError('cancelled');

    const hasThread = Boolean(req.thread.queryId);
    const qid = req.thread.queryId ?? this.newId();
    req.thread.queryId = qid;
    const mode = req.mode ?? 'fast';
    // Bake attachment context (and history when starting a fresh thread, e.g.
    // after switching backend/mode) into the question itself — the reverse
    // API's `additional_context` field is no longer honored by the new engines.
    const userQuery = buildPrompt(
      req.question,
      req.context,
      hasThread ? [] : req.history,
      { maxTurns: req.historyMaxTurns, maxChars: req.historyMaxChars },
    );
    const repoNames = req.repos && req.repos.length > 0 ? req.repos : [req.repo];
    const payload = {
      engine_id: ENGINE_MAP[mode],
      user_query: userQuery,
      keywords: [],
      repo_names: repoNames,
      additional_context: '',
      query_id: qid,
      use_notes: false,
      attached_context: [],
      generate_summary: true,
    };

    const resp = await this.doFetch(
      `${this.apiBase}/ada/query`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      signal,
    );
    if (!resp.ok) {
      const detail = await this.readDetail(resp);
      const message = `DeepWiki API returned HTTP ${resp.status}${detail ? `: ${detail}` : ''}`;
      if (resp.status === 404) throw new ThreadMissingError(message);
      throw new BackendError(message);
    }

    // Deep and codemap engines are long-running; give them the longer budget.
    const timeoutMs = req.timeoutMs ?? (mode === 'fast' ? this.timeoutMs : this.deepTimeoutMs);
    try {
      const events = await this.streamQuery(qid, onEvent, signal, timeoutMs, mode);
      return this.finalizeAnswer(parseResponse({ response: events }, qid), mode);
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      if (err instanceof StreamFallback) {
        const answer = await this.pollQuery(qid, timeoutMs, signal);
        return this.finalizeAnswer(answer, mode);
      }
      throw err;
    }
  }

  private finalizeAnswer(answer: AskedAnswer, mode: DeepWikiMode): AskedAnswer {
    if (mode === 'codemap') {
      const rendered = codemapToMarkdown(answer.body);
      if (rendered !== null) answer.body = rendered;
    }
    return answer;
  }

  private streamQuery(
    qid: string,
    onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
    timeoutMs: number,
    mode: DeepWikiMode,
  ): Promise<Record<string, unknown>[]> {
    return new Promise<Record<string, unknown>[]>((resolve, reject) => {
      if (signal.aborted) {
        reject(new CancelledError('cancelled'));
        return;
      }

      const wsUrl = `${this.apiBase.replace(/^http/, 'ws')}/ada/ws/query/${qid}`;
      let ws: WebSocketLike;
      try {
        ws = new this.WebSocketCtor(wsUrl);
      } catch {
        reject(new StreamFallback());
        return;
      }

      const events: Record<string, unknown>[] = [];
      let refCount = 0;
      let inThoughts = false;
      let lastStatus = '';
      const emitChunks = mode !== 'codemap';
      const emitStatus = (text: string) => {
        if (text === lastStatus) return;
        lastStatus = text;
        onEvent({ type: 'status', text });
      };
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const closeWs = () => {
        try {
          ws.close();
        } catch {
          // ignore close errors
        }
      };
      const onAbort = () => {
        finish(() => {
          closeWs();
          reject(new CancelledError('cancelled'));
        });
      };

      timer = setTimeout(() => {
        finish(() => {
          closeWs();
          reject(new TimeoutError(TIMEOUT_MESSAGE));
        });
      }, timeoutMs);

      signal.addEventListener('abort', onAbort, { once: true });

      ws.on('error', () => {
        finish(() => {
          closeWs();
          reject(new StreamFallback());
        });
      });
      ws.on('close', () => {
        finish(() => {
          closeWs();
          reject(new StreamFallback());
        });
      });
      ws.on('message', (data: unknown) => {
        if (settled) return;
        let msg: unknown;
        try {
          const raw =
            typeof data === 'string'
              ? data
              : data instanceof Uint8Array
                ? new TextDecoder().decode(data)
                : String(data);
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        const ev = msg as Record<string, unknown>;
        const kind = ev.type;
        if (kind === null || kind === undefined) return;
        if (kind === 'done') {
          finish(() => {
            closeWs();
            resolve(events);
          });
          return;
        }
        events.push(ev);
        if (kind === 'thoughts_start') {
          inThoughts = true;
        } else if (kind === 'thoughts_end') {
          inThoughts = false;
        } else if (kind === 'loading_indexes') {
          emitStatus('Loading repository index…');
        } else if (kind === 'tool_call') {
          const input =
            ev.tool_input && typeof ev.tool_input === 'object'
              ? (ev.tool_input as Record<string, unknown>)
              : {};
          const path =
            typeof input.file_path === 'string'
              ? input.file_path
              : typeof input.path === 'string'
                ? input.path
                : '';
          if (mode === 'codemap') {
            emitStatus(`Mapping repository${path ? `: ${path}` : '…'}`);
          } else if (mode === 'deep') {
            emitStatus(`Analyzing repository${path ? `: ${path}` : '…'}`);
          }
        } else if (kind === 'progress') {
          if (mode === 'codemap') emitStatus('Generating code map…');
          else if (mode === 'deep') emitStatus('Working…');
        } else if (kind === 'chunk') {
          const text = typeof ev.data === 'string' ? ev.data : '';
          if (inThoughts) {
            onEvent({ type: 'reasoning', text });
          } else if (emitChunks) {
            onEvent({ type: 'chunk', text });
          } else {
            emitStatus('Generating code map…');
          }
        } else if (kind === 'reference') {
          refCount += 1;
          if (emitChunks) onEvent({ type: 'chunk', text: `[${refCount}]` });
        }
      });
    });
  }

  private async pollQuery(
    qid: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      await sleep(this.pollIntervalMs, signal);
      if (Date.now() > deadline) throw new TimeoutError(TIMEOUT_MESSAGE);

      const resp = await this.doFetch(`${this.apiBase}/ada/query/${qid}`, undefined, signal);
      if (!resp.ok) {
        if (resp.status === 404) {
          const detail = await this.readDetail(resp);
          throw new ThreadMissingError(
            `DeepWiki thread not found${detail ? `: ${detail}` : ''}`,
          );
        }
        throw await this.statusError(resp);
      }

      const data = await this.readJson(resp, signal);
      const queries =
        data &&
        typeof data === 'object' &&
        Array.isArray((data as { queries?: unknown }).queries)
          ? (data as { queries: unknown[] }).queries
          : [];
      if (queries.length === 0) {
        throw new ThreadMissingError('DeepWiki thread has no query results');
      }

      const last = queries[queries.length - 1];
      if (!last || typeof last !== 'object') {
        throw new BackendError('invalid query response from DeepWiki');
      }
      const query = last as Record<string, unknown>;
      if (query.state === 'done' || query.state === 'error') {
        if (query.error) throw new BackendError(String(query.error));
        return parseResponse(query, qid);
      }
    }
  }

  private async doFetch(
    url: string,
    init: RequestInit | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    if (signal.aborted) throw new CancelledError('cancelled');
    try {
      return await this.fetchFn(url, { ...(init ?? {}), signal });
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
      throw new ConnectionError(`Failed to connect to DeepWiki: ${errorMessage(err)}`);
    }
  }

  private async readJson(resp: Response, signal: AbortSignal): Promise<unknown> {
    let text: string;
    try {
      text = await resp.text();
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw new CancelledError('cancelled');
      throw new ConnectionError(`Failed to connect to DeepWiki: ${errorMessage(err)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new BackendError(INVALID_JSON);
    }
  }

  private async readDetail(resp: Response): Promise<string> {
    try {
      const text = await resp.text();
      try {
        const parsed = JSON.parse(text) as { detail?: unknown };
        const detail = parsed ? parsed.detail : undefined;
        if (typeof detail === 'string' && detail) {
          return detail;
        }
        if (Array.isArray(detail)) {
          const messages = detail
            .map((item) =>
              item && typeof item === 'object' && typeof (item as { msg?: unknown }).msg === 'string'
                ? (item as { msg: string }).msg
                : '',
            )
            .filter((msg) => msg.length > 0);
          if (messages.length > 0) return messages.join('; ');
        }
      } catch {
        // non-JSON error body
      }
    } catch {
      // unreadable error body
    }
    return '';
  }

  private async statusError(resp: Response): Promise<BackendError> {
    const detail = await this.readDetail(resp);
    return new BackendError(
      `DeepWiki API returned HTTP ${resp.status}${detail ? `: ${detail}` : ''}`,
    );
  }
}
