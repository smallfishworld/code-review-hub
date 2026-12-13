# Pi 引擎本地模型适配 接手记录（refine-pi-review-engine）

**记录日期** 2026-12-13　**变更** `refine-pi-review-engine`（已归档）　**状态** 开发与验证完成，主规范已同步（`review-engine`、`project-memory`），变更已归档；尚未提交、发布或部署。

## 工作区状态

记录时工作区位于 `main`，基线提交 `7c7162f`，本变更与 V1（`add-pi-review-engine`）的改动均未提交。接手时先 `git status --short --untracked-files=all` 核对；V1 交接记录见 [../2026-12-13-add-pi-review-engine/HANDOFF.md](../2026-12-13-add-pi-review-engine/HANDOFF.md)。

## 本轮解决的问题（对应 V1 后续工作 P0/P1）

| V1 后续工作 | 本轮结果 |
| --- | --- |
| P0 真实供应商试点 | 用本机 Ollama 的 qwen3（用户指定）完成真实模型试点：qwen3:4b-8k 全流程可用，qwen3:1.7b 不可用（见下表）。云端授权供应商仍待试点 |
| P1 报告质量 | 问题必须落在补丁行号上：带行号的差异视图 + 锚点校验 + 整份退回重提 + 重复合并。4b 复测行号全部精确命中 |
| P1 网关与大提交 | 自定义模型别名（推理声明）、Anthropic 非标准路径、非 main 分支、超大差异段拆分、不可评审内容跳过均有用例；带查询串的地址本期仍拒绝（设计决策 9） |
| P1 持续回归 | 新增 `scripts/smoke-pi.mjs`（回环脚本化模型，35 项检查）并跑通；CI 版 Node 22.23.5 全量测试通过 |
| P0 Windows 与 Linux 发行验证 | Linux 发行包在容器（Debian 12 / arm64 / Node 22.23.5）内完成构建、测试、打包、冒烟，无残留进程；Windows 仅静态核对（见下） |

## 真实模型复测（本机 Ollama 127.0.0.1:11434，数据不出本机）

引擎配置：`reasoning` 按模型声明、`contextWindow` 8192 / 4096、`maxTokensField: max_tokens`、`largeHunks: split`、`unreviewable: skip`。埋缺陷样例仓库见下方脚本目录说明。

| 项目 | 改造前（基线） | 改造后（复测） |
| --- | --- | --- |
| qwen3:4b-8k 工具实测 | 固定 30 秒，两次一次超时 | 51 秒通过（时限改为引擎超时与 120 秒的较小值）；声明后发送 `reasoning_effort=none`，该服务端不执行、思考仍在，但测试本身通过。`qwen3:1.7b` 的 `none` 可生效（思考归零） |
| qwen3:4b-8k 小补丁（7 个埋缺陷） | 156 秒，召回 3/7，行号偏 1–4 行 | 222 秒，召回 3/7（SQL 注入、句柄泄漏、折扣符号），**行号全部精确**（第 20、25、29–31 行） |
| qwen3:4b-8k 大提交（约 20 KiB / 4 个埋缺陷） | 输入 6757 Token 挤占 8k 上下文，改输出普通文本，任务失败且误报“12 轮” | **成功**：21 分钟、7 轮、6 条问题，含 3 个埋缺陷，行号精确（rule_07 ≥175 落第 54 行） |
| qwen3:4b-8k SVN 修订 | 228 秒，行号偏 9–16 行 | 322 秒，4 条问题对应 4 个埋缺陷（货币检查、SQL 注入、句柄泄漏、折扣上限），行号精确（15–16、20、25–26、29–31 行） |
| qwen3:1.7b 任意评审 | 输出不受限，持续生成占满本机推理队列 | 明确失败：`search_code` 传文件路径被拒 4 次、`submit_review` 参数缺 `issues` 被 SDK 拒收 4 次、文本回答被截断。失败信息写明轮数与截断次数 |
| 输入 Token 统计 | 漏缓存读取 | 含缓存读取 |
| 行号格式 A/B | —— | 现行格式保留：6 个 A/B 样本未复现该问题，替代方案更慢且另有误报（见下） |

**结论**：qwen3:4b-8k 在 8k 上下文、声明思考后可稳定完成评审；qwen3:1.7b 无法提交合规的结构化报告，不建议用于 Pi 引擎。行号前缀被模型当成内容的问题仅在工具实测的单行虚构补丁上偶发（A/B 中 6 样本未复现），真实评审未出现。

## 行号格式 A/B 对照

同一份工具实测请求（单行虚构补丁 `+hello`），qwen3:4b-8k 各渲染 2 次：

| 渲染 | 提交 | 把行号当内容 | 耗时 | 其他 |
| --- | --- | --- | --- | --- |
| `+1:hello`（现行，说明行号是平台标注） | 2/2，均零问题 | 0/2 | 32、24 秒 | —— |
| `+   1 \| hello`（行号+竖线沟槽） | 2/2 | 0/2 | 97、49 秒 | 1 次把 `b/example.txt` 的差异前缀当成真实路径报了问题 |
| `+1:hello`（现行渲染，原始提示词） | 2/2 | 0/2 | 94、51 秒 | —— |

结论：**保留现行 `N:` 渲染与提示词**。改造前那次「把行号前缀当内容」未在这 6 个样本中复现，属偶发；沟槽方案更慢（每行多 4–7 个字符）且引入别的误读，没有收益。样本量小（每变体 2 次），若真实使用中该问题显著，可再按本表方法复测（`format-probe.mjs` 见下）。

## 回归与验证记录

