# Changelog / 更新日志

All notable changes to **code-review-hub** will be documented in this file.
When preparing a new release, add a `## [X.Y.Z] - YYYY-MM-DD` section with `### English` and `### 简体中文` subsections — the GitHub Actions release workflow will automatically include them as the release highlights.

---

## [0.4.3] - 2027-01-01

### English

- **Structured Audit Log Module (Phase 1, Schema v27)**: Upgraded `audit_log` with structured columns (`module`, `target_type`, `target_id`, `status`, `http_method`, `http_path`, `status_code`, `duration_ms`, `meta_json`, `user_agent`), 5 query indexes, historical `module` backfill, and a default **180-day retention policy** (`30–3650` days configurable, startup + daily auto-pruning logged as `system.audit_prune`). Added a global Fastify `onResponse` audit interceptor (`server/src/audit/auditInterceptor.ts`) covering all write routes in `permissions.ts` and `403` access denials with recursive secret redaction (`<= 4 KB` JSON cap), accurate `failure`/`denied` status tracking for login attempts without duplicate logging, and Fail-Open persistence.
- **Audit Log Console, Filtering & Export**: Added a dedicated `/audit-logs` page (scoped strictly to `user:manage`, linked from the sidebar and `/admin/users?tab=audit`) with 4 KPI cards, time/module/status/actor/keyword filtering, expandable inline request & redacted JSON metadata panels, pagination, retention configuration & manual prune, and formula-safe **CSV** (UTF-8 BOM) / **JSONL** exports (`audit.export` self-audited).
- **High-Risk Audit Alerting (Phase 2)**: Added `AuditAlertDispatcher` (`server/src/audit/auditAlerts.ts`) integrated with `NotificationSender.notifyAuditAlert` across all enabled `email`, `chat`, and `gateway` channels. Supports 4 configurable rules (`access_denied`, `login_brute_force` sliding window, `destructive_change`, `privilege_change`), per-key cooldown deduplication, threshold/cooldown settings on `/audit-logs`, and one-click `发送测试告警` (`POST /api/audit-logs/alerts/test`).
- **Verifier False-Positive Hardening & Priority Auto-Escalation**: Hardened `contextVerifier` / `agentVerifier` prompts with 6 explicit false-positive rejection rules (including same-function duplicate collapsing) and anti-over-downgrade guidance for newly added functions with 0 callers; coerced `attribution=false` / `factVerified=false` to `reject` and upgraded `auto` escalation with priority ordering and `stage1Hints` forwarding (verified on `libuv` adversarial benchmark: `4/4` recall, `8/8` FP rejected, `100%` F1).

### 简体中文

- **结构化审计日志模块（Phase 1，数据库迁移 v27）**：在既有 `audit_log` 表增量新增 `module`、`target_type`、`target_id`、`status`、`http_method`、`http_path`、`status_code`、`duration_ms`、`meta_json`、`user_agent` 字段与 5 条查询索引，自动回填历史记录模块，默认启用 **180 天保留策略**（支持 `30–3650` 天配置，启动与每日自动清理并写入 `system.audit_prune`）。新增全局 Fastify `onResponse` 审计拦截器（`server/src/audit/auditInterceptor.ts`），完整覆盖 `permissions.ts` 全部写路由与 `403` 越权拒绝，内置递归敏感字段脱敏（`<= 4 KB` 上限）、登录失败/禁用准确状态标记且无重复记录，并坚持 Fail-Open 不影响主业务。
- **审计日志独立控制台、多维筛选与导出**：新增 `/audit-logs` 页面（权限严格归属 `user:manage`，侧栏直达并在 `/admin/users?tab=audit` 提供跳转与徽章列），含 4 张 KPI 卡片、时间/模块/结果/操作人/关键词筛选、行展开查看请求详情与脱敏 JSON、分页、保留天数设置与立即清理，以及防公式注入的 **CSV**（UTF-8 BOM）/ **JSONL** 导出（导出动作自身入审计）。
- **高危审计事件联动通知告警（Phase 2）**：新增 `AuditAlertDispatcher`（`server/src/audit/auditAlerts.ts`）并接入 `NotificationSender.notifyAuditAlert`，支持向所有已启用的邮件 / Chat Webhook / 推送网关渠道自动推送告警；内置 4 类规则（越权拒绝 403、连续登录失败爆破、高危资源删除、权限与安全配置变更）、同类事件冷却去重、页面内策略配置以及一键 `发送测试告警`（`POST /api/audit-logs/alerts/test`）。
- **二次核对误报过滤增强（自 v0.4.2 以来已合入）**：补齐 6 类误报驳回规则（含同函数重复报告合并）与新增函数防过度降级指引，`attribution=false` / `factVerified=false` 强制归一化为 `reject`，并在 `auto` 分级升级中引入优先级排序与 `stage1Hints` 首轮结论透传（`libuv` 对抗评测：`4/4` 召回、`8/8` 误报拦截、`100%` F1）。

