import { backoff, sleep, TRANSIENT_STATUS } from '../util/retry';
import { BackendError, CancelledError, ConnectionError } from './errors';
import { buildPrompt } from './prompt';
import type { AskedAnswer, AskEvent, AskRequest, WikiBackend } from './types';

export interface Bootstrap {
  bl: string;
  sid: string;
}

export interface BootstrapRecord extends Bootstrap {
  fetchedAt: number;
}

export interface BootstrapStore {
  get(): Promise<BootstrapRecord | undefined>;
  set(record: BootstrapRecord): Promise<void>;
}

export class MemoryBootstrapStore implements BootstrapStore {
  private record: BootstrapRecord | undefined;

  async get(): Promise<BootstrapRecord | undefined> {
    return this.record ? { ...this.record } : undefined;
  }

  async set(record: BootstrapRecord): Promise<void> {
    this.record = { ...record };
  }
}

const SITE = 'https://codewiki.google';
const ENDPOINT = `${SITE}/_/BoqAngularSdlcAgentsUi/data/batchexecute`;
const RPC_ID = 'EgIxfe';
const WIKI_RPC_ID = 'VSX6ub';
const BOOTSTRAP_TTL_MS = 6 * 60 * 60 * 1000;

export const FALLBACK_BL = 'boq_sdlc-agents-ui_20260504.02_p0';
export const FALLBACK_SID = '-8491411211174446345';

const BOQ_PREFIX = ")]}'";
const WIZ_RE = /WIZ_global_data\s*=\s*(\{[\s\S]*?\});/;
const NOT_FOUND = Symbol('not-found');

export function encodeBoqRequest(rpcId: string, innerJson: string): string {
  const envelope = [[[rpcId, innerJson, null, 'generic']]];
  return `f.req=${encodeURIComponent(JSON.stringify(envelope))}&`;
}

function scanJsonValueEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function findRpcPayload(frames: unknown, rpcId: string): unknown {
  if (!Array.isArray(frames)) {
    throw new Error('frame is not an array');
  }
  for (const frame of frames) {
    if (!Array.isArray(frame)) continue;
    const tag = frame.length > 0 && typeof frame[0] === 'string' ? frame[0] : '';
    if (tag !== 'wrb.fr') continue;
    const fid = frame.length > 1 && typeof frame[1] === 'string' ? frame[1] : '';
    if (fid !== rpcId) continue;
    const inner = frame.length > 2 && typeof frame[2] === 'string' ? frame[2] : null;
    if (inner === null) {
      throw new Error('`wrb.fr` frame missing inner JSON string');
    }
    const parsed: unknown = JSON.parse(inner);
    if (parsed === null) continue;
    return parsed;
  }
  return NOT_FOUND;
}

export function decodeBoqResponse(body: string, rpcId: string): unknown {
  const trimmed = body.replace(/^﻿+/, '');
  if (!trimmed.startsWith(BOQ_PREFIX)) {
    throw new Error("response missing `)]}'` prefix");
  }
  let cursor = trimmed.slice(BOQ_PREFIX.length);

  for (;;) {
    let start = -1;
    for (let i = 0; i < cursor.length; i++) {
      const ch = cursor[i];
      if (ch === '[' || ch === '{') {
        start = i;
        break;
      }
    }
    if (start === -1) break;
    cursor = cursor.slice(start);

    const end = scanJsonValueEnd(cursor);
    if (end < 0) {
      JSON.parse(cursor);
      throw new Error('unterminated JSON frame');
    }
    const frame = JSON.parse(cursor.slice(0, end));
    cursor = cursor.slice(end);

    const payload = findRpcPayload(frame, rpcId);
    if (payload !== NOT_FOUND) return payload;
  }

  throw new Error(`no \`wrb.fr\` frame found for rpc id \`${rpcId}\``);
}

export function extractBootstrap(html: string): Bootstrap {
  const match = WIZ_RE.exec(html);
  if (match === null) {
    throw new Error('WIZ_global_data not found in page HTML');
  }
  let data: unknown;
  try {
    data = JSON.parse(match[1]);
  } catch {
    throw new Error('WIZ_global_data is not valid JSON');
  }
  if (data === null || typeof data !== 'object') {
    throw new Error('WIZ_global_data is not a JSON object');
  }
  const record = data as Record<string, unknown>;
  const bl = record.cfb2h;
  const sid = record.FdrFJe;
  if (typeof bl !== 'string') {
    throw new Error('missing cfb2h (build label) in WIZ_global_data');
  }
  if (typeof sid !== 'string') {
    throw new Error('missing FdrFJe (session id) in WIZ_global_data');
  }
  return { bl, sid };
}

export interface CodeWikiDeps {
  fetch?: typeof fetch;
  cache?: BootstrapStore;
  now?: () => number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function pseudoReqId(): string {
  return String(Date.now() * 1000 + Math.floor(Math.random() * 10000));
}

export class CodeWikiBackend implements WikiBackend {
  readonly id = 'codewiki' as const;
  readonly supportsSearch = false;
  readonly supportsThread = false;

  private readonly fetchImpl: typeof fetch;
  private readonly cache: BootstrapStore;
  private readonly now: () => number;
  private readonly retries: number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly commits = new Map<string, string>();

  constructor(deps: CodeWikiDeps = {}) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.cache = deps.cache ?? new MemoryBootstrapStore();
    this.now = deps.now ?? (() => Date.now());
    this.retries = deps.retries ?? 5;
    this.delay = deps.sleep ?? ((ms) => sleep(ms));
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new CancelledError('cancelled');
  }