环境：macOS arm64，Node 26.13.1 与 22.23.5、Git 2.54.0、SVN 1.15.0、Pi SDK 1.10.0。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 48 个文件、483 项全部通过（Node 26 与 Node 22.23.5 各一遍） |
| `npm test -- server/src/engines/pi` | 9 个文件、102 项全部通过 |
| `npm run lint` | 0 错误（前端 15 条 React 警告，与 V1 相同） |
| `npm run build` | 通过；`server/dist/engines/pi/piWorker.js` 在产物中 |
| `scripts/smoke-pi.mjs`（tsx 运行） | 32/32 通过（初版，后加入 SVN 与超时阶段） |
| `scripts/smoke-pi.mjs`（Linux 发行包） | **35/35 通过**（Debian 12 容器、服务账号运行、含重启恢复；结束后无 server/worker 残留进程） |
| 浏览器核对 | Pi 表单 5 个新字段（桌面 + 390 像素视口）保存、编辑回显与接口一致 |
| OpenSpec | `validate --specs --strict` 3/3；`validate --archived --strict` 本变更通过（2026-11-20 两个历史归档本就缺任务勾选，与本次无关） |

### Windows 静态核对（未实机运行）

`package-win.mjs` 复制整个 `server/dist`（含编译后的 `piWorker.js`）与 `npm ls --omit=dev` 的生产依赖（`@earendil-works/pi-agent-core`、`pi-ai` 均在 `dependencies`），worker 以编译产物运行（`fromSource=false` 时不注入 tsx），`start.cmd` 前置 `vendor/ocr` 与 PATH，`smoke-pi.mjs` 的进程管理含 `taskkill` 分支。未发现缺件；实际运行验证仍需在 Windows 上执行（CI 的 `release.yml` 会在 windows-2022 打包）。

### 已知环境问题

- `@smallfishworld/open-code-review-svn@1.14.5-svn.2`（README 与三个打包脚本引用的版本）**尚未发布到 npm**：registry 上 `svn` dist-tag 指向 `1.14.5-svn.1`。容器验证按 `1.14.5-svn.1` 完成。发布后无需改代码；若版本号变动需同步 README 与打包脚本。
- `scripts/smoke.mjs` 本轮未整体重跑；其登录流程与 `smoke-pi.mjs` 共用同一实现（`INIT_ADMIN_PASSWORD` + 强制改密 + 重启后重登），已在冒烟中验证。

## 关键实现位置（在 V1 之上新增）

| 行为 | 文件 |
| --- | --- |
| 配置白名单与默认值 | `server/src/engines/pi/piConfig.ts`（`PI_DEFAULTS`） |
| 按窗口收紧各上限、完成余量、失控判定 | `server/src/engines/pi/piLimits.ts` |
| 带行号视图与锚点解析/归位 | `server/src/engines/pi/piAnchors.ts` |
| 补丁切分、跳过与拆分 | `server/src/engines/pi/piDiff.ts` |
| 提交校验、整份退回、重复合并 | `server/src/engines/pi/piTools.ts`（`validatePiReport`、`mergePiIssues`） |
| 运行时：提醒一次、输出闸、截断计数 | `server/src/engines/pi/piRuntime.ts` |
| 推理声明、`max_tokens`、端点归一化 | `server/src/engines/pi/piProvider.ts` |
| 实测沿用引擎推理设置 | `server/src/engines/pi/piEngine.ts`（`testPiProvider`）、`server/src/engines/routes.ts` |
| 记忆蒸馏端点/协议修复 | `server/src/memory/distill.ts` |
| 控制台表单 | `web/src/pages/EnginesPage.tsx`、`web/src/api/client.ts`、`web/src/i18n/{zh-CN,en}.ts` |
| Pi 冒烟脚本 | `scripts/smoke-pi.mjs`（OCR 冒烟 `scripts/smoke.mjs` 的登录流程已对齐） |

## 试点脚本与样例（一次性，已清理）

本轮试点用 `/tmp/crh-pi-pilot-20261213/scripts/`：`pilot.mjs`（驱动平台 + 捕获代理）、`sample-repo.mjs`（埋缺陷样例：7 缺陷提交、纯重构提交、约 20 KiB 大提交、SVN 仓库）、`reasoning-probe.mjs`、`token-limit-probe.mjs`、`format-probe.mjs`（行号格式 A/B）。复测数据在 `/tmp/crh-pi-pilot-20261213/work2/`，临时目录已删除；下轮可按本表重写。

## 剩余工作

| 优先级 | 方向 | 验收条件 |
| --- | --- | --- |
| P0 | 云端授权供应商试点 | 合成补丁 → 可外发样例仓库；记录协议、推理参数、费用、时延、误报漏报。不把密钥或真实代码写入交接记录 |
| P0 | Windows 发行包实机验证 | Windows 上运行 `package-win.mjs` 产物，执行 Git 与 SVN 评审、取消、超时；覆盖盘符、反斜杠、junction、taskkill，核对无遗留 worker |
| P1 | 发行依赖版本 | `1.14.5-svn.2` 发布后核对三个打包脚本与 README 的版本引用，或在发布说明中改为实际版本 |
| P2 | 需求评估 | Bedrock、MCP、断点恢复、自动修复、双引擎对照（沿用 V1 结论） |

## 排查顺序（增量）

1. 本地模型评审失败时先看失败信息：写明轮数与截断次数的是模型能力或输出上限问题；`Review rejected` 是行号不在补丁内（退回信息含有效行区间）。
2. 模型输出“停不下来”或超时：确认引擎「输出长度上限参数」是否按服务端选择（Ollama 选 `max_tokens`），以及「上下文窗口」是否按模型实际填写。
3. 提醒只发生一次：模型两次纯文本回答即结束，属预期；提高轮数救不了不提交的模型。
