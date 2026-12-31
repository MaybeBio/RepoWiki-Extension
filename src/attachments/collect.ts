import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { AttachmentProvider } from '../host/controller';
import { buildTreeFromPaths, EXCLUDED_GLOBS } from './format';
import { AttachmentError } from './types';
import type { AttachmentKind, CollectedAttachment } from './types';

// Default read cap per attached file; larger files are truncated and flagged
// so the prompt header can say so, instead of being rejected. Configurable via
// the repowiki.maxAttachmentBytes setting.
const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;

export interface VscodeAttachmentOptions {
  getMaxReadBytes?: () => number;
}
const MAX_FILES = 50000;
const MAX_TREE_FILES = 2000;
const DIFF_TIMEOUT_MS = 10000;
const DIFF_MAX_BUFFER = 5 * 1024 * 1024;

const NO_WORKSPACE_MESSAGE = 'No workspace folder open';
const NO_ACTIVE_EDITOR_MESSAGE = 'No active editor';
const NO_SELECTION_MESSAGE = 'No text selected';
const NO_FILES_MESSAGE = 'No files selected';
const DIFF_ERROR_MESSAGE = 'Cannot get git diff (not a git repo or no changes)';

function requireWorkspaceFolder(): vscode.WorkspaceFolder {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new AttachmentError(NO_WORKSPACE_MESSAGE);
  }
  return folder;
}

function runGitDiff(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, timeout: DIFF_TIMEOUT_MS, maxBuffer: DIFF_MAX_BUFFER },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export class VscodeAttachmentProvider implements AttachmentProvider {
  private readonly getMaxReadBytes: () => number;

  constructor(options: VscodeAttachmentOptions = {}) {
    this.getMaxReadBytes =
      options.getMaxReadBytes ?? (() => DEFAULT_MAX_READ_BYTES);
  }

  private maxReadBytes(): number {
    const value = this.getMaxReadBytes();
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_MAX_READ_BYTES;
  }

  async collect(kind: AttachmentKind): Promise<CollectedAttachment[]> {
    switch (kind) {
      case 'currentFile':
        return this.collectCurrentFile();
      case 'selection':
        return this.collectSelection();
      case 'files':
        return this.collectFiles();
      case 'tree':
        return this.collectTree();
      case 'diff':
        return this.collectDiff();
    }
  }

  private collectCurrentFile(): CollectedAttachment[] {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      throw new AttachmentError(NO_ACTIVE_EDITOR_MESSAGE);
    }
    const doc = editor.document;
    return [
      {
        label: vscode.workspace.asRelativePath(doc.uri, false),
        content: doc.getText(),
      },
    ];
  }

  private collectSelection(): CollectedAttachment[] {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      throw new AttachmentError(NO_ACTIVE_EDITOR_MESSAGE);
    }
    const selection = editor.selection;
    if (selection.isEmpty) {
      throw new AttachmentError(NO_SELECTION_MESSAGE);
    }
    const doc = editor.document;
    const relative = vscode.workspace.asRelativePath(doc.uri, false);
    return [
      {
        label: `${relative}:${selection.start.line + 1}-${selection.end.line + 1}`,
        content: doc.getText(selection),
      },
    ];
  }

  async listFiles(): Promise<string[]> {
    requireWorkspaceFolder();
    const uris = await vscode.workspace.findFiles('**/*', EXCLUDED_GLOBS, MAX_FILES);
    return uris.map((uri) => vscode.workspace.asRelativePath(uri, false)).sort();
  }

  async collectPaths(paths: string[]): Promise<CollectedAttachment[]> {
    const folder = requireWorkspaceFolder();
    if (paths.length === 0) throw new AttachmentError(NO_FILES_MESSAGE);
    const results: CollectedAttachment[] = [];
    for (const rel of paths) {
      const uri = vscode.Uri.joinPath(folder.uri, rel);
      const stat = await vscode.workspace.fs.stat(uri);
      const read = await this.readText(uri, stat.size);
      results.push({ label: rel, ...read });
    }
    return results;
  }

  private async readText(
    uri: vscode.Uri,
    size: number,
  ): Promise<{ content: string; truncated?: boolean }> {
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const maxBytes = this.maxReadBytes();
    if (size <= maxBytes) {
      const bytes = await vscode.workspace.fs.readFile(uri);
      return { content: decoder.decode(bytes) };
    }
    if (uri.scheme === 'file') {
      const handle = await open(uri.fsPath, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
        return { content: decoder.decode(buf.subarray(0, bytesRead)), truncated: true };
      } finally {
        await handle.close();
      }
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    return { content: decoder.decode(bytes.subarray(0, maxBytes)), truncated: true };
  }

  private async collectFiles(): Promise<CollectedAttachment[]> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Attach',
      title: 'Select a file to attach',
      defaultUri: folder?.uri,
    });
    if (!picked || picked.length === 0) {
      throw new AttachmentError(NO_FILES_MESSAGE);
    }
    const uri = picked[0];
    const stat = await vscode.workspace.fs.stat(uri);
    const read = await this.readText(uri, stat.size);
    const inWorkspace = vscode.workspace.getWorkspaceFolder(uri) !== undefined;
    const label = inWorkspace
      ? vscode.workspace.asRelativePath(uri, false)
      : uri.fsPath;
    return [{ label, ...read }];
  }

  private async collectTree(): Promise<CollectedAttachment[]> {
    requireWorkspaceFolder();
    const uris = await vscode.workspace.findFiles('**/*', EXCLUDED_GLOBS, MAX_TREE_FILES);
    const paths = uris.map((uri) => vscode.workspace.asRelativePath(uri, false));
    return [{ label: 'Directory tree', content: buildTreeFromPaths(paths) }];
  }

  private async collectDiff(): Promise<CollectedAttachment[]> {
    const folder = requireWorkspaceFolder();
    const cwd = folder.uri.fsPath;
    let output: string | undefined;
    try {
      output = await runGitDiff(cwd, ['diff', 'HEAD']);
    } catch {
      try {
        output = await runGitDiff(cwd, ['diff']);
      } catch {
        throw new AttachmentError(DIFF_ERROR_MESSAGE);
      }
    }
    if (!output || output.trim().length === 0) {
      throw new AttachmentError(DIFF_ERROR_MESSAGE);
    }
    return [{ label: 'git diff', content: output }];
  }
}
