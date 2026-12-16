# Changelog / 更新日志

All notable changes to **code-review-hub** will be documented in this file.
When preparing a new release, add a `## [X.Y.Z] - YYYY-MM-DD` section with `### English` and `### 简体中文` subsections — the GitHub Actions release workflow will automatically include them as the release highlights.

---

## [Unreleased]

### English

- OCR and Pi now share retry classification and bounded exponential backoff. Pi honors Retry-After on HTTP 429. Recovered OCR warnings, file names, usage counts and explicit quota exhaustion no longer trigger rate-limit retries.

### 简体中文

- OCR 和 Pi 共用失败分类与有上限的指数退避，Pi 优先遵守 HTTP 429 返回的 Retry-After。已恢复的 OCR 警告、文件名、用量统计和明确的额度耗尽不再触发限流重试。

## [0.2.6] - 2026-12-16

### English

- Added per-engine concurrency settings for the `ocr` engine in **Review Engines**: **Concurrent file groups** (`--concurrency`, default 8) and **Max concurrent LLM requests** (`--llm-max-concurrency`, default 4, `0` = unlimited). `ocr` engines, which previously could not be edited in the console, now expose both fields; the request cap is skipped automatically on ocr builds without the flag. This bounds the request burst of a single review, which overran the per-minute quota (QPM) of rate-limited model gateways.
- Rate-limited reviews (HTTP 429 from the model gateway) are now retried when automatic retries are enabled. The hub detects the 429 on the ocr output stream — it was regularly truncated out of the task error text — and waits out the gateway's quota window (60s before the first retry, plus 60s per further retry, cancellable) instead of failing immediately as a non-retryable `review incomplete`. Other failures keep the 3s retry delay, environmental failures stay non-retryable, and the final failure log names the rate limit.

### 简体中文

- 「评审引擎」页新增 ocr 引擎的并发设置：「分组并发数」（对应 `--concurrency`，默认 8）和「LLM 请求并发上限」（对应 `--llm-max-concurrency`，默认 4，`0` 表示不限制）。ocr 引擎此前无法在控制台编辑，现在可修改这两项；当前 ocr 不支持请求上限参数时自动跳过。该设置约束单个评审任务的请求突发，避免超出有每分钟调用次数（QPM）限制的模型网关额度。
- 模型网关限流（HTTP 429）导致的评审失败改为可重试（需开启失败自动重试）。平台在 ocr 输出流上识别限流——此前 429 信息常被截出任务错误文本——并按网关的限流窗口等待（第一次重试前等 60 秒，之后每次递增 60 秒，可取消），不再当作不可重试的 `review incomplete` 直接失败。其他失败的重试间隔仍为 3 秒，环境类失败照旧不重试，最终失败日志会注明模型限流。

## [0.2.5] - 2026-12-15

### English

- Added manual report push in the Notifications console (`POST /api/notifications/push`), allowing admins to select a completed review task and push its report to a specific channel or all enabled channels with delivery status recorded in notification logs.
- Added configurable pre-review and post-review shell commands per repository (schema v22). Commands execute inside the repository workspace with `CRH_*` context environment variables (`CRH_TASK_ID`, `CRH_REPO_ID`, `CRH_REPO_NAME`, `CRH_REPO_TYPE`, `CRH_REPO_URL`, `CRH_REVIEW_NODE`, `CRH_WORKSPACE`, `CRH_HOOK_PHASE`, `CRH_REVIEW_STATUS`, `CRH_REPORT_PATH`). Hook failures are logged without blocking or failing the review task.
- Improved the public shared report page (`/share/:token`) metadata layout for long Git/SVN repository URLs: the repository field now spans a dedicated full-width top row with a bottom divider, while commit node, author, commit time, and review time align in a 4-column desktop grid that adapts cleanly to 2×2 on narrower viewports.

### 简体中文

- 通知配置页新增「手动推送任务报告」能力（`POST /api/notifications/push`），支持选择已完成的评审任务，一键推送至指定通知渠道或全部已启用渠道，并在通知日志中记录手动推送状态。
- 代码库配置新增「评审前执行命令」与「评审后执行命令」（数据库 Schema 升级至 v22），命令在仓库工作区执行并注入 `CRH_*` 上下文环境变量；评审前后命令执行失败仅记录错误日志，不阻断或影响评审任务本身。
- 优化分享报告页（`/share/:token`）超长代码库链接的元信息布局：「代码库」独占首行通栏并带底部分隔线，下方四项元信息（上库节点 / 上库人员 / 上库时间 / 评审时间）桌面端采用 4 列等宽对齐，窄屏下自动切换为 2×2 响应式排布。

## [0.2.4] - 2026-12-15

### English

- Refreshed the web console visual design with obsidian smoked-glass surfaces, sapphire-to-azure gradient primary actions, unified brand logo colors, neutral `GIT`/`SVN` repository badges, and improved form and navigation contrast.
- Added a manual dark/light theme switcher across the console sidebar, login and registration pages, and public shared report view (`/share/:token`). Dark mode is now the default instead of following the OS color scheme.
- Improved repository list layout and form control interactions.

