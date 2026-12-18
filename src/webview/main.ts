import type { AttachmentDescriptor, AttachmentKind } from '../attachments/types';
import { InvalidRepoError } from '../backends/errors';
import { normalizeRepo } from '../backends/repo';
import type { BackendId, DeepWikiMode, Reference, RepoHit } from '../backends/types';
import type { HostToWebview, WebviewToHost } from '../protocol/messages';
import type { AssistantMessage, Conversation, Message } from '../state/types';
import { enhanceCodeBlocks, renderMarkdown } from './markdown';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState?(): unknown;
  setState?(state: unknown): void;
};

const vscode = acquireVsCodeApi();

function post(message: WebviewToHost): void {
  vscode.postMessage(message);
}

interface UiState {
  conversations: Conversation[];
  activeId: string | null;
  view: 'home' | 'chat';
  backend: BackendId;
  mode: DeepWikiMode;
  repoInput: string;
  repo: string | null;
  repoError: string | undefined;
  searchHits: RepoHit[];
  searchOpen: boolean;
  searchNote?: string;
  attachments: AttachmentDescriptor[];
  zreadTokenSet: boolean;
  attachMenuOpen: boolean;
  banner?: { text: string; action?: 'token' | 'settings' };
  streaming: Set<string>; // messageIds
  reasoningOpen: Set<string>;
  searchSeq: number;
  filePickerOpen: boolean;
  filePickerFiles: string[];
  filePickerQuery: string;
  filePickerSelected: Set<string>;
  filePickerLoading: boolean;
  filePickerNote?: string;
  filePickerRequestId: string | null;
  filePickerSeq: number;
}

const state: UiState = {
  conversations: [],
  activeId: null,
  view: 'home',
  backend: 'deepwiki',
  mode: 'fast',
  repoInput: '',
  repo: null,
  repoError: undefined,
  searchHits: [],
  searchOpen: false,
  searchNote: undefined,
  attachments: [],
  zreadTokenSet: false,
  attachMenuOpen: false,
  banner: undefined,
  streaming: new Set<string>(),
  reasoningOpen: new Set<string>(),
  searchSeq: 0,
  filePickerOpen: false,
  filePickerFiles: [],
  filePickerQuery: '',
  filePickerSelected: new Set<string>(),
  filePickerLoading: false,
  filePickerNote: undefined,
  filePickerRequestId: null,
  filePickerSeq: 0,
};

const SUPPORTS_SEARCH: Record<BackendId, boolean> = {
  deepwiki: true,
  codewiki: false,
  zread: true,
};

const BACKEND_LABELS: Record<BackendId, string> = {
  deepwiki: 'DeepWiki',
  codewiki: 'CodeWiki',
  zread: 'Zread',
};

const BACKEND_IDS: BackendId[] = ['deepwiki', 'codewiki', 'zread'];
const MODES: { value: DeepWikiMode; label: string }[] = [
  { value: 'fast', label: 'Fast' },
  { value: 'deep', label: 'Deep' },
  { value: 'codemap', label: 'Codemap' },
];

const ATTACH_OPTIONS: { kind: AttachmentKind; label: string }[] = [
  { kind: 'currentFile', label: 'Current file' },
  { kind: 'selection', label: 'Current selection' },
  { kind: 'files', label: 'Multiple files' },
  { kind: 'tree', label: 'Directory tree' },
  { kind: 'diff', label: 'git diff' },
];

const STREAM_RENDER_INTERVAL_MS = 80;
const TRANSIENT_BANNER_MS = 5000;
const SEARCH_DEBOUNCE_MS = 300;

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let latestSearchRequestId: string | null = null;
let highlightedHitIndex = -1;
let editingHistoryId: string | null = null;
let pendingDeleteId: string | null = null;
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
const streamStatuses = new Map<string, string>();
const streamTimers = new Map<string, ReturnType<typeof setTimeout>>();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// DOM shell
// ---------------------------------------------------------------------------

const appRoot = document.getElementById('app') ?? document.body;
appRoot.classList.add('repowiki');
const shell = el('div', 'app-shell');
appRoot.appendChild(shell);

const topbar = el('header', 'topbar');
const backBtn = el('button', 'btn icon back-btn', '← Back');
backBtn.type = 'button';
backBtn.title = 'Back';
const titleEl = el('div', 'topbar-title', 'RepoWiki Chat');
const topbarActions = el('div', 'topbar-actions');
const newConvBtn = el('button', 'btn ghost new-conv', '＋');
newConvBtn.type = 'button';
newConvBtn.title = 'New conversation';
const settingsBtn = el('button', 'btn icon settings-btn', '⚙');
settingsBtn.type = 'button';
settingsBtn.title = 'Settings';
const tokenBtn = el('button', 'btn icon token-btn', 'Token');
tokenBtn.type = 'button';
tokenBtn.title = 'Set Zread token';
topbarActions.append(newConvBtn, tokenBtn, settingsBtn);
topbar.append(backBtn, titleEl, topbarActions);

const homeView = el('section', 'home-view');
const historyList = el('div', 'history-list');
homeView.appendChild(historyList);

const chatView = el('section', 'chat-view');

const selectors = el('section', 'selectors');
const selectorRow = el('div', 'selector-row');

const backendGroup = el('div', 'selector-group');
const backendLabel = el('label', 'selector-label', 'Backend');
backendLabel.htmlFor = 'backend-select';
const backendSelect = el('select', 'backend-select');
backendSelect.id = 'backend-select';
for (const id of BACKEND_IDS) {
  const option = el('option');
  option.value = id;
  option.textContent = BACKEND_LABELS[id];
  backendSelect.appendChild(option);
}
backendGroup.append(backendLabel, backendSelect);

const modeGroup = el('div', 'selector-group');
const modeLabel = el('label', 'selector-label', 'Mode');
modeLabel.htmlFor = 'mode-select';
const modeSelect = el('select', 'mode-select');
modeSelect.id = 'mode-select';
for (const mode of MODES) {
  const option = el('option');
  option.value = mode.value;
  option.textContent = mode.label;
  modeSelect.appendChild(option);
}
modeGroup.append(modeLabel, modeSelect);