---

## [0.4.2] - 2027-01-01

### English

- **Post-Review LLM Verifier (Enabled by Default Across All Engines)**: Added a unified post-review LLM verification pipeline (`server/src/engines/verifier/`) that runs after engine normalization and memory suppression across all engines (`ocr`, `pi`, etc.). Defaults to **`auto`** mode (fast `context` pass over all candidates, then auto-escalating high-risk/uncertain issues to read-only `agent` verification with `read_file`/`search_code`/`list_files`/`get_file_diff`); also supports manual `context` and `agent` modes.
- **Independent Verifier Config, Fail-Open & Soft-Filtering Audit**: Added global verifier settings (`GET/PUT /api/settings/verifier` in `/settings`) with optional dedicated LLM Provider (`providerId`), risk-tiered confidence thresholds, severity downgrade (`original_severity` preserved), on-demand concise 3-part description rewrite, reasoning-model compatibility (`reasoning_effort: 'none'` forwarding when `reasoning === 'none'` and `<think>...</think>` stripping), and strict Fail-Open preservation on LLM errors/timeouts. Added per-repository override (`repo.verify_override`: inherit / `off` / `auto` / `context` / `agent`), manual re-verification (`POST /api/tasks/:id/reverify`), collapsible rejected-issue audit list with one-click restore (`POST /api/tasks/:id/issues/:issueId/restore`), and dashboard interception KPI metrics.
- **Database Migration v26**: Added `report_issue.{verify_status, verify_reason, verify_confidence, original_severity}`, `report.verify_stats`, `repo.verify_override`, and index `idx_issue_verify_status`, verified with rollback/upgrade compatibility tests including real v24 → v26 copy migration.
- **Report Table Polish & Compact 3-Part Description Parsing**: Rebalanced `.report-table` column widths on `/tasks/:id` and `/share/:token` (`min-inline-size: 340px` for descriptions, tighter padding and file column width), rendered structured `<IssueDescription>` inside the rejected-issues audit section, and updated `IssueDescription` to split compact single-line `【问题】...【原因】...【建议】...` outputs without separators.
- **Included Since v0.4.1**: Forwarded structured notification levels to push gateways and improved responsive dashboard overview layout with grouped verdict actions.

### 简体中文

