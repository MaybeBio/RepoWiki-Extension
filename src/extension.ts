import * as vscode from 'vscode';
import { RepoWikiViewProvider } from './webview/viewProvider';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('RepoWiki Chat');
  const provider = new RepoWikiViewProvider(context.extensionUri, { context, output });

  context.subscriptions.push(
    output,
    provider,
    vscode.window.registerWebviewViewProvider(RepoWikiViewProvider.viewType, provider),
    vscode.commands.registerCommand('repowiki.open', () =>
      vscode.commands.executeCommand('workbench.view.extension.repowiki'),
    ),
    vscode.commands.registerCommand('repowiki.setZreadToken', () => provider.requestSetToken()),
    vscode.commands.registerCommand('repowiki.newConversation', () => provider.newConversation()),
  );
}

export function deactivate(): void {}