selectorRow.append(backendGroup, modeGroup);

const repoField = el('div', 'repo-field');
const repoInput = el('input', 'repo-input');
repoInput.type = 'text';
repoInput.id = 'repo-input';
repoInput.placeholder = 'GitHub Repo (e.g. facebook/react)';
repoInput.autocomplete = 'off';
repoInput.spellcheck = false;
const repoErrorEl = el('div', 'repo-error');
repoErrorEl.hidden = true;
const repoDropdown = el('div', 'dropdown');
repoDropdown.hidden = true;
repoDropdown.addEventListener('mousedown', (ev) => ev.preventDefault());
repoField.append(repoInput, repoErrorEl, repoDropdown);
selectors.append(selectorRow, repoField);

const bannerArea = el('div', 'banner-area');
const messagesEl = el('main', 'messages');

const composer = el('footer', 'composer');
const attachmentChipsEl = el('div', 'attachment-chips');
attachmentChipsEl.hidden = true;
const composerRow = el('div', 'composer-input-row');
const attachWrap = el('div', 'attach-wrap');
const attachBtn = el('button', 'btn icon attach-btn', '📎');
attachBtn.type = 'button';
attachBtn.title = 'Add attachment';
const attachMenu = el('div', 'attach-menu');
attachMenu.hidden = true;
for (const option of ATTACH_OPTIONS) {
  const item = el('button', 'menu-item', option.label);
  item.type = 'button';
  item.dataset.kind = option.kind;
  item.addEventListener('click', () => {
    state.attachMenuOpen = false;
    renderAttachMenu();
    if (option.kind === 'files') {
      openFilePicker();
    } else {
      post({ type: 'attach', kind: option.kind });
    }
  });
  attachMenu.appendChild(item);
}
attachWrap.append(attachBtn, attachMenu);

const inputEl = el('textarea', 'chat-input');
inputEl.rows = 1;
inputEl.placeholder = 'Ask a question — Enter to send, Shift+Enter for newline';
const sendBtn = el('button', 'btn primary send-btn', 'Send');
sendBtn.type = 'button';
composerRow.append(attachWrap, inputEl, sendBtn);
composer.append(attachmentChipsEl, composerRow);

chatView.append(selectors, bannerArea, messagesEl, composer);

const filePickerOverlay = el('div', 'modal-overlay');
filePickerOverlay.hidden = true;
const filePicker = el('div', 'file-picker');
const fpHeader = el('div', 'file-picker-header');
fpHeader.appendChild(el('div', 'file-picker-title', 'Add files'));
const fpClose = el('button', 'icon-button fp-close', '✕');
fpClose.type = 'button';
fpClose.title = 'Close';
fpHeader.appendChild(fpClose);
const fpSearch = el('input', 'file-picker-search');
fpSearch.type = 'text';
fpSearch.placeholder = 'Search files…';
fpSearch.autocomplete = 'off';
fpSearch.spellcheck = false;
const fpMeta = el('div', 'file-picker-meta');
const fpList = el('div', 'file-picker-list');
const fpFooter = el('div', 'file-picker-footer');
const fpCancel = el('button', 'btn secondary', 'Cancel');
fpCancel.type = 'button';
const fpAdd = el('button', 'btn primary', 'Add');
fpAdd.type = 'button';
fpFooter.append(fpCancel, fpAdd);
filePicker.append(fpHeader, fpSearch, fpMeta, fpList, fpFooter);
filePickerOverlay.appendChild(filePicker);
shell.append(topbar, homeView, chatView, filePickerOverlay);

// ---------------------------------------------------------------------------
// State helpers
// ---------------------------------------------------------------------------

function getActiveConversation(): Conversation | undefined {
  if (!state.activeId) return undefined;
  return state.conversations.find((c) => c.id === state.activeId);
}

function findAssistantMessage(
  messageId: string,
): { conversation: Conversation; message: AssistantMessage } | undefined {
  for (const conversation of state.conversations) {
    const message = conversation.messages.find((m) => m.id === messageId);
    if (message && message.role === 'assistant') {
      return { conversation, message };
    }
  }
  return undefined;
}

function activeStreamingMessageId(): string | undefined {
  const conversation = getActiveConversation();
  if (!conversation) return undefined;
  const message = conversation.messages.find(
    (m) => m.role === 'assistant' && (m.status === 'streaming' || state.streaming.has(m.id)),
  );
  return message?.id;
}

function findMessageElement(messageId: string): HTMLElement | undefined {
  const nodes = messagesEl.querySelectorAll<HTMLElement>('.message');
  for (const node of nodes) {
    if (node.dataset.messageId === messageId) return node;
  }
  return undefined;
}

function formatReferenceLocation(ref: Reference): string {
  if (ref.range_start !== null && ref.range_end !== null) {
    return `${ref.file_path}:${ref.range_start}-${ref.range_end}`;
  }
  if (ref.range_start !== null) {
    return `${ref.file_path}:${ref.range_start}`;
  }
  return ref.file_path;
}

function formatRepoHit(hit: RepoHit): string {
  let text = hit.repo;
  const meta: string[] = [];
  if (hit.language) meta.push(hit.language);
  if (typeof hit.stars === 'number') meta.push(`${hit.stars}★`);
  if (meta.length > 0) text += ` — ${meta.join(' · ')}`;
  return text;
}

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderHeader(): void {
  const conversation = getActiveConversation();
  backBtn.hidden = state.view !== 'chat';
  titleEl.textContent =
    state.view === 'chat' && conversation ? conversation.title : 'RepoWiki Chat';
}