- **评审后 LLM 二次核对（全引擎默认开启）**：新增统一核对流水线（`server/src/engines/verifier/`），在引擎归一化与项目记忆抑制后自动执行，默认 **`auto` 智能分级模式**（先通过 `context` 快速核对全量候选缺陷，再将高危/存疑项自动升级至只读 `agent` 深度查证，配备 `read_file`/`search_code`/`list_files`/`get_file_diff` 四个只读工具），同时支持手动切换 `context` 与 `agent` 模式。
- **独立模型配置、Fail-Open 兜底与软过滤审计**：新增全局配置接口与页面（`GET/PUT /api/settings/verifier`、`/settings`），支持指定独立核对 LLM Provider（`providerId`）、风险分层置信度阈值、严重度降级（保留 `original_severity`）、超长/非三段式描述按需精简改写，并兼容推理模型（`reasoning === 'none'` 时透传 `reasoning_effort: 'none'`、解析前剥离 `<think>...</think>` 块），核对异常/超时严格 Fail-Open 保留原始结果。支持仓库级策略覆盖（`repo.verify_override`：继承 / 关闭 / `auto` / `context` / `agent`）、手动 `重新二次核对`（`POST /api/tasks/:id/reverify`）、报告页可折叠误报拦截审计区与一键 **`恢复为有效缺陷`**（`POST /api/tasks/:id/issues/:issueId/restore`），以及看板拦截数/拦截率 KPI。
- **数据库迁移 v26**：新增 `report_issue.{verify_status, verify_reason, verify_confidence, original_severity}`、`report.verify_stats`、`repo.verify_override` 及索引 `idx_issue_verify_status`，并通过回滚/升级兼容测试及真实数据库副本 v24 → v26 迁移校验。
- **报告表列宽优化与紧凑三段式解析**：优化 `/tasks/:id` 与 `/share/:token` 的 `.report-table` 列宽（描述列保证 `min-inline-size: 340px`，收窄文件列并精简内边距）；误报拦截审计区改用结构化 `<IssueDescription>` 渲染，并增强 `IssueDescription` 支持无换行、无分隔符的紧凑单行 `【问题】...【原因】...【建议】...` 拆分。
- **v0.4.1 以来已合入变更**：向推送网关透传结构化通知级别，优化质量看板响应式总览布局与分组反馈操作。

---

## [0.4.1] - 2026-12-30

### English

- **Searchable Commit-Node Dropdown Scoped to Repository Analysis (`NodeSelect`)**: Added `GET /api/dashboard/nodes` and an editable searchable combobox showing reviewed nodes with node code, repository badge, author, date, defect count pill, and commit message summary (keyword-searchable across node, author, message, and repo name). Scoped the node-range filter exclusively to **Repository Analysis (`仓库分析`)** so **Overview (`总览大屏`)** and **My Defects (`我的缺陷`)** stay cleaner. Also resolved a SQLite alias collision on `commit_date` so tasks falling back to `created_at` sort properly by effective commit time.
- **Rebalanced 6-Column Defect Table & Denser Row Layout**: Consolidated the dashboard defect table from 8 cramped columns into 6 balanced columns (`ID`, `Source / Commit`, `File / Line`, `Severity / Type`, `Description`, `Status / Actions`). `Description` now takes the primary width (~44%+ on 1440px), long file paths split into an ellipsized directory line plus single-line bold filename with full-path hover tooltips, and vertical padding/line-height are tightened for faster scanning.

### 简体中文

- **上库节点范围仅在「仓库分析」展示，并升级为可搜索下拉（`NodeSelect`）**：新增 `GET /api/dashboard/nodes` 接口与可编辑搜索下拉组件，展示节点号、仓库徽标、提交人/日期、缺陷数及日志摘要，支持按节点/提交人/日志/仓库名关键字检索；节点范围筛选仅在 **`仓库分析`** 视角展示与生效，让 **`总览大屏`** 与 **`我的缺陷`** 更清爽；同时修复了 SQLite `commit_date` 别名冲突导致无提交时间任务排序靠后的问题。
- **缺陷明细表精简为 6 列并加宽「问题描述」、收紧行高**：将原 8 列合并优化为 `缺陷 ID`、`来源 / 提交`、`文件 / 行号`、`等级 / 类型`、`问题描述`、`状态 / 操作` 6 列，1440px 视口下「问题描述」占比提升至约 44%+；文件路径拆分为灰色单行省略目录 + 加粗单行省略文件名（hover 查看完整路径），不再出现扩展名孤字折行，并收紧行高与垂直间距提升浏览效率。

