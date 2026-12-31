import type { AttachmentDescriptor, AttachmentKind } from '../attachments/types';
import { InvalidRepoError } from '../backends/errors';
import { normalizeRepo } from '../backends/repo';
import type { BackendId, DeepWikiMode, Reference, RepoHit } from '../backends/types';
import type { HostToWebview, WebviewToHost } from '../protocol/messages';
import type { AssistantMessage, Conversation, Message, TurnTarget } from '../state/types';
import { resolveLink } from './links';
import { enhanceCodeBlocks, renderMarkdown } from './markdown';
import { renderMermaidBlocks } from './mermaid';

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
  mixMode: boolean;
  repoInput: string;
  extraReposInput: string;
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
}

const state: UiState = {
  conversations: [],
  activeId: null,
  view: 'home',
  backend: 'deepwiki',
  mode: 'fast',
  mixMode: false,
  repoInput: '',
  extraReposInput: '',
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
  { kind: 'files', label: 'Choose file' },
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
const mixSwitch = el('div', 'mix-switch');
mixSwitch.setAttribute('role', 'switch');
mixSwitch.setAttribute('aria-checked', 'false');
mixSwitch.tabIndex = 0;
mixSwitch.title = 'Slide right to enable Mix mode (mix repositories/backends per turn)';
const mixTrack = el('div', 'mix-track');
const mixFill = el('div', 'mix-fill');
const mixKnob = el('div', 'mix-knob');
mixTrack.append(mixFill, mixKnob);
const mixLabel = el('span', 'mix-label', 'Mix');
mixSwitch.append(mixTrack, mixLabel);
const newConvBtn = el('button', 'btn ghost new-conv', '＋');
newConvBtn.type = 'button';
newConvBtn.title = 'New conversation';
const settingsBtn = el('button', 'btn icon settings-btn', '⚙');
settingsBtn.type = 'button';
settingsBtn.title = 'Settings';
const tokenBtn = el('button', 'btn icon token-btn', 'Token');
tokenBtn.type = 'button';
tokenBtn.title = 'Set Zread token';
topbarActions.append(mixSwitch, newConvBtn, tokenBtn, settingsBtn);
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

const extraRepoField = el('div', 'repo-field extra-repos-field');
extraRepoField.hidden = true;
const extraReposInput = el('input', 'repo-input extra-repos-input');
extraReposInput.type = 'text';
extraReposInput.id = 'extra-repos-input';
extraReposInput.placeholder = 'More repos (comma-separated, DeepWiki only)';
extraReposInput.autocomplete = 'off';
extraReposInput.spellcheck = false;
extraRepoField.appendChild(extraReposInput);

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
selectors.append(selectorRow, repoField, extraRepoField);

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
    post({ type: 'attach', kind: option.kind });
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

shell.append(topbar, homeView, chatView);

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
  renderMixSwitch();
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

function renderMixSwitch(progress?: number): void {
  const p = Math.max(0, Math.min(1, progress ?? (state.mixMode ? 1 : 0)));
  mixFill.style.width = `${p * 100}%`;
  mixKnob.style.left = `calc(${p * 100}% - ${p * 16}px)`;
  mixSwitch.classList.toggle('on', state.mixMode);
  mixSwitch.setAttribute('aria-checked', String(state.mixMode));
}

function setMixMode(next: boolean): void {
  state.mixMode = next;
  if (state.activeId && getActiveConversation()) {
    post({ type: 'setConfig', conversationId: state.activeId, mixMode: next });
  }
  renderHeader();
  renderSelectors();
  renderMessages(false);
}

function formatTarget(target: TurnTarget): string {
  const repos = [target.repo, ...(target.extraRepos ?? [])].join(', ');
  const parts = [repos, BACKEND_LABELS[target.backend]];
  if (target.backend === 'deepwiki') parts.push(target.mode);
  return parts.join(' · ');
}

function parseExtraRepos(raw: string): string[] | null {
  const parts = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  const repos: string[] = [];
  for (const part of parts) {
    try {
      const normalized = normalizeRepo(part);
      if (!repos.includes(normalized)) repos.push(normalized);
    } catch {
      return null;
    }
  }
  return repos;
}

function renderSelectors(): void {
  backendSelect.value = state.backend;
  modeSelect.value = state.mode;
  modeGroup.hidden = state.backend !== 'deepwiki';
  renderMixSwitch();
  selectors.classList.toggle('mix-active', state.mixMode);
  extraRepoField.hidden = !state.mixMode;
  backendLabel.textContent = state.mixMode ? 'Next backend' : 'Backend';
  modeLabel.textContent = state.mixMode ? 'Next mode' : 'Mode';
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
    if (message.target) {
      bubble.appendChild(el('div', 'msg-target', formatTarget(message.target)));
    }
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
  if (message.target) {
    bubble.appendChild(el('div', 'msg-target', formatTarget(message.target)));
  }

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
    void renderMermaidBlocks(markdownEl);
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

  if (!isStreaming && (message.body ?? '').trim().length > 0) {
    const actions = el('div', 'message-actions');
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'msg-copy-btn';
    copy.title = 'Copy response';
    copy.setAttribute('aria-label', 'Copy response');
    copy.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>' +
      '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
      '</svg>';
    actions.appendChild(copy);
    const copilot = document.createElement('button');
    copilot.type = 'button';
    copilot.className = 'msg-copilot-btn';
    copilot.title = 'Continue in Copilot Chat';
    copilot.setAttribute('aria-label', 'Continue in Copilot Chat');
    copilot.innerHTML =
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"></path>' +
      '</svg><span class="msg-action-label">Copilot</span>';
    actions.appendChild(copilot);
    bubble.appendChild(actions);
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

  const streamingNow =
    message.role === 'assistant' &&
    (message.status === 'streaming' || state.streaming.has(message.id));
  if (existing && streamingNow && message.role === 'assistant') {
    // Patch in place while streaming so the wave animation keeps running and
    // we avoid rebuilding the DOM on every chunk.
    const md = existing.querySelector('.markdown-body');
    if (md) md.textContent = message.body ?? '';
    const reasoningBody = existing.querySelector('.reasoning-body');
    if (reasoningBody) reasoningBody.textContent = message.reasoning ?? '';
    if (message.reasoning && !existing.querySelector('.reasoning')) {
      existing.replaceWith(buildMessageElement(message));
    }
    if (atBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    return;
  }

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
  autosize();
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
  if (state.mixMode && state.activeId && getActiveConversation()) {
    // In mix mode the selectors only choose the next turn's target; each send
    // carries it explicitly, so don't mutate/reset the conversation config.
    return;
  }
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
  state.mixMode = Boolean(conversation.mixMode);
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
  const minContent = lineHeight + paddingTop + paddingBottom;
  const maxHeight = lineHeight * 8 + paddingTop + paddingBottom + border;
  // scrollHeight is 0 while the chat view is hidden; never shrink below one line.
  const contentHeight = Math.max(inputEl.scrollHeight, minContent);
  const nextHeight = Math.min(contentHeight + border, maxHeight);
  inputEl.style.height = `${nextHeight}px`;
  inputEl.style.overflowY = contentHeight + border > maxHeight ? 'auto' : 'hidden';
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
  const extraRepos = state.mixMode
    ? parseExtraRepos(state.extraReposInput)
    : [];
  if (extraRepos === null) {
    showTransientBanner('Invalid extra repository — use owner/repo, comma-separated');
    return;
  }
  if (extraRepos.length > 0 && state.backend !== 'deepwiki') {
    showTransientBanner('Multi-repository questions are currently supported with DeepWiki only');
    return;
  }
  state.attachMenuOpen = false;
  renderAttachMenu();
  post({
    type: 'send',
    conversationId: state.activeId ?? '',
    text,
    backend: state.backend,
    mode: state.mode,
    repo,
    ...(state.mixMode ? { mixMode: true } : {}),
    ...(extraRepos.length > 0 ? { extraRepos } : {}),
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
  state.mixMode = false;
  state.repo = null;
  state.repoInput = '';
  state.extraReposInput = '';
  state.repoError = undefined;
  repoInput.value = '';
  extraReposInput.value = '';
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
  state.extraReposInput = '';
  extraReposInput.value = '';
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
    ...(state.mixMode ? { mixMode: true } : {}),
  });
});

let mixDragging = false;
function mixProgressFromEvent(ev: PointerEvent): number {
  const rect = mixTrack.getBoundingClientRect();
  if (rect.width <= 0) return state.mixMode ? 1 : 0;
  const usable = Math.max(1, rect.width - 16);
  return Math.max(0, Math.min(1, (ev.clientX - rect.left - 8) / usable));
}
mixSwitch.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return;
  mixDragging = true;
  mixSwitch.classList.add('dragging');
  try {
    mixSwitch.setPointerCapture(ev.pointerId);
  } catch {
    // ignore synthetic events
  }
  renderMixSwitch(mixProgressFromEvent(ev));
  ev.preventDefault();
});
mixSwitch.addEventListener('pointermove', (ev) => {
  if (!mixDragging) return;
  renderMixSwitch(mixProgressFromEvent(ev));
});
mixSwitch.addEventListener('pointerup', (ev) => {
  if (!mixDragging) return;
  mixDragging = false;
  mixSwitch.classList.remove('dragging');
  try {
    mixSwitch.releasePointerCapture(ev.pointerId);
  } catch {
    // ignore
  }
  const progress = mixProgressFromEvent(ev);
  setMixMode(progress >= 0.5);
});
mixSwitch.addEventListener('pointercancel', () => {
  mixDragging = false;
  mixSwitch.classList.remove('dragging');
  renderMixSwitch();
});
mixSwitch.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    setMixMode(!state.mixMode);
  }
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
  if (!state.mixMode && state.activeId && getActiveConversation()) {
    post({ type: 'setConfig', conversationId: state.activeId, backend: next });
  }
});

