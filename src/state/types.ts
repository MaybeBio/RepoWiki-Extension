import type { BackendId, DeepWikiMode, Reference, ThreadState } from '../backends/types';
import type { AttachmentKind } from '../attachments/types';

export interface TurnTarget { repo: string; extraRepos?: string[]; backend: BackendId; mode: DeepWikiMode; }
export interface StoredAttachment { kind: AttachmentKind; label: string; content: string; truncated?: boolean; originalChars?: number; }
export interface UserMessage {
  id: string; role: 'user'; text: string; attachments?: StoredAttachment[]; target?: TurnTarget; createdAt: number;
}
export interface AssistantMessage {
  id: string; role: 'assistant'; body: string; reasoning?: string; summary?: string;
  references: Reference[]; stats?: Record<string, number>;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  error?: string; retryable?: boolean; createdAt: number;
  target?: TurnTarget; commit?: string;
}
export type Message = UserMessage | AssistantMessage;
export interface Conversation {
  id: string; title: string; repo: string | null; backend: BackendId; mode: DeepWikiMode;
  thread: ThreadState; messages: Message[]; createdAt: number; updatedAt: number;
  /** When true, each turn may target a different repo/backend/mode. */
  mixMode?: boolean;
  /** Per-target server thread state used in mix mode (key: backend:repo:mode). */
  threads?: Record<string, ThreadState>;
}