---

## [0.4.0] - 2026-12-30

### English

- **Quality Dashboard as New Default Homepage (`/dashboard`)**: Replaced `/repos` as the default landing page and post-login redirect with a responsive Quality Dashboard featuring three task-oriented views automatically mapped per account without exposing role/permission labels:
  - **Overview (`总览大屏`)**: Real-time operations strip (auto-refresh 15s/30s/60s/pause + fullscreen mode, running/queued/today completed/24h failures/active monitors), 6 KPI tiles, 3 interactive SVG donut charts (severity / status / category), commit-date trend chart, and repo/author/engine breakdown rankings.
  - **Repository Analysis (`仓库分析`)**: Stacked per-developer defect bar chart with 2x HiDPI Canvas PNG export, formatted group reminder text copy, authenticated UTF-8 BOM CSV export (with formula-injection neutralization), and a spacious searchable table with a full-viewport wide modal (`宽屏查看`).
  - **My Defects (`我的缺陷`)**: Personal defect workbench matched by configurable VCS author aliases (`user.vcs_authors`, editable inline or in Account settings) with status quick-tabs and inline feedback actions (`fixed` / `false_positive` / `wont_fix` / revoke).
- **Commit-Time & VCS Node-Range Filtering**: All dashboard time filters and trends are anchored to code commit time (`COALESCE(NULLIF(task.commit_date, ''), task.created_at)`) normalized via SQLite `julianday()`. Added `fromNode ~ toNode` filtering supporting SVN integer revisions (with optional `r` prefix) and Git SHA prefix matching/commit-time windows, plus multi-select popovers for repositories, authors, engines, severities, categories, and verdicts.
- **Dual Defect Identification (`CRH-<id>` + `fingerprint`)**: Exposed stable human-readable defect IDs (`CRH-<id>`) across the dashboard, task detail, share report page (click-to-copy), and CSV export column 1. Added DB migration v25 to persist `report_issue.fingerprint` (backfilled for historical rows), `user.vcs_authors`, and dashboard query indexes.
- **UI & Feedback Fixes**: Fixed logout redirect leaking previous dashboard view parameters across accounts, fixed share page note labels for `fixed` verdicts, aligned MultiSelect options horizontally, kept 3-column donut legends side-by-side, fixed wide modal pagination layout, prevented mid-extension file path wrapping, moved desktop toasts to top-right, and widened the sidebar slightly to prevent display name truncation.

### 简体中文

- **质量看板成为全新默认首页（`/dashboard`）**：将根路由 `/` 与登录后默认跳转从 `/repos` 调整为「质量看板」，按登录账号自动映射默认视角，且不在界面暴露任何角色/权限名称：
  - **总览大屏**：实时监测条（15/30/60 秒自动刷新/暂停 + 大屏全屏，运行中/排队中/今日完成/近24h失败/活跃监控）、6 项核心 KPI、3 个可交互原生 SVG 环形图（严重等级/处理状态/缺陷类型）、按提交日期趋势图及仓库/人员/引擎多维排行。
  - **仓库分析**：按处理状态堆叠的人员缺陷分布柱状图（支持 2x 高清 PNG 导出）、一键复制群提醒文案、带认证与公式注入防护的 UTF-8 BOM CSV 报表导出，以及支持宽屏弹窗（`宽屏查看`）的分页检索明细表。
  - **我的缺陷**：支持配置代码提交人别名（`user.vcs_authors`，支持看板内与「我的账号」页维护），默认聚焦待处理缺陷，支持行内直接标记 `已修复` / `误报` / `不修复` 与撤销。
