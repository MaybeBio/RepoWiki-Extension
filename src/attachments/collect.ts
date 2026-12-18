import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import type { AttachmentProvider } from '../host/controller';
import { buildTreeFromPaths, EXCLUDED_GLOBS } from './format';
import { AttachmentError } from './types';
import type { AttachmentKind } from './types';

const MAX_FILE_BYTES = 512 * 1024;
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
  async collect(kind: AttachmentKind): Promise<{ label: string; content: string }[]> {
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

  private collectCurrentFile(): { label: string; content: string }[] {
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

  private collectSelection(): { label: string; content: string }[] {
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

  async collectPaths(paths: string[]): Promise<{ label: string; content: string }[]> {
    const folder = requireWorkspaceFolder();
    if (paths.length === 0) throw new AttachmentError(NO_FILES_MESSAGE);
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const results: { label: string; content: string }[] = [];
    const skipped: string[] = [];
    for (const rel of paths) {
      const uri = vscode.Uri.joinPath(folder.uri, rel);
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_FILE_BYTES) {
        skipped.push(rel);
        continue;
      }
      const bytes = await vscode.workspace.fs.readFile(uri);
      results.push({ label: rel, content: decoder.decode(bytes) });
    }
    if (skipped.length > 0) {
      void vscode.window.showWarningMessage(`Skipped files over 512KB: ${skipped.join(', ')}`);
    }
    if (results.length === 0) {
      throw new AttachmentError('All selected files exceed 512KB');
    }
    return results;
  }

  private async collectFiles(): Promise<{ label: string; content: string }[]> {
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
    if (stat.size > MAX_FILE_BYTES) {
      throw new AttachmentError('File exceeds 512KB');
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    const inWorkspace = vscode.workspace.getWorkspaceFolder(uri) !== undefined;
    const label = inWorkspace
      ? vscode.workspace.asRelativePath(uri, false)
      : uri.fsPath;
    return [{ label, content: new TextDecoder('utf-8', { fatal: false }).decode(bytes) }];
  }

  private async collectTree(): Promise<{ label: string; content: string }[]> {
    requireWorkspaceFolder();
    const uris = await vscode.workspace.findFiles('**/*', EXCLUDED_GLOBS, MAX_TREE_FILES);
    const paths = uris.map((uri) => vscode.workspace.asRelativePath(uri, false));
    return [{ label: 'Directory tree', content: buildTreeFromPaths(paths) }];
  }

  private async collectDiff(): Promise<{ label: string; content: string }[]> {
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