function renderHistory(): void {
  historyList.textContent = '';
  const conversations = [...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  if (conversations.length === 0) {
    historyList.appendChild(el('div', 'history-empty', 'No conversations yet'));
    return;
  }

  for (const conversation of conversations) {
    const item = el('div', 'history-item');
    if (conversation.id === state.activeId) item.classList.add('active');

    const isEditing = editingHistoryId === conversation.id;
    if (isEditing) {
      const main = el('div', 'history-main');
      const input = el('input', 'history-rename-input');
      input.type = 'text';
      input.value = conversation.title;
      let finished = false;
      const finish = (save: boolean): void => {
        if (finished) return;
        finished = true;
        editingHistoryId = null;
        const nextTitle = input.value.trim();
        if (save && nextTitle && nextTitle !== conversation.title) {
          post({ type: 'renameConversation', id: conversation.id, title: nextTitle });
        }
        renderHistory();
      };
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          finish(true);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          finish(false);
        }
      });
      input.addEventListener('blur', () => finish(true));
      input.addEventListener('click', (ev) => ev.stopPropagation());
      main.appendChild(input);
      queueMicrotask(() => {
        input.focus();
        input.select();
      });
      item.appendChild(main);
    } else {
      const main = el('button', 'history-main');
      main.type = 'button';
      const titleSpan = el('span', 'history-title', conversation.title);
      titleSpan.title = conversation.title;
      main.appendChild(titleSpan);
      const badge = el(
        'span',
        `badge badge-${conversation.backend}`,
        BACKEND_LABELS[conversation.backend],
      );
      main.appendChild(badge);
      const date = el('span', 'history-date', formatRelativeTime(conversation.updatedAt));
      main.appendChild(date);
      main.addEventListener('click', () => {
        pendingDeleteId = null;
        editingHistoryId = null;
        post({ type: 'selectConversation', id: conversation.id });
      });
      item.appendChild(main);
    }

    if (pendingDeleteId === conversation.id) {
      const confirm = el('div', 'history-confirm');
      confirm.appendChild(el('span', 'history-confirm-text', 'Delete?'));
      const yes = el('button', 'btn danger small', 'Delete');
      yes.type = 'button';
      yes.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pendingDeleteId = null;
        post({ type: 'deleteConversation', id: conversation.id });
        renderHistory();
      });
      const no = el('button', 'btn secondary small', 'Cancel');
      no.type = 'button';
      no.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pendingDeleteId = null;
        renderHistory();
      });
      confirm.append(yes, no);
      item.appendChild(confirm);
    } else if (!isEditing) {
      const actions = el('div', 'history-actions');
      const renameBtn = el('button', 'icon-button', '✎');
      renameBtn.type = 'button';
      renameBtn.title = 'Rename';
      renameBtn.setAttribute('aria-label', `Rename conversation ${conversation.title}`);
      renameBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        editingHistoryId = conversation.id;
        pendingDeleteId = null;
        renderHistory();
      });
      const deleteBtn = el('button', 'icon-button', '🗑');
      deleteBtn.type = 'button';
      deleteBtn.title = 'Delete';
      deleteBtn.setAttribute('aria-label', `Delete conversation ${conversation.title}`);
      deleteBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        pendingDeleteId = conversation.id;
        editingHistoryId = null;
        renderHistory();
      });
      actions.append(renameBtn, deleteBtn);
      item.appendChild(actions);
    }

    historyList.appendChild(item);
  }
}

function renderRepoError(): void {
  repoErrorEl.hidden = !state.repoError;
  repoErrorEl.textContent = state.repoError ?? '';
}

function renderSelectors(): void {
  backendSelect.value = state.backend;
  modeSelect.value = state.mode;
  modeGroup.hidden = state.backend !== 'deepwiki';
  repoInput.placeholder = SUPPORTS_SEARCH[state.backend]
    ? 'GitHub Repo (e.g. facebook/react)'
    : 'GitHub Repo (owner/repo)';
  renderRepoError();
  renderDropdown();
}

function renderDropdown(): void {
  repoDropdown.textContent = '';
  if (!state.searchOpen) {
    repoDropdown.hidden = true;
    return;
  }
  repoDropdown.hidden = false;
  if (state.searchNote) {
    repoDropdown.appendChild(el('div', 'dropdown-note', state.searchNote));
  }
  state.searchHits.forEach((hit, index) => {
    const item = el('div', 'dropdown-item');
    if (index === highlightedHitIndex) item.classList.add('highlighted');
    item.appendChild(el('div', 'dropdown-item-main', formatRepoHit(hit)));
    if (hit.description) {
      item.appendChild(el('div', 'dropdown-item-desc', hit.description));
    }
    item.addEventListener('click', () => selectHit(hit));
    repoDropdown.appendChild(item);
  });
  const manual = el('div', 'dropdown-item manual');
  const manualValue = state.repoInput.trim();
  manual.textContent = manualValue ? `Use typed repo: ${manualValue}` : 'Use typed owner/repo';
  manual.addEventListener('click', () => commitManualRepo());
  repoDropdown.appendChild(manual);
}

function renderBanner(): void {
  bannerArea.textContent = '';
  let text: string | undefined;
  let action: 'token' | 'settings' | undefined;
  let isError = false;
  if (state.banner) {
    text = state.banner.text;
    action = state.banner.action;
    isError = action === undefined;
  } else if (state.backend === 'zread' && !state.zreadTokenSet) {
    text = 'Zread requires a login token';
    action = 'token';
  }
  if (!text) return;
  const bar = el('div', isError ? 'banner error' : 'banner');
  bar.appendChild(el('span', 'banner-text', text));
  if (action === 'token') {
    const btn = el('button', 'btn link banner-action', 'Set token');
    btn.type = 'button';
    btn.addEventListener('click', () => post({ type: 'setZreadToken' }));
    bar.appendChild(btn);
  } else if (action === 'settings') {
    const btn = el('button', 'btn link banner-action', 'Open settings');
    btn.type = 'button';
    btn.addEventListener('click', () => post({ type: 'openSettings' }));
    bar.appendChild(btn);
  }
  bannerArea.appendChild(bar);
}

