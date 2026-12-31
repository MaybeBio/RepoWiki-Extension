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
- Mermaid code blocks in answers render as diagrams (intrinsic size, scrollable, with Pan / zoom / Reset controls)
- **Mix** mode: each turn can target a different repo/backend/mode in the same conversation, continuing each target's own thread when you switch back
- Copy button on every answer, plus **Copilot** to continue the answer in Copilot Chat
- Proxy support for all three backends (setting, VS Code `http.proxy`, or env vars)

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
| `repowiki.handoffMaxTurns` | `20` | Max previous turns included in the Copilot handoff prompt |
| `repowiki.handoffMaxChars` | `64000` | Max characters of previous turns in the Copilot handoff prompt |
| `repowiki.handoffMaxAnswerChars` | `64000` | Max characters of the current answer in the Copilot handoff prompt |
| `repowiki.maxAttachmentBytes` | `8388608` | Max bytes read per attached file before truncating (default 8 MB) |
| `repowiki.historyMaxTurns` | `20` | Previous turns carried over when starting a new backend thread |
| `repowiki.historyMaxChars` | `64000` | Max characters of carried-over history |
| `repowiki.maxAttachmentChars` | `100000` | Max characters per attachment |
| `repowiki.maxTotalAttachmentChars` | `500000` | Max total attachment characters |

## Mix mode

Slide the **Mix** switch in the top bar to the right (blue fill) to mix repositories/backends in one conversation:

- With Mix off, the selectors configure the conversation exactly as before.
- With Mix on, the selectors choose the target for the next turn only. Each message records its target and shows a badge.
- Each `repo + backend + mode` keeps its own server thread (`DeepWiki query_id`, `Zread talk_id`); switching back to an earlier target resumes that thread. Recent turns from other targets are passed as labelled context, bounded by `historyMaxTurns` / `historyMaxChars`.
- Retry and citation links use the message's original target.
- **Multi-repo turn**: in Mix mode, the extra field under the repo input accepts comma-separated additional repositories (e.g. `vercel/next.js, vuejs/core`). This is sent as a single multi-repository query and is currently supported with the **DeepWiki** backend only; references keep their source repo.

## Copy and continue in Copilot

- Every finished answer has a **copy** button at the bottom right.
- **Copilot** (next to copy) opens Copilot Chat with the answer prefilled in the input box. The prompt is bounded:
  - current question and answer (answer capped by `repowiki.handoffMaxAnswerChars`, default 16,000 characters, with a truncation note),
  - recent previous turns (bounded by `repowiki.handoffMaxTurns`, default 4, and `repowiki.handoffMaxChars`, default 8,000),
  - referenced file paths and line ranges.
  Switch the Copilot Chat mode to **Agent** and send (you can append instructions such as "apply this and run tests"). It uses the current Copilot Chat session, not a guaranteed new conversation — start a new chat first if you want a clean context.

## Use RepoWiki from Copilot Agent via MCP

`repowiki-cli` ships a stdio MCP server `repowiki-mcp` (25 tools covering DeepWiki, CodeWiki, and Zread). Install it (`pip install pyrepowiki-cli`) and add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "repowiki": {
      "type": "stdio",
      "command": "repowiki-mcp"
    }
  }
}
```

Then in Copilot Chat's **Agent** mode ask for example:

> Use the repowiki tools to check how this repository's entry point works, then apply the suggested change and run the relevant tests.

Copilot calls the RepoWiki tools for wiki context and uses its own agent tools to edit files and run commands locally.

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