- **代码提交时间口径与上库节点范围过滤**：时间筛选与趋势图统一按代码提交时间（`COALESCE(NULLIF(task.commit_date, ''), task.created_at)`）并通过 SQLite `julianday()` 跨时区归一化比较；新增「上库节点范围」过滤（支持 SVN 版本号及 `r` 前缀区间，Git SHA 前缀精确匹配或提交时间窗口），以及仓库/人员/引擎/等级/类型/状态六维多选筛选。
- **双 ID 缺陷体系（`CRH-<id>` + 逻辑指纹 `fingerprint`）**：在看板、任务报告详情、免登录分享页（点击复制）与导出 CSV 首列统一展示 `CRH-<id>` 缺陷编号并支持直接检索；新增数据库迁移 v25 持久化 `report_issue.fingerprint`（自动回填历史数据）、`user.vcs_authors` 及看板查询索引。
- **实测缺陷修复**：修复退出后跨账号串视图、分享页 `已标修复` 备注误显示为「误报原因」、多选下拉选项竖排、三列环形图第 3 个图例换行、宽屏弹窗底部分页遮挡、侧边栏用户名与节点占位符截断、文件路径扩展名折行以及 Toast 遮挡表格操作按钮等问题。

---

## [0.3.2] - 2026-12-29

### English

- **False-Positive Reduction & Concise 3-Part Output (`reviewGuidelines`)**: Added a unified review quality and output specification shared across OCR, Pi (`autonomous` and `legacy-chunk`), and Pi-CLI. Enforces change attribution, caller/context verification, pre-submission self-falsification, and a concise 3-part format (`【问题】` / `【原因】` / `【建议】`, ≤150 chars, no AI filler) while explicitly preserving real factual documentation and comment defects (contradictions, outdated descriptions, wrong parameter names/units/defaults).
- **OCR Focused Rules, Effort & Custom Instructions**: Extended `OcrConfig` and the Review Engines UI with `ruleMode` (`focused` by default, writing `merge_system_rule: false` to isolated `$HOME/.opencodereview/rule.json` while still letting repository-level `.opencodereview/rule.json` take precedence; switchable back to `builtin`), `--effort` (`low` / `medium` / `high`, with automatic version degradation check), and custom `instructions`.
- **Pi / Pi-CLI `retract_issue` Tool**: Added `retract_issue` in autonomous mode with monotonic draft IDs (`D1`, `D2`, …) so agents can retract disproved drafts instead of leaking them into the final report, tightened `issueSchema` descriptions, added compact guidelines for `< 8192`-token small local models, and refined the memory injection header to avoid over-fitting on candidate entries.
- **Scannable Report UI (`IssueDescription`)**: Replaced flat plain-text issue cells on Task Detail and Share Report pages with a structured renderer featuring bold lead conclusions, compact `原因` / `建议` tags, safe inline `<code>` pills (supporting both multi-line and single-line `;`/`；` outputs), and collapsible previews for long legacy descriptions.

### 简体中文

- **统一防误报红线与三段式极简输出（`reviewGuidelines`）**：为 OCR、Pi（自主与分块模式）和 Pi-CLI 建立共享评审规范，强化改动归因、先查证再报、提交前反证自查以及结论先行三段式（`【问题】`/`【原因】`/`【建议】`，≤150 字，禁 AI 套话）；明确保留真实文档与注释的事实性缺陷（与实现矛盾、过时误导、参数名/单位/默认值错误），消除主观挑刺与无依据猜测。
- **OCR 聚焦规则、审查深度与自定义规则配置**：扩展 `OcrConfig` 与 Web「评审引擎」页配置，新增「规则模式」（默认 `focused`，通过隔离 `$HOME/.opencodereview/rule.json` 替换高噪内置规则，同时自动保留仓库自带 `.opencodereview/rule.json` 的高优先级，可切回 `builtin`）、「审查深度（`--effort`: `low` / `medium` / `high`，不支持时自动降级跳过）」以及「自定义评审规则」。
- **Pi / Pi-CLI 新增 `retract_issue` 草稿撤回闭环**：自主模式新增 `retract_issue` 工具与单调自增草稿编号（`D1`/`D2`…），支持后续证伪时主动撤回已记录草稿；同步收紧工具参数 Schema、补充 `< 8192` 小窗口精简提示词，并微调记忆注入提示防止强行套用观察期条目报错。
- **报告详情与分享页可读性升级（`IssueDescription`）**：管理端任务详情与免登录分享页统一升级为分层排版，支持首行结论加粗、`原因`/`建议` 紧凑徽标、安全行内代码高亮（同时兼容多行与单行 `；`/`;` 分隔三段式），并对历史长文本自动折叠提供「展开全文 / 收起」。

