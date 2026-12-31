import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { VscodeAttachmentProvider } from '../attachments/collect';
import { CodeWikiBackend } from '../backends/codewiki';
import type { BackendId, DeepWikiMode } from '../backends/types';
import type { BootstrapRecord, BootstrapStore } from '../backends/codewiki';
import { DeepWikiBackend } from '../backends/deepwiki';
import { ZreadBackend } from '../backends/zread';
import { ChatController } from '../host/controller';
import type { HostUi } from '../host/controller';
import type { WebviewToHost } from '../protocol/messages';
import { ConversationStore } from '../state/store';
import {
  createProxiedFetch,
  createProxiedWebSocketCtor,
  resolveNoProxy,
  resolveProxyUrl,
  type ProxyConfig,
} from '../util/proxy';
import { buildHtml } from './html';

const BOOTSTRAP_KEY = 'repowiki.codewikiBootstrap';
const TOKEN_KEY = 'repowiki.zreadToken';
const SETTINGS_QUERY = '@ext:repowiki.repowiki-chat';
const DEFAULT_ZREAD_MODEL = '';
const DEFAULT_ZREAD_LANG = 'en';

export interface RepoWikiViewProviderDeps {
  context: vscode.ExtensionContext;
  output: vscode.OutputChannel;
}

