# Proposal

## Why

平台原有的生产评审路径依赖 OCR CLI。团队需要让部分 Git 和 SVN 仓库先试用支持工具调用的 Pi Agent，继续沿用现有模型池、监控、报告、通知和反馈流程，同时让已有 OCR 任务保持原有行为。

## What Changes

- 新增可选的 `pi` 适配器。管理员可配置评审语言、推理强度、总轮数、超时、记忆和规则，可用虚构补丁测试模型的工具调用能力。保留 OCR 为首次启动默认值。
- 监控规则、仓库和全局默认按原顺序选择引擎。队列在入队时为 Pi 绑定兼容模型，支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。明确配置的仓库模型池不可用时给出错误。
- 每个 Pi 任务用独立子进程评审单个节点。模型可读取当前补丁、工作副本中的受限文本和可选项目记忆。只有全部补丁块均提交有效报告后，平台才发布一份合并报告。
- 任务列表与详情展示引擎，成功任务保留本次执行的轮数、工具调用、输入与输出 Token、变更文件数。
- **BREAKING** 使用 Node.js 22 的源码部署最低版本从 22.13 提至 22.19。Node.js 24 和 26 及以上的支持范围保持不变。

## Capabilities

### New Capabilities

无。Pi 沿用现有评审引擎接口。

### Modified Capabilities

- `review-engine` 增加 Pi 注册、模型选择与探测、补丁采集、只读工具、结构化报告和失败处理要求。继续遵循 `project-memory` 的提示注入和 `mcp-integration` 的无 MCP 能力分支。

## Impact

- 服务端新增 Pi SDK 两个直接依赖，SQLite 迁移到 v21。引擎配置只保存评审参数，密钥继续由平台 Provider 管理。无需全局安装 Pi CLI。
- 管理接口扩展 `/api/engines`，新增 `POST /api/engines/:id/test`。前端改动覆盖评审引擎、仓库、监控规则和任务页面。
- 正式评审会将补丁、提交说明、启用的项目记忆及按需读取的上下文发给选中的模型。实测按钮使用虚构材料，调用真实供应商时可能计费。
- 本版不接入 Bedrock、MCP、用户扩展、自动修复、断点续跑或双引擎并跑。接手时先读 [交接记录](HANDOFF.md)，再看 [设计](design.md) 与 [实施清单](tasks.md)。