---

## [0.3.0] - 2026-12-23

### English

- **Built-in Pi Autonomous Review (`mode: 'autonomous'`)**: Added node-level diff indexing with progressive `get_diff` pagination, incremental `record_issue` drafting, coverage tracking, plain-text JSON fallback, JSONL trace logging, and in-session transient retries. Existing engines keep `legacy-chunk` compatibility while new UI engines default to `autonomous`.
- **Unbundled Local Pi CLI Engine (`pi-cli`)**: Added Track 2 support for a user-installed local `pi` CLI (`@earendil-works/pi-coding-agent`) running via RPC with isolated `PI_CODING_AGENT_DIR`, Hub-managed or local-Pi credential modes, adaptive compaction `settings.json`, live draft/coverage state syncing, and zero extra bundle weight.
- **Generic MCP Integration (`stdio` & Streamable `http`)**: Enabled `config-inject` MCP support for both `pi` and `pi-cli` engines with per-call tool allowlist enforcement, persisted call/failure stats, worker `PATH` inheritance, and graceful child-process tree cleanup on cancellation.
- **200k Model & Large-Repository Hardening**: Added DB migration v23 for per-provider model capabilities (`context_window`, `max_output_tokens`, `reasoning`, `max_tokens_field`). Added turn-based Level-2 compaction (preserving parallel tool results and disabling reasoning on summaries), `.codegraph-crh-*` directory isolation, build-dir noise skipping and ReDoS protection in `search_code`, Git pre-filtering for huge lockfiles, zero-duplicate IPC diff payloads, lazy out-of-hunk line counting, adaptive 200k tool/inline thresholds, partial-coverage finding preservation with disclosure, quoted Git/CRLF SVN header parsing, and stall-detector tolerance for parallel turns.

### 简体中文

- **内置 Pi 自主评审模式（`mode: 'autonomous'`）**：新增节点级 Diff 索引与 `get_diff` 分段读取、`record_issue` 增量草稿记录、覆盖率校验、纯文本 JSON 兜底、JSONL 诊断轨迹以及会话内瞬态重试。存量引擎保持 `legacy-chunk` 兼容，Web UI 新建引擎默认启用自主评审。
- **未打包本机 Pi CLI 引擎（`pi-cli`）**：新增双轨中的第二轨道，支持通过 RPC 调用本机已安装的 `pi` CLI（`@earendil-works/pi-coding-agent`），不增加离线包体积；支持隔离 `PI_CODING_AGENT_DIR`、Hub 托管 / 本机凭据双模式、自适应压缩 `settings.json` 以及草稿/覆盖率状态实时同步。
- **通用 MCP 接入（`stdio` 与 Streamable `http`）**：为内置 `pi` 与 `pi-cli` 引擎同时开启 MCP 工具注入，支持按调用强制校验工具白名单、持久化调用与失败统计、Worker 继承 `PATH` 解析本地命令，以及取消任务时优雅回收 stdio MCP 进程树。
- **200k 大模型与大型工程深度加固**：新增数据库迁移 v23 以支持 Provider 级模型能力配置（`context_window`、`max_output_tokens`、`reasoning`、`max_tokens_field`）；实现按完整轮次切分的二级压缩（保留并行工具结果并关闭摘要推理）、`.codegraph-crh-*` 临时目录隔离、`search_code` 构建噪音目录跳过与 ReDoS 防护、Git 大体积锁文件前置过滤、IPC 零重复拷贝与惰性行号统计、200k 自适应工具/内联阈值、部分覆盖时保留已确认缺陷并披露提示、Git 引号路径/CRLF SVN 头解析以及并发多工具停滞熔断容错。