### 简体中文

- 优化 Web 控制台视觉配色：采用低雾度深色黑曜玻璃卡片与深海蓝—冰川天蓝渐变主按钮，统一全站品牌 Logo 配色，将 `GIT` / `SVN` 标签调整为中性色以与状态徽章区分，并提升表单与导航层级对比度。
- 新增全局深色 / 浅色主题手动切换按钮（覆盖主控制台侧栏、登录/注册页及分享报告页 `/share/:token`），默认启用深色模式且不再跟随系统主题。
- 优化仓库列表响应式布局与表单交互细节。

## [0.2.3] - 2026-12-14

### English

- Sort findings by severity in review details and shared reports: Critical, High, Medium, Low, then unrated or unrecognized. Findings with the same severity keep their original order, including in existing reports.

### 简体中文

- 评审详情与分享报告的缺陷按严重、高、中、低排序，无级别或无法识别的排在末尾。同级保留原顺序，历史报告也适用。

## [0.2.2] - 2026-12-13

### English

- Bundle OpenCodeReview SVN v1.14.5-svn.2 with its SVN history-read improvements in all five portable packages. Builds use SHA-256-pinned GitHub Release binaries rather than depending on npm publication.
- Check the bundled OCR digest and version before uploading each package. Pi Agent and existing engine settings are unchanged.

### 简体中文

- 五个便携包内置 OpenCodeReview SVN v1.14.5-svn.2，带上 SVN 历史读取优化。打包从 GitHub Release 下载并校验固定的 SHA-256，不依赖该版本已发布到 npm。
- 上传前核验包内 OCR 的 SHA-256 和版本，Pi Agent 与已有引擎配置不变。

## [0.2.1] - 2026-12-13

### English

- Added Pi Agent as a review engine for Git and SVN. Select an engine at the platform, repository, or monitor-rule level and test the selected model's tool calls from the console.
- Pi supports OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages, including compatible local model servers. Configure the context window, reasoning, and output limit for your model.
- Pi uses read-only workspace tools and submits structured findings anchored to the patch. Invalid reports are returned for correction, findings on deleted files may omit line numbers, and skipped files stay out of tool results.
- Improved OCR failure diagnostics and bundled the published OCR CLI version 1.14.5-svn.1 in all portable packages.

### 简体中文

- 新增 Pi Agent 评审引擎，支持 Git 和 SVN。可在平台、仓库或监控规则层级选择引擎，并在控制台实测所选模型的工具调用。
- Pi 支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages，也可连接兼容的本地模型服务。可按模型配置上下文窗口、推理和输出上限。
- Pi 通过只读工具查看工作副本，并提交定位到补丁的结构化问题。无效报告会整份退回，整文件删除的问题可省略行号，跳过的文件不会出现在工具结果中。
- 改善 OCR 失败诊断，并在各平台便携包中内置已发布的 OCR CLI 1.14.5-svn.1。

## [0.1.1] - 2026-12-10

### English

- Added Web App Manifest (`manifest.webmanifest`), standard PWA icons (`192x192`, `512x512`, `maskable`, and `apple-touch-icon`), and light/dark `theme-color` metadata so the web console can be installed as a standalone desktop app in Chrome.
- Kept first-run administrator bootstrap credentials out of server runtime logs (`#6`).

### 简体中文

- 新增 Web App Manifest（`manifest.webmanifest`）、标准尺寸应用图标（`192×192`、`512×512`、`maskable` 及 `apple-touch-icon`）与浅/深色 `theme-color` 配置，支持在 Chrome 中将 Web 控制台安装为独立桌面应用。
- 修复首次启动管理员初始凭据输出到运行日志的安全问题（`#6`）。

## [0.1.0] - 2026-12-03

### English

- First public release of **code-review-hub**, an automated AI code review platform for SVN and Git repositories.
- Supports scheduled monitoring with author and path filters, manual single-commit and range reviews, reports, integrations with MCP servers, project memory, and email or webhook notifications.
- The web console supports English and Simplified Chinese and displays the `code-review-hub` brand in the sidebar.
- Portable packages: Windows x64, macOS Intel and Apple Silicon, and Linux x64 and ARM64. SHA-256 checksums are included.

### 简体中文

- **code-review-hub** 首次公开发布，支持 SVN 和 Git 仓库的自动化 AI 代码评审。
- 支持按作者和路径过滤的定时监控、手动单提交与区间评审、报告浏览、MCP 服务器集成、项目记忆及邮件或 Webhook 通知。
- Web 控制台支持简体中文和英文，左上角统一显示 `code-review-hub`。
- 提供 Windows x64、macOS Intel / Apple Silicon、Linux x64 / ARM64 便携包及 SHA-256 校验文件。
