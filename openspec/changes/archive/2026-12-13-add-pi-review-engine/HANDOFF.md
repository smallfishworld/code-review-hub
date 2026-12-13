# Pi Agent V1 接手记录

**记录日期** 2026-12-13　**变更** `add-pi-review-engine`　**状态** V1 代码与 macOS 本地验收完成，OpenSpec 已在本地同步主规范并归档，尚未提交、发布或部署。

## 先确认工作区

记录时工作区位于 `main`，基线为 `7c7162f`。**此提交不包含本次实现。** 代码和 OpenSpec 文档均在当前工作区，未创建提交、分支或 PR。另一位 Agent 使用独立克隆或新工作树时，先确认已经拿到这些改动。仅复制 `git diff` 会漏掉未跟踪的 Pi 模块、测试、共用工作副本模块和归档文件。

```sh
git status --short --untracked-files=all
git diff --stat
git diff --check
openspec show review-engine --type spec
```

先读 [主规范](../../../specs/review-engine/spec.md)，按需查看 [方案](proposal.md)、[技术设计与回退](design.md)、[实施清单](tasks.md) 和 [本次规范增量](specs/review-engine/spec.md)。本目录记录 V1 的交付快照。后续行为变化可独立创建 OpenSpec 变更。仓库另有 `automated-svn-code-review-tool`，与本次归档无关。

## 当前进度

| 范围 | 已完成 | 验收边界 |
| --- | --- | --- |
| 引擎与升级 | 引擎配置、启停、默认选择、能力声明、实测接口、v20 → v21 迁移 | 未改用户现有数据库或默认引擎。测试使用临时数据库 |
| 评审执行 | Git、SVN、三种模型协议、模型池、受限工具、项目记忆和分块 | 使用本地仓库与回环 HTTP 流式模拟服务。未使用真实供应商密钥或把项目代码发往外部模型 |
| 报告与故障 | 结构校验、去重、索引重建、统计、取消、超时、临时故障重试 | 未做真实 SMTP 或机器人投递验收。统计仅计算最终成功尝试 |
| 控制台 | 引擎表单、仓库与监控选项、任务引擎和统计、中英文文案 | Chrome 验证了引擎新增与编辑、实测按钮、两个选择器和任务页。仓库创建和触发由接口完成 |
| 发行运行 | macOS arm64 本机和打包版验证通过 | Windows、Linux、macOS Intel 以及 CI 使用的 Node 22.23.5 尚未在本轮实跑 |

## 接手代码入口

下表路径相对于仓库根目录。现有项目指引要求定位代码先使用已索引的 CodeGraph，再按需读取具体实现。新文件如未出现在图中，以下清单可直接定位。

| 要修改的行为 | 优先阅读 |
| --- | --- |
| 配置、权限、数据库 | `server/src/engines/{registry,routes,types}.ts`、`server/src/engines/pi/piConfig.ts`、`server/src/auth/permissions.ts`、`server/src/db/database.ts` 的 v21 |
| 任务入队与重试 | `server/src/tasks/taskQueue.ts`、`server/src/engines/{resolver,executor}.ts`、`server/src/engines/pi/piSelection.ts` |
| 检出与补丁 | `server/src/engines/reviewWorkspace.ts`、`server/src/vcs/{git,svn,processAbort}.ts`、`server/src/engines/pi/piDiff.ts`。改共享模块时同时运行 OCR 回归 |
| Pi 生命周期 | `server/src/engines/pi/` 下的 `contracts.ts`、`piEngine.ts`、`piRunner.ts`、`piWorker.ts`。先看 IPC 输入、取消和跨块预算 |
| 模型和上下文 | 同目录的 `piProvider.ts`、`piRuntime.ts`、`piTools.ts`。重点核对实际鉴权头、端点、提示内容和工具白名单 |
| 发布及恢复 | `server/src/engines/executor.ts`、`server/src/tasks/{reportService,taskQueue}.ts`。存档 JSON 含 `summary` 和 `issues`，统计在 `task.pi_stats` |
| 控制台 | `web/src/pages/{EnginesPage,ReposPage,MonitorPage,TasksPage}.tsx`、`web/src/api/client.ts`、`web/src/i18n/`、`web/src/App.css`、`web/src/App.tsx` |

## 最终验收记录

环境为 macOS arm64，Node.js 26.13.1、Git 2.54.0、SVN 1.15.0、OpenSpec 2.2.0。使用项目锁定的 Pi SDK 1.10.0。以下数字来自最后一次修改后的运行，专项测试已计入全量总数。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 44 个测试文件，418 项全部通过 |
| `npm test -- server/src/engines/pi` | 6 个文件，43 项全部通过 |
| `npm run lint` | 退出码 0。前端有 15 条 React 相关警告，涉及 Hooks、Context、组件导出等 |
| `npm run build` | 服务端 TypeScript、前端 TypeScript 与 Vite 构建通过。最终打包流程再次运行了构建 |
| `npm run package:mac -- --out <临时输出目录> --no-zip` | 自带 Node 启动成功，生产依赖和编译后 Pi worker 可用。打包脚本、模块类型和 Fastify 仍有非阻断提示 |
| Chrome 冒烟 | 工具实测和一次 Git 评审均成功。示例任务 1 轮，1 次工具调用，输入 30、输出 12 Token，1 个文件，1 条问题。390 像素视口的页面宽度为 390 像素 |
| `git diff --check` | 已跟踪文件的修改通过空白检查 |

### 快速复测