---

## [0.2.10] - 2026-12-23

### English

- New Pi engines default to 500 turns and 3600 seconds. Configure larger budgets without fixed application ceilings. Existing explicit settings remain in effect.
- Pi splits oversized Git and SVN hunks at block or line boundaries. Nearby lines help explain the change without expanding the reportable range. Set the chunk size manually or let the context window determine it.
- The final turn is reserved for submitting a report. Repeated identical queries and rejected reports have stopping rules. An optional token budget applies across chunks.
- Review Engines shows model usage, success rate, turn distribution and P95 over 7, 30 or 90 days. Task details include tool counts and progress for failed reviews.

### 简体中文

- 新建 Pi 引擎默认最多 500 轮、3600 秒。轮数、超时、上下文窗口和补丁分块参数均可按需调大，升级保留已保存的设置。
- Git 和 SVN 超大差异段优先按代码块边界拆分，必要时按行拆分。相邻代码只供参考，缺陷仍须定位在本块。单块容量可手动填写，也可随上下文窗口自动调整。
- 最后一轮只允许提交报告，重复查询和连续提交失败会提前收尾。可选 Token 预算由全部补丁块共享。
- 评审引擎页可按模型查看近 7、30 或 90 天的成功率、轮数分布、P95 和 Token 用量。任务失败后仍可查看工具调用和分块进度。

---

## [0.2.9] - 2026-12-18

### English

- Shortened desktop and webhook notification summaries (capped around 80 characters) and normalized them to Chinese with explicit defect counts and severity breakdowns (removing raw English OCR/LLM boilerplate).
- Updated `parseOcrReport` to emit clean Chinese defect counts instead of English `status`/`message` overrides.
- Tightened the Pi Engine system prompt to generate concise 1–2 sentence summaries in the configured language.
- Added the `{{issue_count}}` placeholder for notification templates.

### 简体中文

- 优化推送给桌面端与机器人渠道的通知摘要：自动控制在 80 字以内、统一为中文并明确标出缺陷总数与严重程度分布（如「发现 3 个缺陷（严重 1、高危 1、中危 1）」或「未发现缺陷」），避免出现英文冗长原文。
- 修复 OCR 报告解析时被英文 `message` / `[status]` 覆盖的问题，统一输出中文缺陷统计摘要。
- 收紧 Pi 引擎提示词，要求按配置语言输出简短直观的 1–2 句结论摘要。
- 通知模板新增 `{{issue_count}}` 占位符，可在自定义模板中直接引用缺陷个数。

## [0.2.8] - 2026-12-17

### English

- Find Chrome installation help and browser status in **Settings**. The native install action is available there and on the sign-in page when supported. Plain HTTP on LAN addresses still requires a trusted HTTPS setup for in-page installation.
- Tasks use the space left by the filters. Notification deliveries, other tables, audit and log lists now scroll within viewport-sized windows with keyboard access. The changes do not reduce the number of rows fetched.
- Linux x64 and arm64 packages now include `install-service.sh --user` and `sudo ./install-service.sh --system`, unit templates, an environment example and SYSTEMD.md. Services default to loopback, run without root and do not launch a browser. Before enabling, stop the old instance and point DATA_DIR to your complete existing data directory.
- All portable packages retain OCR v1.14.5-svn.3. This version supersedes the previously withdrawn v0.2.7.

### 简体中文