function buildMessageElement(message: Message): HTMLElement {
  if (message.role === 'user') {
    const wrap = el('div', 'message user');
    wrap.dataset.messageId = message.id;
    const bubble = el('div', 'bubble');
    bubble.appendChild(el('div', 'user-text', message.text));
    const attachments = message.attachments ?? [];
    if (attachments.length > 0) {
      const chips = el('div', 'message-attachments');
      for (const attachment of attachments) {
        const chip = el('span', 'attachment-chip');
        chip.title = attachment.label;
        chip.appendChild(el('span', 'chip-label', `📄 ${attachment.label}`));
        chips.appendChild(chip);
      }
      bubble.appendChild(chips);
    }
    wrap.appendChild(bubble);
    return wrap;
  }

  const wrap = el('div', 'message assistant');
  wrap.dataset.messageId = message.id;
  const bubble = el('div', 'bubble');

  if (message.reasoning) {
    const details = el('details', 'reasoning');
    details.open = state.reasoningOpen.has(message.id);
    details.appendChild(el('summary', 'reasoning-summary', 'Reasoning'));
    const reasoningBody = el('div', 'reasoning-body', message.reasoning);
    details.appendChild(reasoningBody);
    details.addEventListener('toggle', () => {
      if (details.open) state.reasoningOpen.add(message.id);
      else state.reasoningOpen.delete(message.id);
    });
    bubble.appendChild(details);
  }

  const references = Array.isArray(message.references) ? message.references : [];
  const isStreaming = message.status === 'streaming' || state.streaming.has(message.id);
  const markdownEl = el('div', 'markdown-body');
  if (isStreaming) {
    // Render raw text while streaming for smooth, low-latency updates; the
    // markdown pass (citations, code blocks, copy buttons) runs once on settle.
    markdownEl.textContent = message.body ?? '';
  } else {
    markdownEl.innerHTML = renderMarkdown(message.body ?? '', references.length);
    enhanceCodeBlocks(markdownEl);
  }
  bubble.appendChild(markdownEl);

  if (isStreaming) {
    const wave = el('span', 'streaming-wave');
    wave.setAttribute('aria-label', 'Thinking');
    for (let i = 0; i < 10; i++) wave.appendChild(el('i'));
    bubble.appendChild(wave);
    const statusText = streamStatuses.get(message.id);
    if (statusText) {
      bubble.appendChild(el('div', 'stream-status', statusText));
    }
  }

  if (references.length > 0) {
    const sources = el('div', 'sources');
    sources.appendChild(el('div', 'sources-title', 'Sources'));
    const list = el('div', 'sources-list');
    references.forEach((ref, index) => {
      const location = formatReferenceLocation(ref);
      const btn = el('button', 'source-btn', `[${index + 1}] ${location} ↗`);
      btn.type = 'button';
      btn.dataset.refIndex = String(index);
      btn.title = location;
      list.appendChild(btn);
    });
    sources.appendChild(list);
    bubble.appendChild(sources);
  }

  if (message.status === 'error') {
    const errorBlock = el('div', 'error-block');
    errorBlock.appendChild(el('div', 'error-text', message.error ?? 'Request failed'));
    if (message.retryable) {
      const retryBtn = el('button', 'btn secondary small retry-btn', 'Retry');
      retryBtn.type = 'button';
      retryBtn.dataset.messageId = message.id;
      errorBlock.appendChild(retryBtn);
    }
    bubble.appendChild(errorBlock);
  } else if (message.status === 'cancelled') {
    bubble.appendChild(el('div', 'cancelled-label', 'Cancelled'));
  }

  wrap.appendChild(bubble);
  return wrap;
}