export class RepoWikiViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'repowiki.chatView';

  private readonly extensionUri: vscode.Uri;
  private readonly context: vscode.ExtensionContext;
  private readonly ui: HostUi;
  private controller: ChatController | undefined;
  private view: vscode.WebviewView | undefined;
  private messageDisposable: vscode.Disposable | undefined;
  private viewDisposeDisposable: vscode.Disposable | undefined;

  constructor(extensionUri: vscode.Uri, deps: RepoWikiViewProviderDeps) {
    this.extensionUri = extensionUri;
    this.context = deps.context;
    const output = deps.output;
    this.ui = {
      inputBox: (opts) =>
        Promise.resolve(
          vscode.window.showInputBox({
            prompt: opts.prompt,
            placeHolder: opts.placeHolder,
            value: opts.value,
            password: opts.password,
          }),
        ),
      confirm: async (message, confirmLabel) => {
        const picked = await vscode.window.showWarningMessage(
          message,
          { modal: true },
          confirmLabel,
        );
        return picked === confirmLabel;
      },
      openExternal: async (url) => {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      },
      openCopilotChat: async (query) => {
        await vscode.commands.executeCommand('workbench.action.chat.open', {
          query,
          isPartialQuery: true,
        });
      },
      openUrl: async (url) => {
        const openInExternal = async () => {
          try {
            await vscode.env.openExternal(vscode.Uri.parse(url));
          } catch (err2) {
            output.appendLine(`openExternal failed: ${String(err2)}`);
            throw err2;
          }
        };
        const behavior = vscode.workspace
          .getConfiguration('repowiki')
          .get<string>('linkOpenBehavior', 'simpleBrowser');
        if (behavior === 'external') {
          await openInExternal();
          return;
        }
        try {
          await vscode.commands.executeCommand('simpleBrowser.show', url);
        } catch (err) {
          output.appendLine(`simpleBrowser.show failed: ${String(err)}`);
          await openInExternal();
        }
      },
      openSettings: async () => {
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          SETTINGS_QUERY,
        );
      },
      getZreadToken: async () => {
        const secret = await this.context.secrets.get(TOKEN_KEY);
        if (secret) return secret;
        const fromSettings = vscode.workspace
          .getConfiguration('repowiki')
          .get<string>('zreadToken', '');
        if (fromSettings.trim()) return fromSettings.trim();
        const fromEnv = process.env.ZREAD_TOKEN?.trim();
        if (fromEnv) return fromEnv;
        try {
          const fromFile = (await readFile(join(homedir(), '.zread_token'), 'utf8')).trim();
          if (fromFile) return fromFile;
        } catch {
          // no ~/.zread_token file
        }
        return undefined;
      },
      storeZreadToken: async (value) => {
        await this.context.secrets.store(TOKEN_KEY, value);
      },
      log: (message) => {
        output.appendLine(message);
      },
    };
  }

  resolveWebviewView(
    view: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = view;
    const webview = view.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };
    const nonce = randomBytes(16).toString('hex');
    const scriptUri = webview
      .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'main.js'))
      .toString();
    const styleUri = webview
      .asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'style.css'))
      .toString();
    webview.html = buildHtml({
      cspSource: webview.cspSource,
      nonce,
      scriptUri,
      styleUri,
    });

    this.messageDisposable?.dispose();
    this.messageDisposable = webview.onDidReceiveMessage(async (msg: unknown) => {
      try {
        await this.ensureController().handleMessage(msg as WebviewToHost);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.ui.log(`Unhandled webview message error: ${message}`);
        if (this.view) {
          void this.view.webview.postMessage({
            type: 'error',
            conversationId: '',
            messageId: null,
            message,
            retryable: false,
          });
        }
      }
    });
    this.viewDisposeDisposable?.dispose();
    this.viewDisposeDisposable = view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
      }
      this.messageDisposable?.dispose();
      this.messageDisposable = undefined;
    });
  }

  newConversation(): void {
    void this.ensureController().handleMessage({ type: 'newConversation' });
  }

  async requestSetToken(): Promise<void> {
    await this.ensureController().handleMessage({ type: 'setZreadToken' });
  }

  dispose(): void {
    this.messageDisposable?.dispose();
    this.messageDisposable = undefined;
    this.viewDisposeDisposable?.dispose();
    this.viewDisposeDisposable = undefined;
    this.view = undefined;
    this.controller?.dispose();
    this.controller = undefined;
  }

  private ensureController(): ChatController {
    if (this.controller) {
      return this.controller;
    }
    const bootstrapStore: BootstrapStore = {
      get: async () => {
        const record = this.context.globalState.get<BootstrapRecord>(BOOTSTRAP_KEY);
        return record ? { ...record } : undefined;
      },
      set: async (record) => {
        await this.context.globalState.update(BOOTSTRAP_KEY, record);
      },
    };
    const getProxyConfig = (): ProxyConfig => {
      const repowiki = vscode.workspace.getConfiguration('repowiki');
      const http = vscode.workspace.getConfiguration('http');
      const configured = repowiki.get<string>('proxy', '') || http.get<string>('proxy', '');
      const noProxy: string | string[] =
        repowiki.get<string>('noProxy', '') || http.get<string | string[]>('noProxy', '');
      return { url: resolveProxyUrl(configured), noProxy: resolveNoProxy(noProxy) };
    };
    const proxiedFetch = createProxiedFetch(getProxyConfig);
    this.controller = new ChatController({
      store: new ConversationStore(this.context.workspaceState),
      backends: {
        deepwiki: new DeepWikiBackend({
          fetch: proxiedFetch,
          WebSocket: createProxiedWebSocketCtor(getProxyConfig),
        }),
        codewiki: new CodeWikiBackend({ cache: bootstrapStore, fetch: proxiedFetch }),
        zread: new ZreadBackend({ fetch: proxiedFetch }),
      },
      attachments: new VscodeAttachmentProvider({
        getMaxReadBytes: () =>
          vscode.workspace
            .getConfiguration('repowiki')
            .get<number>('maxAttachmentBytes', 8 * 1024 * 1024),
      }),
      ui: this.ui,
      config: {
        getZreadModel: () =>
          vscode.workspace
            .getConfiguration('repowiki')
            .get<string>('zreadModel', DEFAULT_ZREAD_MODEL),
        getZreadLang: () =>
          vscode.workspace
            .getConfiguration('repowiki')
            .get<string>('zreadLang', DEFAULT_ZREAD_LANG),
        getDefaultBackend: () =>
          vscode.workspace
            .getConfiguration('repowiki')
            .get<BackendId>('defaultBackend', 'deepwiki'),
        getDefaultMode: () =>
          vscode.workspace
            .getConfiguration('repowiki')
            .get<DeepWikiMode>('defaultMode', 'fast'),
        getTimeoutMs: (backend: BackendId, mode: DeepWikiMode) => {
          const cfg = vscode.workspace.getConfiguration('repowiki');
          if (backend === 'zread') {
            return cfg.get<number>('zreadTimeoutSeconds', 300) * 1000;
          }
          if (backend === 'deepwiki') {
            if (mode === 'deep') return cfg.get<number>('deepTimeoutSeconds', 300) * 1000;
            if (mode === 'codemap') return cfg.get<number>('codemapTimeoutSeconds', 300) * 1000;
          }
          return cfg.get<number>('fastTimeoutSeconds', 120) * 1000;
        },
        getHistoryLimits: () => {
          const cfg = vscode.workspace.getConfiguration('repowiki');
          return {
            maxTurns: cfg.get<number>('historyMaxTurns', 20),
            maxChars: cfg.get<number>('historyMaxChars', 64000),
          };
        },
        getHandoffLimits: () => {
          const cfg = vscode.workspace.getConfiguration('repowiki');
          return {
            maxTurns: cfg.get<number>('handoffMaxTurns', 20),
            maxChars: cfg.get<number>('handoffMaxChars', 64000),
            maxAnswerChars: cfg.get<number>('handoffMaxAnswerChars', 64000),
          };
        },
        getAttachmentLimits: () => {
          const cfg = vscode.workspace.getConfiguration('repowiki');
          return {
            maxChars: cfg.get<number>('maxAttachmentChars', 100000),
            totalChars: cfg.get<number>('maxTotalAttachmentChars', 500000),
          };
        },
      },
      post: (msg) => {
        if (this.view) {
          void this.view.webview.postMessage(msg);
        }
      },
    });
    return this.controller;
  }
}
