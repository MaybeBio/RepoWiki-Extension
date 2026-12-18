# RepoWiki Chat

**English** | [简体中文](README.zh-CN.md)

Ask DeepWiki, CodeWiki, or Zread about any public GitHub repository from a VS Code sidebar chat.

## Features

- Three backends: DeepWiki (Fast / Deep / Codemap), CodeWiki, Zread
- Search by repository name or type `owner/repo`
- Streamed answers with a stop button
- Clickable citations that open the matching file and line on GitHub
- Persisted conversation history
- Attach the current file, selection, directory tree, or `git diff` as context

## Install

Requires VS Code 1.90+.

```bash
npm install
npm run build
```

Press F5 to launch the Extension Development Host, or run `npm run package` to build `repowiki-chat-<version>.vsix`.

## Zread token

1. Log in at zread.ai and run `JSON.parse(localStorage.getItem("CGX_AUTH_STORAGE")).state.token` in the console.
2. Run the command `RepoWiki Chat: Set Zread Token` and paste the token.

The token is stored in VS Code SecretStorage.

## Settings

| Setting | Default | Description |
|---|---|---|
| `repowiki.zreadModel` | empty (auto-detect) | Zread model; empty uses the model advertised by zread.ai |
| `repowiki.zreadLang` | `en` | Zread answer language |

## Commands

| Command | Description |
|---|---|
| `RepoWiki Chat: Open` | Open the chat view |
| `RepoWiki Chat: Set Zread Token` | Set the Zread token |
| `RepoWiki Chat: New Conversation` | Start a new conversation |

## Project layout

- `src/webview` — UI and Markdown rendering
- `src/host` — message routing and conversation orchestration
- `src/backends` — DeepWiki / CodeWiki / Zread clients
- `src/attachments` — context collection
- `src/state` — conversation persistence
- `tests` — vitest unit tests