function renderMessages(scrollToBottom = true): void {
  messagesEl.textContent = '';
  const conversation = getActiveConversation();
  const messages = conversation?.messages ?? [];
  if (messages.length === 0) {
    const empty = el('div', 'empty-state');
    empty.appendChild(el('div', 'empty-title', 'Pick a backend and repository, then ask a question'));
    messagesEl.appendChild(empty);
    return;
  }
  for (const message of messages) {
    messagesEl.appendChild(buildMessageElement(message));
  }
  if (scrollToBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function refreshMessage(conversationId: string, messageId: string): void {
  if (state.activeId !== conversationId) return;
  const conversation = getActiveConversation();
  if (!conversation) return;
  const message = conversation.messages.find((m) => m.id === messageId);
  if (!message) return;
  const existing = findMessageElement(messageId);
  const atBottom =
    messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 60;
  const next = buildMessageElement(message);
  if (existing) {
    existing.replaceWith(next);
  } else {
    renderMessages(true);
    return;
  }
  if (atBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function renderAttachments(): void {
  attachmentChipsEl.textContent = '';
  if (state.attachments.length === 0) {
    attachmentChipsEl.hidden = true;
    return;
  }
  attachmentChipsEl.hidden = false;
  for (const attachment of state.attachments) {
    const chip = el('span', 'attachment-chip');
    if (attachment.detail) chip.title = attachment.detail;
    chip.appendChild(el('span', 'chip-label', `📄 ${attachment.label}`));
    const remove = el('button', 'chip-remove', '✕');
    remove.type = 'button';
    remove.title = 'Remove attachment';
    remove.addEventListener('click', () => {
      post({ type: 'removeAttachment', id: attachment.id });
    });
    chip.appendChild(remove);
    attachmentChipsEl.appendChild(chip);
  }
}

function renderAttachMenu(): void {
  attachMenu.hidden = !state.attachMenuOpen;
  attachBtn.classList.toggle('active', state.attachMenuOpen);
}

function updateComposerState(): void {
  const streaming = Boolean(activeStreamingMessageId());
  if (streaming) {
    sendBtn.textContent = '■ Stop';
    sendBtn.classList.add('stop');
    sendBtn.disabled = false;
    return;
  }
  sendBtn.textContent = 'Send';
  sendBtn.classList.remove('stop');
  sendBtn.disabled = inputEl.value.trim().length === 0 || state.repoInput.trim().length === 0;
}

function openFilePicker(): void {
  state.filePickerOpen = true;
  state.filePickerLoading = true;
  state.filePickerFiles = [];
  state.filePickerQuery = '';
  state.filePickerSelected.clear();
  state.filePickerNote = undefined;
  const requestId = String(++state.filePickerSeq);
  state.filePickerRequestId = requestId;
  fpSearch.value = '';
  post({ type: 'listFiles', requestId });
  renderFilePicker();
}

function closeFilePicker(): void {
  state.filePickerOpen = false;
  state.filePickerRequestId = null;
  renderFilePicker();
}

function filteredPickerFiles(): string[] {
  const tokens = state.filePickerQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return state.filePickerFiles;
  return state.filePickerFiles.filter((file) => {
    const lower = file.toLowerCase();
    return tokens.every((t) => lower.includes(t));
  });
}

function renderFilePicker(): void {
  filePickerOverlay.hidden = !state.filePickerOpen;
  if (!state.filePickerOpen) return;
  const files = filteredPickerFiles();
  const count = state.filePickerSelected.size;
  fpAdd.textContent = count > 0 ? `Add (${count})` : 'Add';
  fpAdd.disabled = count === 0;

  if (state.filePickerLoading) {
    fpMeta.textContent = 'Loading files…';
    fpList.textContent = '';
    return;
  }
  const shown = files.slice(0, 300);
  const more = files.length - shown.length;
  fpMeta.textContent = state.filePickerNote
    ? state.filePickerNote
    : `${files.length} of ${state.filePickerFiles.length} files${more > 0 ? ` · showing first ${shown.length}` : ''}`;

  fpList.textContent = '';
  for (const file of shown) {
    const row = el('label', 'file-row');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.filePickerSelected.has(file);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.filePickerSelected.add(file);
      else state.filePickerSelected.delete(file);
      const n = state.filePickerSelected.size;
      fpAdd.textContent = n > 0 ? `Add (${n})` : 'Add';
      fpAdd.disabled = n === 0;
    });
    const name = el('span', 'file-row-name', file);
    name.title = file;
    row.append(checkbox, name);
    fpList.appendChild(row);
  }
  if (shown.length === 0) {
    fpList.appendChild(el('div', 'file-picker-empty', state.filePickerFiles.length === 0 ? 'No files found' : 'No files match'));
  }
}

function renderAll(): void {
  renderHeader();
  renderHistory();
  renderSelectors();
  renderBanner();
  renderMessages(true);
  renderAttachments();
  renderAttachMenu();
  updateComposerState();
  homeView.hidden = state.view !== 'home';
  chatView.hidden = state.view !== 'chat';
}

// ---------------------------------------------------------------------------
// Selector actions
// ---------------------------------------------------------------------------

function cancelSearchTimer(): void {
  if (searchTimer !== undefined) {
    clearTimeout(searchTimer);
    searchTimer = undefined;
  }
}

function resetSearchState(): void {
  state.searchOpen = false;
  state.searchHits = [];
  state.searchNote = undefined;
  highlightedHitIndex = -1;
  latestSearchRequestId = null;
  renderDropdown();
}

function scheduleSearch(): void {
  cancelSearchTimer();
  const query = state.repoInput.trim();
  if (query.length < 2 || !SUPPORTS_SEARCH[state.backend]) return;
  searchTimer = setTimeout(() => {
    searchTimer = undefined;
    const current = state.repoInput.trim();
    if (current.length < 2 || !SUPPORTS_SEARCH[state.backend]) return;
    const requestId = String(++state.searchSeq);
    latestSearchRequestId = requestId;
    post({ type: 'searchRepos', requestId, backend: state.backend, query: current });
  }, SEARCH_DEBOUNCE_MS);
}

function postSetConfig(patch: { backend?: BackendId; mode?: DeepWikiMode; repo?: string }): void {
  if (state.activeId) {
    post({ type: 'setConfig', conversationId: state.activeId, ...patch });
    return;
  }
  post({
    type: 'setConfig',
    conversationId: '',
    backend: patch.backend ?? state.backend,
    mode: patch.mode ?? state.mode,
    ...(patch.repo !== undefined ? { repo: patch.repo } : {}),
  });
}

const INVALID_REPO_ERROR = 'Invalid repository — use owner/repo or a GitHub URL';

function selectHit(hit: RepoHit): void {
  cancelSearchTimer();
  state.repo = hit.repo;
  state.repoInput = hit.repo;
  state.repoError = undefined;
  repoInput.value = hit.repo;
  resetSearchState();
  renderRepoError();
  updateComposerState();
  postSetConfig({ repo: hit.repo });
}

function commitManualRepo(options: { fromBlur?: boolean } = {}): void {
  const value = state.repoInput.trim();
  if (!value) {
    state.repoError = undefined;
    renderRepoError();
    if (!options.fromBlur) repoInput.focus();
    return;
  }
  let normalized: string;
  try {
    normalized = normalizeRepo(value);
  } catch (err) {
    if (err instanceof InvalidRepoError) {
      state.repoError = INVALID_REPO_ERROR;
      renderRepoError();
      updateComposerState();
      return;
    }
    throw err;
  }
  cancelSearchTimer();
  const changed = state.repo !== normalized;
  state.repo = normalized;
  state.repoInput = normalized;
  state.repoError = undefined;
  if (repoInput.value !== normalized) repoInput.value = normalized;
  resetSearchState();
  renderRepoError();
  updateComposerState();
  if (changed) postSetConfig({ repo: normalized });
}

function syncSelectorsFromActive(closeSearch: boolean): void {
  const conversation = getActiveConversation();
  if (!conversation) return;
  const previousRepoInput = state.repoInput;
  state.backend = conversation.backend;
  state.mode = conversation.mode;
  state.repo = conversation.repo;
  const typingRepo =
    !closeSearch && (state.searchOpen || document.activeElement === repoInput);
  if (!typingRepo) {
    state.repoInput = conversation.repo ?? '';
    state.repoError = undefined;
    if (repoInput.value !== state.repoInput) repoInput.value = state.repoInput;
    if (closeSearch || previousRepoInput !== state.repoInput) {
      cancelSearchTimer();
      resetSearchState();
    }
  }
  renderSelectors();
  renderBanner();
  updateComposerState();
}

// ---------------------------------------------------------------------------
// Streaming render throttle
// ---------------------------------------------------------------------------

function scheduleStreamRender(conversationId: string, messageId: string): void {
  if (streamTimers.has(messageId)) return;
  const timer = setTimeout(() => {
    streamTimers.delete(messageId);
    refreshMessage(conversationId, messageId);
  }, STREAM_RENDER_INTERVAL_MS);
  streamTimers.set(messageId, timer);
}

function clearStreamTimer(messageId: string): void {
  const timer = streamTimers.get(messageId);
  if (timer !== undefined) {
    clearTimeout(timer);
    streamTimers.delete(messageId);
  }
}

function settleStream(messageId: string): void {
  clearStreamTimer(messageId);
  state.streaming.delete(messageId);
  streamStatuses.delete(messageId);
}

function clearAllStreamTimers(): void {
  for (const timer of streamTimers.values()) clearTimeout(timer);
  streamTimers.clear();
}

// ---------------------------------------------------------------------------
// Composer actions
// ---------------------------------------------------------------------------

function autosize(): void {
  inputEl.style.height = 'auto';
  const computed = window.getComputedStyle(inputEl);
  const lineHeight = parseFloat(computed.lineHeight) || 18;
  const paddingTop = parseFloat(computed.paddingTop) || 0;
  const paddingBottom = parseFloat(computed.paddingBottom) || 0;
  const border =
    (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0);
  const maxHeight = lineHeight * 8 + paddingTop + paddingBottom + border;
  const nextHeight = Math.min(inputEl.scrollHeight + border, maxHeight);
  inputEl.style.height = `${nextHeight}px`;
  inputEl.style.overflowY = inputEl.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

function sendMessage(): void {
  const text = inputEl.value.trim();
  const rawRepo = state.repoInput.trim();
  if (!text || !rawRepo) return;
  let repo: string;
  try {
    repo = normalizeRepo(rawRepo);
  } catch (err) {
    if (err instanceof InvalidRepoError) {
      state.repoError = INVALID_REPO_ERROR;
      renderRepoError();
      updateComposerState();
      return;
    }
    throw err;
  }
  state.repo = repo;
  state.repoInput = repo;
  state.repoError = undefined;
  if (repoInput.value !== repo) repoInput.value = repo;
  renderRepoError();
  state.attachMenuOpen = false;
  renderAttachMenu();
  post({
    type: 'send',
    conversationId: state.activeId ?? '',
    text,
    backend: state.backend,
    mode: state.mode,
    repo,
  });
  inputEl.value = '';
  autosize();
  updateComposerState();
}

function showTransientBanner(text: string): void {
  if (bannerTimer !== undefined) {
    clearTimeout(bannerTimer);
    bannerTimer = undefined;
  }
  const banner = { text };
  state.banner = banner;
  renderBanner();
  bannerTimer = setTimeout(() => {
    bannerTimer = undefined;
    if (state.banner === banner) {
      state.banner = undefined;
      renderBanner();
    }
  }, TRANSIENT_BANNER_MS);
}

// ---------------------------------------------------------------------------
// Host message handlers
// ---------------------------------------------------------------------------

function handleHydrate(msg: Extract<HostToWebview, { type: 'hydrate' }>): void {
  clearAllStreamTimers();
  if (bannerTimer !== undefined) {
    clearTimeout(bannerTimer);
    bannerTimer = undefined;
  }
  cancelSearchTimer();
  state.conversations = msg.conversations;
  state.activeId = msg.activeId;
  state.zreadTokenSet = msg.zreadTokenSet;
  state.streaming.clear();
  streamStatuses.clear();
  state.backend = msg.defaultBackend ?? 'deepwiki';
  state.mode = msg.defaultMode ?? 'fast';
  state.repo = null;
  state.repoInput = '';
  state.repoError = undefined;
  repoInput.value = '';
  state.searchOpen = false;
  state.searchHits = [];
  state.searchNote = undefined;
  latestSearchRequestId = null;
  highlightedHitIndex = -1;
  state.attachMenuOpen = false;
  state.view = 'home';
  state.banner = undefined;
  editingHistoryId = null;
  pendingDeleteId = null;
  syncSelectorsFromActive(true);
  renderAll();
}

function handleConversationUpsert(
  msg: Extract<HostToWebview, { type: 'conversationUpsert' }>,
): void {
  const incoming = msg.conversation;
  const index = state.conversations.findIndex((c) => c.id === incoming.id);
  if (index >= 0) {
    const existing = state.conversations[index];
    for (const message of incoming.messages) {
      if (message.role === 'assistant' && state.streaming.has(message.id)) {
        const prev = existing.messages.find((m) => m.id === message.id);
        if (prev && prev.role === 'assistant') {
          message.body = prev.body;
          message.reasoning = prev.reasoning;
          message.references = prev.references;
          message.status = prev.status;
        }
      }
    }
    state.conversations[index] = incoming;
  } else {
    state.conversations.push(incoming);
  }
  if (incoming.id === state.activeId) {
    syncSelectorsFromActive(false);
  }
  renderAll();
}

function handleConversationDeleted(
  msg: Extract<HostToWebview, { type: 'conversationDeleted' }>,
): void {
  const removed = state.conversations.find((c) => c.id === msg.id);
  if (removed) {
    for (const message of removed.messages) {
      if (message.role === 'assistant') {
        settleStream(message.id);
        state.reasoningOpen.delete(message.id);
      }
    }
  }
  state.conversations = state.conversations.filter((c) => c.id !== msg.id);
  state.activeId = msg.activeId;
  if (editingHistoryId === msg.id) editingHistoryId = null;
  if (pendingDeleteId === msg.id) pendingDeleteId = null;
  if (msg.activeId) {
    syncSelectorsFromActive(true);
  }
  renderAll();
}

function handleActiveChanged(msg: Extract<HostToWebview, { type: 'activeChanged' }>): void {
  state.activeId = msg.activeId;
  if (msg.activeId) {
    state.view = 'chat';
    syncSelectorsFromActive(true);
  } else {
    cancelSearchTimer();
    resetSearchState();
  }
  renderAll();
}

function handleMessageAdded(msg: Extract<HostToWebview, { type: 'messageAdded' }>): void {
  const conversation = state.conversations.find((c) => c.id === msg.conversationId);
  if (!conversation) return;
  const existingIndex = conversation.messages.findIndex((m) => m.id === msg.message.id);
  if (existingIndex >= 0) conversation.messages[existingIndex] = msg.message;
  else conversation.messages.push(msg.message);
  if (msg.message.role === 'assistant' && msg.message.status === 'streaming') {
    state.streaming.add(msg.message.id);
  }
  if (conversation.id === state.activeId) {
    renderMessages(true);
    updateComposerState();
  }
}

function handleStream(msg: Extract<HostToWebview, { type: 'stream' }>): void {
  const conversation = state.conversations.find((c) => c.id === msg.conversationId);
  const message = conversation?.messages.find((m) => m.id === msg.messageId);
  if (!message || message.role !== 'assistant') return;
  if (message.status !== 'streaming' && !state.streaming.has(message.id)) return;
  if (msg.event.type === 'chunk') {
    message.body += msg.event.text;
  } else if (msg.event.type === 'reasoning') {
    message.reasoning = (message.reasoning ?? '') + msg.event.text;
  } else if (msg.event.type === 'status') {
    streamStatuses.set(message.id, msg.event.text);
  }
  state.streaming.add(message.id);
  updateComposerState();
  scheduleStreamRender(msg.conversationId, msg.messageId);
}

function handleAnswer(msg: Extract<HostToWebview, { type: 'answer' }>): void {
  settleStream(msg.messageId);
  const conversation = state.conversations.find((c) => c.id === msg.conversationId);
  const message = conversation?.messages.find((m) => m.id === msg.messageId);
  if (message && message.role === 'assistant') {
    message.status = 'done';
    message.body = msg.answer.body;
    if (msg.answer.summary !== undefined) message.summary = msg.answer.summary;
    if (msg.answer.reasoning) message.reasoning = msg.answer.reasoning;
    message.references = msg.answer.references;
    if (msg.answer.stats !== undefined) message.stats = msg.answer.stats;
  }
  refreshMessage(msg.conversationId, msg.messageId);
  updateComposerState();
}

function handleError(msg: Extract<HostToWebview, { type: 'error' }>): void {
  if (msg.messageId === null) {
    showTransientBanner(msg.message);
    return;
  }
  settleStream(msg.messageId);
  let conversationId = msg.conversationId;
  let message: Message | undefined = state.conversations
    .find((c) => c.id === msg.conversationId)
    ?.messages.find((m) => m.id === msg.messageId);
  if (!message) {
    for (const conversation of state.conversations) {
      const found = conversation.messages.find((m) => m.id === msg.messageId);
      if (found) {
        message = found;
        conversationId = conversation.id;
        break;
      }
    }
  }
  if (message && message.role === 'assistant') {
    message.status = 'error';
    message.error = msg.message;
    message.retryable = msg.retryable;
  }
  refreshMessage(conversationId, msg.messageId);
  updateComposerState();
}

function handleCancelled(msg: Extract<HostToWebview, { type: 'cancelled' }>): void {
  settleStream(msg.messageId);
  const conversation = state.conversations.find((c) => c.id === msg.conversationId);
  const message = conversation?.messages.find((m) => m.id === msg.messageId);
  if (message && message.role === 'assistant') {
    message.status = 'cancelled';
  }
  refreshMessage(msg.conversationId, msg.messageId);
  updateComposerState();
}

function handleAttachments(msg: Extract<HostToWebview, { type: 'attachments' }>): void {
  state.attachments = msg.items;
  renderAttachments();
}

function handleSearchResults(msg: Extract<HostToWebview, { type: 'searchResults' }>): void {
  if (latestSearchRequestId === null || msg.requestId !== latestSearchRequestId) return;
  state.searchHits = msg.hits;
  state.searchNote = msg.note;
  state.searchOpen = true;
  highlightedHitIndex = -1;
  renderDropdown();
}

function handleWorkspaceFiles(msg: Extract<HostToWebview, { type: 'workspaceFiles' }>): void {
  if (!state.filePickerOpen || msg.requestId !== state.filePickerRequestId) return;
  state.filePickerLoading = false;
  state.filePickerFiles = msg.files;
  state.filePickerNote = msg.note;
  renderFilePicker();
}

function handleTokenStatus(msg: Extract<HostToWebview, { type: 'tokenStatus' }>): void {
  state.zreadTokenSet = msg.set;
  if (msg.set && state.banner?.action === 'token') {
    state.banner = undefined;
  }
  renderBanner();
}

function onHostMessage(msg: HostToWebview): void {
  switch (msg.type) {
    case 'hydrate':
      handleHydrate(msg);
      return;
    case 'conversationUpsert':
      handleConversationUpsert(msg);
      return;
    case 'conversationDeleted':
      handleConversationDeleted(msg);
      return;
    case 'activeChanged':
      handleActiveChanged(msg);
      return;
    case 'messageAdded':
      handleMessageAdded(msg);
      return;
    case 'stream':
      handleStream(msg);
      return;
    case 'answer':
      handleAnswer(msg);
      return;
    case 'error':
      handleError(msg);
      return;
    case 'cancelled':
      handleCancelled(msg);
      return;
    case 'attachments':
      handleAttachments(msg);
      return;
    case 'searchResults':
      handleSearchResults(msg);
      return;
    case 'workspaceFiles':
      handleWorkspaceFiles(msg);
      return;
    case 'tokenStatus':
      handleTokenStatus(msg);
      return;
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

backBtn.addEventListener('click', () => {
  state.view = 'home';
  cancelSearchTimer();
  resetSearchState();
  renderAll();
});

newConvBtn.addEventListener('click', () => {
  const repo = state.repoInput.trim();
  state.attachMenuOpen = false;
  renderAttachMenu();
  post({
    type: 'newConversation',
    backend: state.backend,
    mode: state.mode,
    ...(repo ? { repo } : {}),
  });
});

settingsBtn.addEventListener('click', () => {
  post({ type: 'openSettings' });
});

tokenBtn.addEventListener('click', () => {
  post({ type: 'setZreadToken' });
});

backendSelect.addEventListener('change', () => {
  const next = backendSelect.value as BackendId;
  state.backend = next;
  cancelSearchTimer();
  resetSearchState();
  if (state.banner && !state.banner.action) {
    state.banner = undefined;
    if (bannerTimer !== undefined) {
      clearTimeout(bannerTimer);
      bannerTimer = undefined;
    }
  }
  renderSelectors();
  renderBanner();
  updateComposerState();
  if (state.activeId && getActiveConversation()) {
    post({ type: 'setConfig', conversationId: state.activeId, backend: next });
  }
});

modeSelect.addEventListener('change', () => {
  state.mode = modeSelect.value as DeepWikiMode;
  updateComposerState();
  if (state.activeId && getActiveConversation()) {
    post({ type: 'setConfig', conversationId: state.activeId, mode: state.mode });
  }
});

repoInput.addEventListener('input', () => {
  state.repoInput = repoInput.value;
  if (state.repoError) {
    state.repoError = undefined;
    renderRepoError();
  }
  cancelSearchTimer();
  resetSearchState();
  updateComposerState();
  scheduleSearch();
});

repoInput.addEventListener('blur', () => {
  commitManualRepo({ fromBlur: true });
});

repoInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    if (state.searchOpen && state.searchHits.length > 0) {
      ev.preventDefault();
      const count = state.searchHits.length;
      if (ev.key === 'ArrowDown') {
        highlightedHitIndex = highlightedHitIndex < 0 ? 0 : (highlightedHitIndex + 1) % count;
      } else {
        highlightedHitIndex = highlightedHitIndex <= 0 ? count - 1 : highlightedHitIndex - 1;
      }
      renderDropdown();
    }
    return;
  }
  if (ev.key === 'Escape') {
    if (state.searchOpen) {
      ev.preventDefault();
      cancelSearchTimer();
      resetSearchState();
    }
    return;
  }
  if (ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault();
    if (
      state.searchOpen &&
      highlightedHitIndex >= 0 &&
      highlightedHitIndex < state.searchHits.length
    ) {
      selectHit(state.searchHits[highlightedHitIndex]);
    } else {
      commitManualRepo();
    }
  }
});

attachBtn.addEventListener('click', (ev) => {
  ev.stopPropagation();
  state.attachMenuOpen = !state.attachMenuOpen;
  renderAttachMenu();
});

fpSearch.addEventListener('input', () => {
  state.filePickerQuery = fpSearch.value;
  renderFilePicker();
});

fpCancel.addEventListener('click', closeFilePicker);
fpClose.addEventListener('click', closeFilePicker);
filePickerOverlay.addEventListener('mousedown', (ev) => {
  if (ev.target === filePickerOverlay) closeFilePicker();
});
fpAdd.addEventListener('click', () => {
  const paths = Array.from(state.filePickerSelected);
  if (paths.length === 0) return;
  post({ type: 'attachFiles', paths });
  closeFilePicker();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.filePickerOpen) closeFilePicker();
});

document.addEventListener('click', (ev) => {
  if (!state.attachMenuOpen) return;
  const target = ev.target instanceof Node ? ev.target : null;
  if (target && attachWrap.contains(target)) return;
  state.attachMenuOpen = false;
  renderAttachMenu();
});

inputEl.addEventListener('input', () => {
  autosize();
  updateComposerState();
});

inputEl.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
    ev.preventDefault();
    sendMessage();
  }
});

