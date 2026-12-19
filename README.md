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

Publishing runs automatically on GitHub Actions when a `v*` tag is pushed
(`.github/workflows/publish.yml`). It uses VS Code Marketplace **Trusted
Publishing (OIDC)** — no PAT is stored in the repository.

One-time setup on the publisher page
(https://marketplace.visualstudio.com/manage/publishers/maybebio →
**Trusted Publishing** → **Create**):

- Repository owner: `MaybeBio`
- Repository: `RepoWiki-Extension`
- Workflow: `publish.yml`
- Environment: leave empty

### Releasing a new version

Once your feature/fix commits are already on `main`, cutting a release is a
four-command flow:

```bash
# 1. Bump the version (updates package.json and package-lock.json)
npm version 0.8.0 --no-git-tag-version

# 2. Commit the version bump
git commit -am "chore(release): v0.8.0"

# 3. Create an annotated tag matching the version
git tag -a v0.8.0 -m "v0.8.0"

# 4. Push the branch and the tag together
git push origin main --follow-tags
```

Pushing the `v0.8.0` tag triggers `.github/workflows/publish.yml`, which:

1. verifies that the tag (`v0.8.0`) matches the `version` in `package.json`;
2. runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run build`;
3. publishes the extension with `npx @vscode/vsce publish --oidc` using
   Trusted Publishing (no `VSCE_PAT` secret needed).

No manual VSIX upload and no local `vsce publish` are required — once the tag
is pushed, the new version appears in the Marketplace after the workflow
succeeds. Watch the run at
`https://github.com/MaybeBio/RepoWiki-Extension/actions`.

Notes:

- The tag name **must** equal `v` + `package.json` `version` (the workflow
  fails early on a mismatch, e.g. tag `v0.8.0` with version `0.8.1`).
- Code changes must be committed before the release commit; `git commit -am`
  only stages tracked files.
- Use an annotated tag (`git tag -a`); `--follow-tags` only pushes annotated
  tags. If you forget it, `git push origin v0.8.0` pushes the tag directly.
- To inspect the package locally before tagging: `npm run package` produces
  `repowiki-chat-<version>.vsix`.
- Requires `@vscode/vsce` 4.x and Node.js 22+ in CI (already configured).