- 将 Chrome 安装说明和浏览器状态移到「系统设置」。浏览器支持时，设置和登录页均可直接「安装应用」。内网 IP 仍需可信 HTTPS 才能从页面发起安装。
- 任务列表按筛选区下方的可用高度显示。通知投递记录、其他表格、审计和日志等长列表改为窗口内滚动，支持键盘操作，不缩减查询条数。
- Linux x64、arm64 包新增用户服务和系统服务安装脚本、unit 模板、环境文件示例及 SYSTEMD.md。服务默认仅监听本机，非 root 运行，不打开浏览器。迁移前先停旧实例，将 DATA_DIR 指向原来的完整数据目录。
- 全平台继续内置 OCR v1.14.5-svn.3。版本号高于曾撤回的 v0.2.7。

## [0.2.6] - 2026-12-16

### English

- Replacement build: use the new SHA256SUMS.txt to distinguish it from the previous v0.2.6. Chrome installation now has a native action or contextual help on the sign-in page and in the sidebar. Plain LAN HTTP still cannot trigger a browser install prompt. Use localhost on the Hub computer, a trusted HTTPS proxy, or set both `HTTPS_CERT_FILE` and `HTTPS_KEY_FILE` with a certificate valid for the address.
- Bundle OpenCodeReview SVN v1.14.5-svn.3 in all five portable packages. The build downloads the native binaries from its GitHub Release and verifies their pinned SHA-256 hashes; it does not depend on npm publishing.
- Added per-engine concurrency settings for the `ocr` engine in **Review Engines**: **Concurrent file groups** (`--concurrency`, default 8) and **Max concurrent LLM requests** (`--llm-max-concurrency`, default 4, `0` = unlimited). `ocr` engines, which previously could not be edited in the console, now expose both fields; the request cap is skipped automatically on ocr builds without the flag. This bounds the request burst of a single review, which overran the per-minute quota (QPM) of rate-limited model gateways.
- With automatic retries enabled, OCR and Pi retry temporary model rate limits with cancellable exponential backoff (60 seconds initially, up to 10% added jitter, 5 minutes maximum per retry). Pi honors Retry-After on HTTP 429 and skips automatic retries for delays over 15 minutes. Explicit quota exhaustion and repository failures are not retried. File names, usage counts and recovered OCR warnings no longer trigger rate-limit retries.

### 简体中文

- 本次为替换构建，请按新版 SHA256SUMS.txt 与旧 v0.2.6 区分。登录页和侧栏新增 Chrome 原生安装入口及环境说明。内网 IP 的普通 HTTP 仍不能从页面唤起安装；本机可用 localhost，远程请使用受信任的 HTTPS 代理，或同时设置 `HTTPS_CERT_FILE` 和 `HTTPS_KEY_FILE`，证书须与访问地址匹配。
- 五个便携包升级内置 OpenCodeReview SVN 至 v1.14.5-svn.3。构建从 GitHub Release 下载各平台二进制并校验固定 SHA-256，不依赖 npm 发包。
- 「评审引擎」页新增 ocr 引擎的并发设置：「分组并发数」（对应 `--concurrency`，默认 8）和「LLM 请求并发上限」（对应 `--llm-max-concurrency`，默认 4，`0` 表示不限制）。ocr 引擎此前无法在控制台编辑，现在可修改这两项；当前 ocr 不支持请求上限参数时自动跳过。该设置约束单个评审任务的请求突发，避免超出有每分钟调用次数（QPM）限制的模型网关额度。
- 开启自动重试后，OCR 和 Pi 遇到模型临时限流时统一指数退避，等待期间可取消。初始 60 秒，另加最多 10% 的随机延迟，每次等待最多 5 分钟。Pi 优先遵守 HTTP 429 返回的 Retry-After，超过 15 分钟不自动重试。明确的额度耗尽和仓库环境错误不重试；文件名、用量数字和已恢复的 OCR 告警不再触发限流重试。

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