sendBtn.addEventListener('click', () => {
  if (activeStreamingMessageId()) {
    const conversation = getActiveConversation();
    if (conversation) post({ type: 'cancel', conversationId: conversation.id });
    return;
  }
  sendMessage();
});

messagesEl.addEventListener('click', (ev) => {
  const target = ev.target instanceof Element ? ev.target : null;
  if (!target) return;

  const retryBtn = target.closest('button.retry-btn');
  if (retryBtn) {
    const messageEl = retryBtn.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    if (!messageId) return;
    const found = findAssistantMessage(messageId);
    if (!found) return;
    post({ type: 'retry', conversationId: found.conversation.id, messageId });
    return;
  }

  const sourceBtn = target.closest('button.source-btn');
  if (sourceBtn) {
    const messageEl = sourceBtn.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    const refIndex = Number(sourceBtn instanceof HTMLElement ? sourceBtn.dataset.refIndex : NaN);
    if (!messageId || Number.isNaN(refIndex)) return;
    const found = findAssistantMessage(messageId);
    if (!found) return;
    postOpenReference(found.conversation, found.message, refIndex);
    return;
  }

  const copyBtn = target.closest('button.copy-btn');
  if (copyBtn instanceof HTMLButtonElement) {
    const code = copyBtn.closest('.code-block')?.querySelector('code');
    const text = code?.textContent ?? '';
    if (text) {
      void navigator.clipboard
        .writeText(text)
        .then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
          }, 1200);
        })
        .catch(() => undefined);
    }
    return;
  }

  const anchor = target.closest('a');
  if (!anchor) return;
  if (anchor.hasAttribute('data-ref')) {
    ev.preventDefault();
    const messageEl = anchor.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    const refIndex = Number(anchor.getAttribute('data-ref')) - 1;
    if (!messageId || Number.isNaN(refIndex)) return;
    const found = findAssistantMessage(messageId);
    if (!found) return;
    postOpenReference(found.conversation, found.message, refIndex);
    return;
  }
  const href = anchor.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) {
    ev.preventDefault();
    post({ type: 'openUrl', url: href });
  }
});

function postOpenReference(
  conversation: Conversation,
  message: AssistantMessage,
  index: number,
): void {
  const ref = message.references[index];
  if (!ref) return;
  const repo = conversation.repo ?? state.repo;
  if (!repo) return;
  post({
    type: 'openReference',
    repo,
    path: ref.file_path,
    start: ref.range_start,
    end: ref.range_end,
  });
}

window.addEventListener('message', (event: MessageEvent) => {
  const data = event.data as HostToWebview | undefined;
  if (!data || typeof data !== 'object' || typeof (data as { type?: unknown }).type !== 'string') {
    return;
  }
  onHostMessage(data);
});

renderAll();
autosize();
post({ type: 'ready' });