全新检出时先按根目录和 `web/` 的锁文件安装依赖。现有工作区已安装，通常可以直接运行下列命令。完整测试依赖本机可执行的 `git`、`svn` 和 `svnadmin`。

```sh
npm test -- server/src/engines/pi --reporter=verbose
npm test
npm run lint
npm run build
openspec validate review-engine --type spec --strict --no-interactive
openspec validate --archived --strict --no-interactive
```

| Pi 测试文件 | 数量 | 主要复现路径 |
| --- | ---: | --- |
| `piEngine.test.ts` | 14 | Fastify、SQLite、真实子进程、Git/SVN、Chat Completions 双轮读文件、脱敏、取消、503 重试与跨块失败 |
| `piDiff.test.ts` | 6 | 真实提交、合并基线、中文路径、SVN、补丁分块及拒绝条件 |
| `piProtocols.test.ts` | 2 | Anthropic 与 Responses 双轮 `get_diff → submit_review`，断言路径、鉴权头和工具返回内容 |
| `piProvider.test.ts` | 11 | 基础地址、带版本前缀、完整路由及自定义前缀 |
| `piRuntime.test.ts` | 3 | 轮数、环境密钥隔离和 SDK 禁止自行重试 |
| `piTools.test.ts` | 7 | 文件边界、链接、截断、敏感路径和报告校验 |

浏览器验收使用工作区外的临时脚本，未引入 Playwright 项目依赖。复测时使用全新的临时 `DATA_DIR`、仅监听回环地址，避免触碰生产数据。可参考 `piEngine.test.ts` 的 SSE 响应模拟模型。创建一个含 `example.txt` 的本地 Git 仓库，配置 Provider，在「评审引擎」新增 Pi 并修改最大轮数，实测工具调用。保存仓库的 Pi 选择，检查监控规则的继承与覆盖选项，触发该提交后查看任务及原始 JSON。不要把模拟服务返回的示例问题当作评审效果证据。

## 评审中已修正的问题

- 将模型分配与引擎解析错误分开处理，避免旧任务缺少引擎记录时丢失模型池分配。
- 去除运行时的额外轮数和超时上限。每块只携带本块变更清单，给后续块预留提交轮次。任意块未通过校验时整份报告失败。
- 移除提示中的宿主机路径，限制工具返回的文件系统错误。密钥脱敏与实际鉴权使用相同的去空白规则，补充了上游回显密钥的 401 回归。
- 修正窄屏操作区与测试结果布局，复查任务统计展示和生产包的 worker 加载。

## 后续工作

这些是下一轮建议，尚未纳入 V1 已完成任务。可并行分给不同 Agent，涉及共享执行器、数据库或 SDK 升级的改动先协调文件归属。

| 优先级 | 交接方向 | 建议验收条件 |
| --- | --- | --- |
| P0 | 真实供应商试点 | 在有授权的测试 Provider 上先发合成补丁，再用可外发的样例仓库。记录协议、模型别名、推理参数是否生效、费用、时延、误报与漏报。不得把密钥或真实代码附在交接记录里 |
| P0 | Windows 与 Linux 发行验证 | 用各自发行包执行 Git 和 SVN 评审、取消和超时。Windows 覆盖盘符、反斜杠、junction、临时目录清理和 taskkill。Linux 覆盖服务账户、临时 HOME、进程组回收及中文路径。两端均核对无遗留 worker |
| P1 | 报告质量 | 当前校验只确认文件属于本块、行号为正及范围顺序。增加删除行、文件末尾越界、跨段行号、重复问题严重度冲突的案例，再决定是否按补丁行校验和调整去重策略 |
| P1 | 网关与大提交 | 实测自定义模型别名、Anthropic 非标准路径、非 main 分支和超大单段。当前拒绝带查询串的 API 地址、含二进制或受保护路径的提交、超过 32 KiB 的单段。扩展前先定义覆盖行为 |
| P1 | 持续回归 | 将临时浏览器冒烟整理成可重复执行的测试，补上从界面实际保存监控规则、自动命中、切回 OCR、通知和重启恢复。用 CI 版本的 Node 再跑一轮 |
| P2 | 需求评估 | Bedrock、MCP、断点恢复、自动修复和双引擎对照均未实现。若要引入外部进程或写权限，先单独设计权限和跨平台进程树管理 |

> 2026-12-13 更新：除「云端授权供应商试点」与 Windows 实机验证外，上表各项已在 `refine-pi-review-engine`（本目录旁 `../2026-12-13-refine-pi-review-engine/`）完成并归档，含本机 Ollama qwen3 真实模型试点、`scripts/smoke-pi.mjs` 回归脚本与 Linux 发行包容器验证。详见该变更的 [HANDOFF.md](../2026-12-13-refine-pi-review-engine/HANDOFF.md)。

## 排查顺序

1. 引擎不可用时先区分本地能力探测与真实工具实测。前者检查 Node、SDK 和 worker，后者还依赖模型鉴权、网络及工具调用。
2. 模型选择异常时查监控规则、仓库和全局选择，再核对任务的 `engine_id / provider_id / provider_label / engine_selection_error`。已有任务绑定的模型 ID 不会因为修改全局默认值而改变。
3. 报告缺失时依次核对补丁是否被拒绝、轮数与截止时间、是否成功调用 `submit_review`、是否完成暂存发布及索引。缺失报告不能手工改成零问题。
4. 临时切回 OCR 时先改覆盖项和默认值，再处理已入队任务。数据库回退前阅读 [迁移计划](design.md#migration-plan)。