  private async loadBootstrap(signal: AbortSignal): Promise<BootstrapRecord> {
    const cached = await this.cache.get();
    if (cached && this.now() - cached.fetchedAt < BOOTSTRAP_TTL_MS) {
      return cached;
    }
    this.throwIfAborted(signal);
    try {
      const resp = await this.fetchImpl(SITE, { method: 'GET', signal });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const html = await resp.text();
      const fresh = extractBootstrap(html);
      const record: BootstrapRecord = { ...fresh, fetchedAt: this.now() };
      await this.cache.set(record);
      return record;
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        throw new CancelledError('cancelled');
      }
      return { bl: FALLBACK_BL, sid: FALLBACK_SID, fetchedAt: this.now() };
    }
  }

  private async callBoq(
    rpcId: string,
    repo: string,
    innerJson: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const bs = await this.loadBootstrap(signal);
    const params = new URLSearchParams({
      rpcids: rpcId,
      'source-path': `/github.com/${repo}`,
      bl: bs.bl,
      'f.sid': bs.sid,
      hl: 'en-US',
      _reqid: pseudoReqId(),
      rt: 'c',
    });
    const url = `${ENDPOINT}?${params.toString()}`;
    const headers: Record<string, string> = {
      'Accept-Language': 'en-US,en;q=0.9',
      Origin: SITE,
      Referer: `${SITE}/github.com/${repo}`,
      'X-Same-Domain': '1',
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    };
    const body = encodeBoqRequest(rpcId, innerJson);

    for (let attempt = 1; attempt <= this.retries; attempt++) {
      this.throwIfAborted(signal);
      let resp: Response;
      try {
        resp = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal,
        });
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          throw new CancelledError('cancelled');
        }
        if (attempt >= this.retries) {
          throw new ConnectionError(`Failed to connect to CodeWiki: ${errorMessage(err)}`);
        }
        await this.delay(backoff(attempt));
        this.throwIfAborted(signal);
        continue;
      }
      this.throwIfAborted(signal);

      if (resp.status === 429 && attempt < this.retries) {
        let wait = backoff(attempt);
        const raw = resp.headers.get('Retry-After');
        if (raw !== null) {
          const trimmed = raw.trim();
          const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
          if (Number.isFinite(parsed) && parsed > wait) wait = parsed;
        }
        await this.delay(wait);
        this.throwIfAborted(signal);
        continue;
      }
      if (TRANSIENT_STATUS.has(resp.status)) {
        if (attempt >= this.retries) {
          throw new ConnectionError(
            `Failed to connect to CodeWiki after ${this.retries} attempts`,
          );
        }
        await this.delay(backoff(attempt));
        this.throwIfAborted(signal);
        continue;
      }
      if (resp.status !== 200) {
        throw new BackendError(`CodeWiki returned HTTP ${resp.status}`);
      }

      let text: string;
      try {
        text = await resp.text();
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          throw new CancelledError('cancelled');
        }
        if (attempt >= this.retries) {
          throw new ConnectionError(`Failed to connect to CodeWiki: ${errorMessage(err)}`);
        }
        await this.delay(backoff(attempt));
        this.throwIfAborted(signal);
        continue;
      }
      this.throwIfAborted(signal);

      let payload: unknown;
      try {
        payload = decodeBoqResponse(text, rpcId);
      } catch (err) {
        throw new BackendError(errorMessage(err));
      }
      return payload;
    }

    throw new ConnectionError(
      `Failed to connect to CodeWiki after ${this.retries} attempts`,
    );
  }

  async getCommitRef(repo: string, signal: AbortSignal): Promise<string | undefined> {
    return this.readCommitSha(repo, signal);
  }

  async ask(
    req: AskRequest,
    _onEvent: (e: AskEvent) => void,
    signal: AbortSignal,
  ): Promise<AskedAnswer> {
    this.throwIfAborted(signal);
    const question = buildPrompt(req.question, req.context, req.history, {
      maxTurns: req.historyMaxTurns,
      maxChars: req.historyMaxChars,
    });
    const innerJson = JSON.stringify([
      [[question, 'user']],
      [null, `https://github.com/${req.repo}`],
    ]);
    const payload = await this.callBoq(RPC_ID, req.repo, innerJson, signal);
    if (!Array.isArray(payload) || typeof payload[0] !== 'string') {
      throw new BackendError('EgIxfe response did not contain an answer string');
    }
    const commit = await this.readCommitSha(req.repo, signal);
    return {
      body: payload[0],
      references: [],
      sources: [],
      thread: commit ? { commit } : {},
    };
  }

  private async readCommitSha(repo: string, signal: AbortSignal): Promise<string | undefined> {
    const cached = this.commits.get(repo);
    if (cached) return cached;
    try {
      const inner = JSON.stringify([`https://github.com/${repo}`]);
      const payload = await this.callBoq(WIKI_RPC_ID, repo, inner, signal);
      const container = Array.isArray(payload) ? payload[0] : undefined;
      const header = Array.isArray(container) ? container[0] : undefined;
      const sha = Array.isArray(header) && typeof header[1] === 'string' ? header[1] : '';
      if (sha) {
        this.commits.set(repo, sha);
        return sha;
      }
    } catch {
      // commit metadata is best-effort; fall back to HEAD links
    }
    return undefined;
  }
}
