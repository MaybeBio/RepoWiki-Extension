# RepoWiki Chat

[English](README.md) | **简体中文**

在 VS Code 侧边栏里，就任意公开 GitHub 仓库向 DeepWiki、CodeWiki、Zread 提问。

## 功能

- 三种后端：DeepWiki（Fast / Deep / Codemap）、CodeWiki、Zread
- 按仓库名搜索，或直接输入 `owner/repo`
- 流式回答，可随时停止
- 引用可点击，跳到 GitHub 对应文件和行号
- 多会话历史，持久化保存
- 可附加当前文件、选区、目录树、`git diff` 作为上下文

## 安装

需要 VS Code 1.90+。

```bash
npm install
npm run build
```

按 F5 启动调试；`npm run package` 生成 `repowiki-chat-<version>.vsix`。

## 配置 Zread

1. 登录 zread.ai，在控制台执行 `JSON.parse(localStorage.getItem("CGX_AUTH_STORAGE")).state.token` 取 Token。
2. 点击顶栏的 **Token** 按钮（或运行命令 `RepoWiki Chat: Set Zread Token`）粘贴。

也可以在设置里填写 `repowiki.zreadToken`；Token 按钮方式会存在 VS Code SecretStorage，更安全。

## 设置

| 设置 | 默认 | 说明 |
|---|---|---|
| `repowiki.defaultBackend` | `deepwiki` | 新对话默认后端 |
| `repowiki.defaultMode` | `fast` | 新对话默认 DeepWiki 模式 |
| `repowiki.zreadModel` | 空（自动探测） | Zread 模型；留空则使用 zread.ai 当前提供的模型 |
| `repowiki.zreadLang` | `en` | Zread 回答语言 |
| `repowiki.proxy` | 空 | DeepWiki、CodeWiki、Zread 使用的 HTTP(S) 代理地址（如 `http://127.0.0.1:7890`）；留空时回退到 VS Code 的 `http.proxy`，再回退到 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量 |
| `repowiki.noProxy` | 空 | 不走代理的主机（逗号分隔）；留空时回退到 VS Code 的 `http.noProxy` 或 `NO_PROXY` 环境变量 |
| `repowiki.linkOpenBehavior` | `simpleBrowser` | 回答和引用链接的打开方式：`simpleBrowser`（VS Code 内置 Simple Browser）或 `external`（系统默认浏览器） |
| `repowiki.fastTimeoutSeconds` | `120` | DeepWiki Fast 超时（秒） |
| `repowiki.deepTimeoutSeconds` | `300` | DeepWiki Deep 超时（秒） |
| `repowiki.codemapTimeoutSeconds` | `300` | DeepWiki Codemap 超时（秒） |
| `repowiki.zreadTimeoutSeconds` | `300` | Zread 回答超时（秒） |
| `repowiki.historyMaxTurns` | `4` | 切换后端/模式后携带的历史轮数 |
| `repowiki.historyMaxChars` | `8000` | 携带历史的最大字符数 |
| `repowiki.maxAttachmentChars` | `30000` | 单个附件最大字符数 |
| `repowiki.maxTotalAttachmentChars` | `100000` | 附件总字符上限 |

## 命令

| 命令 | 说明 |
|---|---|
| `RepoWiki Chat: Open` | 打开聊天视图 |
| `RepoWiki Chat: Set Zread Token` | 设置 Zread Token |
| `RepoWiki Chat: New Conversation` | 新建对话 |

## 结构

- `src/webview` — 界面与 Markdown 渲染
- `src/host` — 消息路由与会话编排
- `src/backends` — DeepWiki / CodeWiki / Zread 后端
- `src/attachments` — 附件收集
- `src/state` — 会话持久化
- `tests` — vitest 单元测试

## 发布

普通 push 到 `main` 不会发布，只有推送 `v*` tag 才会触发 `.github/workflows/publish.yml`，依次运行测试/构建，然后 `vsce publish --oidc` 发布到 Marketplace（Trusted Publishing，无需 PAT）。

发新版本：

1. 设置版本号：

```bash
npm version 0.8.0 --no-git-tag-version
```

2. 提交并推送与版本匹配的带注释 tag：

```bash
git commit -am "chore(release): v0.8.0"
git tag -a v0.8.0 -m "v0.8.0"
git push origin main --follow-tags
```

Actions 会校验 tag 与 `package.json` 版本一致，运行 typecheck/测试/构建，然后发布到 Marketplace。运行记录见 https://github.com/MaybeBio/RepoWiki-Extension/actions。

- tag 必须是 `v` + `package.json` 中的版本号（如 `v0.8.0`），用 `git tag -a` 创建。
- 代码改动要在 release 提交之前提交；`git commit -am` 只暂存已跟踪文件。
- 想先本地检查，可运行 `npm run package` 生成 `.vsix`。

## 许可协议

GPL-3.0-only，见 [LICENSE](LICENSE)。
