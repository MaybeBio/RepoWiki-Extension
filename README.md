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
2. Click the **Token** button in the top bar (or run `RepoWiki Chat: Set Zread Token`) and paste the token.

Alternatively, set `repowiki.zreadToken` in Settings. The Token button stores it in VS Code SecretStorage, which is preferred.

## Settings

| Setting | Default | Description |
|---|---|---|
| `repowiki.defaultBackend` | `deepwiki` | Backend preselected in a new conversation |
| `repowiki.defaultMode` | `fast` | DeepWiki mode preselected in a new conversation |
| `repowiki.zreadModel` | empty (auto-detect) | Zread model; empty uses the model advertised by zread.ai |
| `repowiki.zreadLang` | `en` | Zread answer language |
| `repowiki.proxy` | empty | HTTP(S) proxy URL for DeepWiki, CodeWiki, and Zread (e.g. `http://127.0.0.1:7890`). Empty falls back to VS Code's `http.proxy`, then `HTTPS_PROXY`/`HTTP_PROXY` env vars |
| `repowiki.noProxy` | empty | Comma-separated hosts that bypass the proxy. Empty falls back to VS Code's `http.noProxy`, then `NO_PROXY` env vars |
| `repowiki.linkOpenBehavior` | `simpleBrowser` | Where answer/reference links open: `simpleBrowser` (VS Code built-in Simple Browser) or `external` (system default browser) |
| `repowiki.fastTimeoutSeconds` | `120` | Timeout for DeepWiki Fast mode |
| `repowiki.deepTimeoutSeconds` | `300` | Timeout for DeepWiki Deep mode |
| `repowiki.codemapTimeoutSeconds` | `300` | Timeout for DeepWiki Codemap mode |
| `repowiki.zreadTimeoutSeconds` | `300` | Timeout for Zread answers |
| `repowiki.historyMaxTurns` | `4` | Previous turns carried over when starting a new backend thread |
| `repowiki.historyMaxChars` | `8000` | Max characters of carried-over history |
| `repowiki.maxAttachmentChars` | `30000` | Max characters per attachment |
| `repowiki.maxTotalAttachmentChars` | `100000` | Max total attachment characters |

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

## Releasing

Regular pushes to `main` do not publish. Only pushing a `v*` tag triggers
`.github/workflows/publish.yml`, which runs tests/build and then
`vsce publish --oidc` (Trusted Publishing; no PAT needed).

To release a new version:

1. Set the version:

```bash
npm version 0.8.0 --no-git-tag-version
```

2. Commit it and push a matching annotated tag:

```bash
git commit -am "chore(release): v0.8.0"
git tag -a v0.8.0 -m "v0.8.0"
git push origin main --follow-tags
```

Actions then checks that the tag matches `package.json`, runs typecheck/tests/build,
and publishes to the Marketplace. Check the run at
https://github.com/MaybeBio/RepoWiki-Extension/actions.

- Tag must be `v` + the version in `package.json` (e.g. `v0.8.0`), created with `git tag -a`.
- Commit code changes before the release commit; `git commit -am` only stages tracked files.
- `npm run package` builds a local `.vsix` if you want to inspect it first.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
