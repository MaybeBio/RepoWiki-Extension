export type BackendId = 'deepwiki' | 'codewiki' | 'zread';
export type DeepWikiMode = 'fast' | 'deep' | 'codemap';
export interface Reference { file_path: string; range_start: number | null; range_end: number | null; repo?: string; }
export interface SourceFile { repo: string; path: string; content: string; }
export interface ThreadState { queryId?: string; talkId?: string; parentMessageId?: string; commit?: string; }
export interface HistoryTurn { question: string; answer: string; repo?: string; extraRepos?: string[]; backend?: BackendId; mode?: DeepWikiMode; }
export interface AskRequest {
  repo: string; question: string; mode?: DeepWikiMode; context: string;
  /** Full repo list for a multi-repo turn (includes ``repo`` first); omitted for single-repo calls. */
  repos?: string[];
  history: HistoryTurn[]; thread: ThreadState; lang: string; model: string; token?: string;
  timeoutMs?: number; historyMaxTurns?: number; historyMaxChars?: number;
}
export type AskEvent =
  | { type: 'chunk'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'status'; text: string };
export interface AskedAnswer {
  body: string; summary?: string; reasoning?: string; references: Reference[]; sources: SourceFile[];
  stats?: Record<string, number>; thread: ThreadState;
}
export interface RepoHit { repo: string; language?: string; stars?: number; description?: string; }
export interface WikiBackend {
  id: BackendId; supportsSearch: boolean; supportsThread: boolean;
  searchRepos?(q: string, signal: AbortSignal): Promise<RepoHit[]>;
  /** Best-effort commit ref the wiki was indexed at (for GitHub source links). */
  getCommitRef?(repo: string, signal: AbortSignal): Promise<string | undefined>;
  ask(req: AskRequest, onEvent: (e: AskEvent) => void, signal: AbortSignal): Promise<AskedAnswer>;
}