modeSelect.addEventListener('change', () => {
  state.mode = modeSelect.value as DeepWikiMode;
  updateComposerState();
  if (!state.mixMode && state.activeId && getActiveConversation()) {
    post({ type: 'setConfig', conversationId: state.activeId, mode: state.mode });
  }
});

extraReposInput.addEventListener('input', () => {
  state.extraReposInput = extraReposInput.value;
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

  const msgCopilotBtn = target.closest('button.msg-copilot-btn');
  if (msgCopilotBtn instanceof HTMLButtonElement) {
    const messageEl = msgCopilotBtn.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    const found = messageId ? findAssistantMessage(messageId) : undefined;
    if (found) {
      post({
        type: 'continueInCopilot',
        conversationId: found.conversation.id,
        messageId: found.message.id,
      });
    }
    return;
  }

  const msgCopyBtn = target.closest('button.msg-copy-btn');
  if (msgCopyBtn instanceof HTMLButtonElement) {
    const messageEl = msgCopyBtn.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    const found = messageId ? findAssistantMessage(messageId) : undefined;
    const text = found?.message.body ?? '';
    if (text) {
      void navigator.clipboard
        .writeText(text)
        .then(() => {
          msgCopyBtn.classList.add('copied');
          msgCopyBtn.title = 'Copied';
          setTimeout(() => {
            msgCopyBtn.classList.remove('copied');
            msgCopyBtn.title = 'Copy response';
          }, 1200);
        })
        .catch(() => undefined);
    }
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
  ev.preventDefault();
  if (anchor.hasAttribute('data-ref')) {
    const messageEl = anchor.closest('.message');
    const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
    const refIndex = Number(anchor.getAttribute('data-ref')) - 1;
    if (!messageId || Number.isNaN(refIndex)) return;
    const found = findAssistantMessage(messageId);
    if (!found) return;
    postOpenReference(found.conversation, found.message, refIndex);
    return;
  }
  const rawHref = anchor.getAttribute('data-href') ?? anchor.getAttribute('href') ?? '';
  if (!rawHref || rawHref.startsWith('#')) return;
  const messageEl = anchor.closest('.message');
  const messageId = messageEl instanceof HTMLElement ? messageEl.dataset.messageId : undefined;
  const found = messageId ? findAssistantMessage(messageId) : undefined;
  const linkContext = found
    ? {
        ...found.conversation,
        repo: found.message.target?.repo ?? found.conversation.repo,
        backend: found.message.target?.backend ?? found.conversation.backend,
        commit: found.message.commit ?? found.conversation.thread.commit,
      }
    : undefined;
  const url = resolveLink(rawHref, linkContext);
  if (url) post({ type: 'openUrl', url });
});


function postOpenReference(
  conversation: Conversation,
  message: AssistantMessage,
  index: number,
): void {
  const ref = message.references[index];
  if (!ref) return;
  const target = message.target;
  const repo = ref.repo ?? target?.repo ?? conversation.repo ?? state.repo;
  if (!repo) return;
  const backend = target?.backend ?? conversation.backend;
  const multiRepo = Boolean(target?.extraRepos && target.extraRepos.length > 0);
  const commit = target
    ? (multiRepo ? undefined : message.commit)
    : (message.commit ?? conversation.thread.commit);
  post({
    type: 'openReference',
    repo,
    path: ref.file_path,
    start: ref.range_start,
    end: ref.range_end,
    backend,
    ...(commit ? { commit } : {}),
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
