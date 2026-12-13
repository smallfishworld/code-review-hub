# 验收记录

2026-12-13 在 macOS 本地完成代码复核与验收。三组 Luna 分别实现请求预算、文件与报告校验、补丁与冒烟清理。主评审补充跨层回归，复核协议转换、提示词、长行截断及混合换行等边界。

## 复现与验证

在修复前的代码副本上，三条任务队列集成测试分别复现了跳过内容出现在模型请求、混合报告未按预期重交、删除文件的无行号问题未通过 SDK 校验。另一个协议测试复现了窗口为 6144 时 Anthropic 请求带有 8192 的输出上限。四条测试均在修复版通过。

| 验收项 | 结果 |
| --- | --- |
| `npm test` | 49 个测试文件，501 项全部通过 |
| `npm run build` | 服务端和前端构建通过，Vite 提示主包超过 500 kB |
| `npm run lint` | 通过，前端有 15 条 React 告警 |
| `git diff --check` | 通过 |
| `node scripts/smoke-pi.mjs` | 两轮各 35 项全部通过。最终构建验证了 Git、SVN、行号、自动监控、切换 OCR、超时、通知和服务重启恢复。临时父目录中预置的文件内容不变 |
| `openspec validate fix-pi-review-guardrails --strict --no-interactive` | 通过，10 项任务均已完成 |

## 复测方式与范围

先运行 `npm run build`。为 `BASE_URL` 指定空闲的本机回环端口，将 `SMOKE_SERVER_CMD` 设为 `node server/dist/index.js`，为 `SMOKE_DATA_DIR` 分配空的独立目录，将 `SMOKE_DIR` 指向另一个含哨兵文件的临时父目录，再执行 Pi 冒烟脚本。默认清理后父目录仅应留下哨兵文件。运行 `npx vitest run server/src/engines/pi` 可独立复测引擎及两个冒烟脚本的失败清理。

模型协议测试使用真实 SDK 与本机脚本化服务，未调用外部模型。切回 OCR 阶段使用不可达的测试服务，预期 OCR 评审失败，该阶段验证引擎选择和 Pi 请求计数。未在 Windows 或 Linux 上实跑，未执行需要真实 OCR 模型的通用全流程冒烟。

归档前全库严格检查已有两份历史归档未完成任务，分别为 `2026-11-20-memory-mcp-bridge`（10 项）和 `2026-11-20-pluggable-engines-mcp-memory`（33 项）。本次保留原记录。
