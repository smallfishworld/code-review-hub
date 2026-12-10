# Changelog / 更新日志

All notable changes to **code-review-hub** will be documented in this file.
When preparing a new release, add a `## [X.Y.Z] - YYYY-MM-DD` section with `### English` and `### 简体中文` subsections — the GitHub Actions release workflow will automatically include them as the release highlights.

---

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
