import type { AskedAnswer, AskEvent, BackendId, DeepWikiMode, RepoHit } from '../backends/types';
import type { AttachmentDescriptor, AttachmentKind } from '../attachments/types';
import type { Conversation, Message } from '../state/types';

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'send'; conversationId: string; text: string; backend: BackendId; mode: DeepWikiMode; repo: string; mixMode?: boolean; extraRepos?: string[] }
  | { type: 'cancel'; conversationId: string }
  | { type: 'newConversation'; backend?: BackendId; mode?: DeepWikiMode; repo?: string; mixMode?: boolean }
  | { type: 'selectConversation'; id: string }
  | { type: 'renameConversation'; id: string; title: string }
  | { type: 'deleteConversation'; id: string }
  | { type: 'setConfig'; conversationId: string; backend?: BackendId; mode?: DeepWikiMode; repo?: string; mixMode?: boolean }
  | { type: 'searchRepos'; requestId: string; backend: BackendId; query: string }
  | { type: 'attach'; kind: AttachmentKind }
  | { type: 'listFiles'; requestId: string }
  | { type: 'attachFiles'; paths: string[] }
  | { type: 'removeAttachment'; id: string }
  | { type: 'openReference'; repo: string; path: string; start: number | null; end: number | null; commit?: string; backend?: BackendId }
  | { type: 'openUrl'; url: string }
  | { type: 'setZreadToken' }
  | { type: 'openSettings' }
  | { type: 'retry'; conversationId: string; messageId: string }
  | { type: 'continueInCopilot'; conversationId: string; messageId: string };

export type HostToWebview =
  | { type: 'hydrate'; conversations: Conversation[]; activeId: string | null; zreadTokenSet: boolean; defaultBackend?: BackendId; defaultMode?: DeepWikiMode }
  | { type: 'conversationUpsert'; conversation: Conversation }
  | { type: 'conversationDeleted'; id: string; activeId: string | null }
  | { type: 'activeChanged'; activeId: string | null }
  | { type: 'messageAdded'; conversationId: string; message: Message }
  | { type: 'stream'; conversationId: string; messageId: string; event: AskEvent }
  | { type: 'answer'; conversationId: string; messageId: string; answer: AskedAnswer }
  | { type: 'error'; conversationId: string; messageId: string | null; message: string; retryable: boolean }
  | { type: 'cancelled'; conversationId: string; messageId: string }
  | { type: 'attachments'; items: AttachmentDescriptor[] }
  | { type: 'searchResults'; requestId: string; hits: RepoHit[]; note?: string }
  | { type: 'workspaceFiles'; requestId: string; files: string[]; note?: string }
  | { type: 'tokenStatus'; set: boolean };
