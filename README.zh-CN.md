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
- 回答中的 Mermaid 代码块会渲染成图（按图本身宽度显示、可滚动，并带 Pan / 放大 / 缩小 / Reset 控制）
- **Mix** 模式：同一对话里每轮可切换不同仓库/后端/模式，切回旧目标时自动续用该目标自己的线程
- 每条回答底部有复制按钮，并有 **Copilot** 按钮可把回答交给 Copilot Chat 继续
- 三个后端都支持代理（扩展设置、VS Code `http.proxy` 或环境变量）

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
| `repowiki.handoffMaxTurns` | `20` | 交接给 Copilot 时携带的最大历史轮数 |
| `repowiki.handoffMaxChars` | `64000` | 交接给 Copilot 时历史内容的最大字符数 |
| `repowiki.handoffMaxAnswerChars` | `64000` | 交接给 Copilot 时当前回答的最大字符数 |
| `repowiki.maxAttachmentBytes` | `8388608` | 单个附件最多读取的字节数（默认 8 MB），超出会截断 |
| `repowiki.historyMaxTurns` | `20` | 切换后端/模式后携带的历史轮数 |
| `repowiki.historyMaxChars` | `64000` | 携带历史的最大字符数 |
| `repowiki.maxAttachmentChars` | `100000` | 单个附件最大字符数 |
| `repowiki.maxTotalAttachmentChars` | `500000` | 附件总字符上限 |

## Mix 模式

把顶栏的 **Mix** 开关向右滑（进度条变蓝）即可在同一个对话里混用不同仓库/后端：

- Mix 关闭时，仓库/后端/模式选择器就是会话配置，行为和之前完全一致。
- Mix 打开时，选择器只决定**下一轮**的目标；每条消息记录自己的目标并显示徽标。
- 每个 `仓库 + 后端 + 模式` 各自保留服务端线程（DeepWiki `query_id`、Zread `talk_id`），切回旧目标时自动续用该线程；其他目标的最近历史会带仓库/后端标注拼进上下文，受 `historyMaxTurns` / `historyMaxChars` 限制。
- Retry 和引用链接都按消息原始目标处理。
- **一轮多仓库**：Mix 模式下仓库输入框下方会多出一个输入框，可填逗号分隔的额外仓库（如 `vercel/next.js, vuejs/core`），合成一次多仓库查询；目前仅 **DeepWiki** 后端支持，引用会保留来源仓库用于跳转。

## 复制与交给 Copilot 继续

- 每条完成的回答右下角都有**复制**按钮（两个重叠方块的图标）。
- 旁边的 **Copilot** 按钮会在 Copilot Chat 输入框里预填一段 prompt（带有限制）：
  - 当前问题和回答（回答最多 `repowiki.handoffMaxAnswerChars` 字符，默认 16,000，超出会附截断说明），
  - 最近几轮历史（受 `repowiki.handoffMaxTurns` 默认 4、`repowiki.handoffMaxChars` 默认 8000 限制），
  - 回答引用的文件路径与行号。
  切到 Copilot Chat 的 **Agent** 模式后发送即可（可自行追加“按这个改代码并跑测试”等指令）。它复用当前 Copilot Chat 会话，不保证新开对话——想要干净上下文可以先新建一个 Chat。

## 通过 MCP 在 Copilot Agent 中使用 RepoWiki

`repowiki-cli` 自带 stdio MCP 服务 `repowiki-mcp`（25 个工具，覆盖 DeepWiki、CodeWiki、Zread）。安装（`pip install pyrepowiki-cli`）后在 `.vscode/mcp.json` 加：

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

然后在 Copilot Chat 的 **Agent** 模式里提问，例如：

> 用 repowiki 工具查一下这个仓库的入口实现，然后按建议修改代码并运行相关测试。

Copilot 会调用 RepoWiki 工具获取 wiki 上下文，再用自己的 agent 能力编辑文件、执行命令。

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

## 简单比较（Wiki-RAG vs 普通网页端chat）

![网页端](./fig/image1.png)

![wiki](./fig/image2.png)

网页端chat：web search功能，来源多样化，适合集思广益

wiki-RAG：专注GitHub本身，来源源码单一，适合精益求精

先广而后精，先有需求和背景而后有深入实现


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
