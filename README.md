<p align="center"><img src="web/public/logo.png" alt="Code Review Hub logo" width="96" height="96" /></p>

# code-review-hub（自动化代码评审平台）

**简体中文** | [English](README.en.md)

基于 [`ocr`](https://github.com/smallfishworld/open-code-review-svn)（open-code-review 的 SVN fork）构建的自动化代码评审平台：对 **SVN / Git** 仓库上库的每个节点（revision / commit）调用评审引擎做 AI 评审，支持手动触发单节点 / 区间评审、按人员与路径过滤的自动监控、评审报告浏览，以及邮件 / 聊天机器人通知。

- **中英文国际化**：Web 控制台完整支持**简体中文**与**英文**界面，自动识别浏览器语言并支持一键切换
- **可插拔评审引擎**：统一的 `ReviewEngine` 适配器接口（内置 OCR 和 Pi Agent），按 监控规则 → 仓库 → 全局默认 三级选择引擎
- **MCP 服务器集成**：平台统一管理 MCP 服务器（stdio / http），评审时注入引擎配置，使评审智能体可调用 MCP 工具（如 codegraph 符号检索）；连通性测试与逐任务调用审计
- **项目记忆**：按仓库沉淀六类记忆（架构 / 约定 / 坑点 / 误报抑制 / 历史修复 / 术语），评审前检索注入、评审后 LLM 蒸馏，误报反馈闭环让评审随使用越来越准
- 单进程部署：HTTP API + Web 控制台 + 任务执行器 + 仓库轮询监控 + 通知发送器
- 全部状态持久化（SQLite + 报告 JSON 文件），服务重启可恢复
- 同一套代码运行在 **Linux**、**Windows** 与 **macOS**

---

## 5 分钟上手：从 SVN / Git 提交到评审通知

选一种你正在用的仓库，验证一条完整流程：**提交代码 → 自动触发 AI 评审 → 收到报告链接**。以下以邮件为例。开始前，按下文「安装与启动」启动服务，并准备测试仓库、模型 API 和 SMTP 账号。

1. **添加仓库并配置模型。** 首次打开控制台，用 `admin` 和第 3 节的初始密码登录，按提示改密。在「仓库管理」添加仓库：**SVN** 填要监控的地址（例如 `…/trunk`）；**Git** 填远程仓库地址，并选定要监控的分支（例如 `main`）。在「LLM Provider」配置 API 地址、模型、协议和 Key，测试通过后设为默认。
2. **配置通知。** 在「通知配置」添加并启用邮件渠道，填写 SMTP 参数和测试收件人，保存后点「发送测试」。建议在独立测试实例里只启用这一个渠道：通知触发规则是全局的，符合条件的结果会发往所有已启用渠道。若收件人需要从其他设备打开报告，启动服务时将 `PUBLIC_BASE_URL` 设为他们能访问的地址；也可在「系统设置 → 公网访问地址」中配置（界面配置优先于环境变量，保存后立即生效，无需重启），页内可一键探测本机的局域网 IP。
3. **启用监控并提交测试改动。** 在「监控规则」选中仓库，轮询间隔设为 30 秒，首次回溯节点数设为 0。如需验证过滤，再填作者和路径前缀：**SVN** 使用提交者账号，**Git** 使用提交记录里的作者名（可用 `git log -1 --format=%an` 查看），不是 GitHub 用户名。两项都填时，提交必须同时匹配。启用后等一次轮询建立起点，再向受监控的 SVN 路径提交，或把 Git 提交推送到受监控的远程分支。
4. **核对报告和邮件。** 在「任务与报告」按 SVN revision（例如 `r123`）或 Git commit SHA 找到任务。评审成功后，确认测试邮箱收到邮件，并打开报告链接。没有任务就先看监控日志；任务成功但没收到邮件，就看通知日志。

> **作者白名单决定评审谁的提交；通知渠道决定发给谁。** 系统不会自动把报告发给提交者。

---

## 1. 环境要求

| 依赖 | 版本要求 | 说明 |
| --- | --- | --- |
| Node.js | 22.19+（22.x）、24.x 或 26+（CI 使用 22.23.5） | 服务与前端构建 |
| `ocr` | **>= 1.12.13**（推荐最新 `1.14.5-svn.1`） | 评审执行器；低于 1.12.13 的版本只支持 SVN 工作副本模式；**< 1.13 时 MCP 注入与项目记忆注入自动降级跳过**（评审照常执行，任务记录标注降级原因） |
| `svn` | **>= 1.9**（推荐 1.14.x） | 仅监控/评审 SVN 仓库时需要；`ocr` 用 `svn info --show-item` 探测工作副本 |
| `git` | 任意较新版本（>= 2.20） | 仅监控/评审 Git 仓库时需要 |

> 平台启动时会自动探测上述命令并打印检测报告（`GET /api/deps` 也可查询）。使用 OCR 引擎的任务需要 `ocr`，`svn`/`git` 按仓库类型条件需要；版本过低会明确提示"版本过低：需要 >= x.y"。

### 安装 `ocr`

Hub v0.2.8 的便携包已内置 [OCR v1.14.5-svn.3](https://github.com/smallfishworld/open-code-review-svn/releases/tag/v1.14.5-svn.3)。以下 npm 命令适用于从源码安装 Hub 的场景。

```bash
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1
ocr --version    # 期望输出 open-code-review v1.14.5-svn.1 ...
```

`ocr` 自身需要 LLM 配置，两种方式任选其一：

1. **推荐**：在平台 Web 控制台「LLM Provider」页配置 API 地址 / 模型 / Key 并设为默认。可在仓库设置中为仓库勾选一个或多个 Provider（多选时并发评审按负载在模型间分配，列表第一项为首选）。每个评审执行槽使用独立的 ocr HOME 和模型配置。
   - `ocr` 要求 Provider 必须带 API Key（本地免鉴权服务如 Ollama / llama-server 也一样）：未配置 Key 时评审会在启动时直接失败（可在「LLM Provider」页用「测试」提前发现）。这类服务请在 Key 中填任意占位值（服务端不校验鉴权），不要留空。
2. 不配置 Provider 时，`ocr` 回退到运行账号自己的 `~/.opencodereview/config.json`。

### 安装 SVN（Windows）

`ocr` 依赖 `svn` 的 `--show-item` 选项（SVN >= 1.9）。TortoiseSVN 自带的旧版 svn 可能不满足要求，建议安装 Apache Subversion 官方发行版并把其 `bin` 目录加入 `PATH`，例如：

```powershell
# 解压 apache-subversion-1.14.x 到 D:\tools\svn-1.14.5，然后
$env:PATH = "D:\tools\svn-1.14.5\bin;$env:PATH"
svn --version --quiet   # 1.14.5
```

Linux 直接使用发行版包：`apt install subversion` / `yum install subversion`。

macOS 使用 Homebrew：`brew install subversion`。

---

## 2. 安装与启动

本地交互式启动（`npm start`、Windows `start.cmd`、macOS `start.command` / `start.sh`、Linux `start.sh`）会在 Web 服务监听成功后自动打开默认浏览器。无图形界面、SSH、CI 或后台服务默认不打开；可设置 `OPEN_BROWSER=false` 禁用，或在具备图形环境时设置 `OPEN_BROWSER=true` 显式启用。

### 2.1 Linux

```bash
# 1) 安装依赖（以 Debian/Ubuntu 为例）
sudo apt update && sudo apt install -y subversion git
node -v                      # 需 >= 20
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

# 2) 获取代码并安装依赖
cd /opt/code-review-hub
npm ci
npm --prefix web ci

# 3) 构建（服务端 TypeScript + 前端 SPA）
npm run build

# 4) 启动
PORT=3000 DATA_DIR=/var/lib/code-review-hub npm start
```

浏览器访问 `http://<服务器地址>:3000`。

### 2.2 Windows

```powershell
# 1) 安装依赖（PowerShell，管理员）
winget install OpenJS.NodeJS.LTS
winget install Git.Git
# SVN：安装 Apache Subversion 1.14.x 并把 bin 加入 PATH（见上）
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

# 2) 获取代码并安装依赖
cd D:\code\code-review-hub
npm ci
npm --prefix web ci

# 3) 构建
npm run build

# 4) 启动
$env:PORT="3000"; $env:DATA_DIR="D:\code\code-review-hub\data"; npm start
```

浏览器访问 `http://127.0.0.1:3000`。

> Windows 上 `npm start` 通过 `node server/dist/index.js` 启动；平台内部用 `which()` 解析 `ocr.cmd`（npm 的 `.cmd` shim 需要 shell 才能执行），无需手工改脚本。

### 2.3 macOS

```bash
# 1) 安装依赖
brew install node subversion     # 或从 nodejs.org 安装 Node 22 LTS（>= 22.19）
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

# 2) 获取代码并安装依赖
cd /opt/code-review-hub
npm ci
npm --prefix web ci

# 3) 构建
npm run build

# 4) 启动
PORT=3000 DATA_DIR=/var/lib/code-review-hub npm start
```

浏览器访问 `http://127.0.0.1:3000`。

免安装打包（用与目标架构一致的 Node 在对应系统上执行，内置 Node、ocr 与 CodeGraph，目标机无需安装 Node/npm）：

```bash
npm run package:win                        # Windows x64 → dist-win/code-review-hub-win-x64-v*.zip
npm run package:mac -- --arch arm64        # macOS arm64 / x64 → dist-mac/code-review-hub-macos-<arch>-v*.tar.gz
npm run package:linux -- --arch x64        # Linux x64 / arm64 → dist-linux/code-review-hub-linux-<arch>-v*.tar.gz
```

- macOS 包内 `start.command` 可双击启动，`start.sh` 供 launchd 使用（附 plist 模板）；SVN 需目标机 `brew install subversion`。
- Linux 包可直接运行 `./start.sh`，或从固定安装目录选择以下一种 [systemd 服务模式](scripts/linux/SYSTEMD.md)：

| 模式 | 注册服务 | 核对配置后启动 |
| --- | --- | --- |
| 当前用户（无需 sudo） | `./install-service.sh --user` | `systemctl --user enable --now code-review-hub` |
| 系统（专用非 root 账号） | `sudo ./install-service.sh --system` | `sudo systemctl enable --now code-review-hub` |

服务默认只监听 `127.0.0.1:3000`，不会自动打开浏览器。首次启用前编辑脚本提示的 `service.env`，确认 `HOST`、`PORT` 和 `DATA_DIR`。从便携模式迁移时先停旧进程、备份整个数据目录并指定原路径；不要让两个实例共用数据库。
- Windows 包内 `start.cmd` 可双击启动，`start-background.cmd` 供后台运行。

### 2.4 GitHub Actions 自动打包发布流水线

仓库已配置 `.github/workflows/ci.yml`（持续集成）与 `.github/workflows/release.yml`（多平台自动发布）：

1. 如需自定义本次发布亮点，在 [`CHANGELOG.md`](CHANGELOG.md) 中新增 `## [X.Y.Z] - YYYY-MM-DD` 章节（含 `### English` 与 `### 简体中文` 小节）。
2. 推送语义化版本标签（例如 `git tag v0.2.0 && git push origin v0.2.0`），或在 GitHub Actions 页面手动触发 **Release** 工作流。
3. 流水线将自动完成：
   - 运行 lint、单元测试与构建校验；
   - 并行打包 **Windows x64**、**macOS arm64**、**macOS x64**、**Linux x64**、**Linux arm64** 五套免安装包；
   - 生成 `SHA256SUMS.txt` 校验文件，并通过 `scripts/generate-release-notes.mjs` 自动生成规范的**中英文双语 Release Note**；
   - 自动创建并发布 GitHub Release，附带全部软件包与校验和。

### 2.5 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址（内网部署可改为具体网卡地址） |
| `HTTPS_CERT_FILE`、`HTTPS_KEY_FILE` | 未设置 | HTTPS 证书链和私钥的 PEM 文件路径，必须成对设置。未设置时沿用 HTTP。 |
| `REVIEW_MAX_CONCURRENCY` | `4` | 服务实例同时运行的评审任务总上限 |
| `DATA_DIR` | `<当前目录>/data` | 数据目录：SQLite、加密密钥、报告、工作副本/克隆、`ocr-home` |
| `AUTH_REQUIRED` | `true` | 设为 `false` 可关闭管理员口令鉴权（仅限受信环境） |
| `PUBLIC_BASE_URL` | `http://localhost:<PORT>` | 通知中"报告链接"使用的外部地址，部署后请改成实际访问地址；可被「系统设置 → 公网访问地址」覆盖（界面配置优先，立即生效） |

#### 在 Chrome 安装为应用

- 本机访问 `http://localhost:3000/` 或 `http://127.0.0.1:3000/`。进入「系统设置 → 安装说明」查看当前浏览器状态和安装方法。浏览器允许时，登录页和设置中都会显示「安装应用」按钮。
- **内网 IP 的普通 HTTP 不是安全来源**，升级本身不会让 Chrome 弹出安装提示。远程使用受信任的 HTTPS 反向代理（站点根路径 `/`）或直接给 Hub 配置 HTTPS。证书须由客户端信任的 CA 签发，使用 IP 时须包含该 IP 的 SAN。仅修改 `PUBLIC_BASE_URL` 不会启用 HTTPS。
- 桌面 Chrome 如提供「⋮ → 投放、保存和分享 → 将网页安装为应用」，也可从菜单安装。「创建快捷方式」仅保存入口。已安装的应用可能不会重复提示。

以下示例为 Linux/macOS 便携包启用 HTTPS。替换成服务器实际地址和 PEM 路径，私钥放在 Web 目录外且仅服务账号可读。Windows PowerShell 用 `$env:变量名="值"` 设置相同变量后运行 `.\start.cmd`。

```sh
HOST=192.168.1.10 PUBLIC_BASE_URL=https://192.168.1.10:3000 \
HTTPS_CERT_FILE=/etc/hub/fullchain.pem HTTPS_KEY_FILE=/etc/hub/private-key.pem ./start.sh
```

重启后访问 `https://192.168.1.10:3000/`，确认没有证书警告。该端口改为只提供 HTTPS，需重新登录；若已设置「系统设置 → 公网访问地址」，也请同步更新。

数据目录结构：

```
data/
├── platform.db              # SQLite（仓库/任务/报告索引/监控/通知/引擎/MCP/记忆）
├── keys/secret.key     # AES-256-GCM 密钥文件（首次启动生成，POSIX 权限 0600）
├── reports/<task>.json # ocr 输出的评审原文
├── workcopies/<repo>/  # 每仓库的 SVN 工作副本 / Git 克隆缓存
├── memory/<repo-id>/   # 项目记忆 markdown 投影（SQLite 为准，可手工编辑后重载）
└── ocr-home/<repo-id>/ # 每仓库隔离的 ocr 配置 HOME（LLM Provider + MCP 注入）
```

备份时整体复制 `DATA_DIR` 即可（`keys/secret.key` 与 `platform.db` 必须成对保留，否则已存凭据无法解密）。

---

## 3. 初始配置

1. 首次启动后，用 `admin` 和服务器上 `DATA_DIR/initial-admin-password.txt` 中的初始密码登录。若部署时已通过 `INIT_ADMIN_PASSWORD` 提供初始密码，则使用该密码，不生成密码文件。终端和运行日志都不会显示密码。
2. 按提示立即改密（至少 8 位，包含字母和数字）。改密后初始密码失效，生成的密码文件会被删除。如果首启提示无法写入密码文件，请修复数据目录权限后重启，或通过部署环境安全地提供 `INIT_ADMIN_PASSWORD`。
3. 登录后按顺序配置：
   - **仓库管理**：新增 SVN 或 Git 仓库（保存前会做连通性验证：`svn info` / `git ls-remote`，失败不保存）。
   - **LLM Provider**：API 地址 / 模型 / 协议 / Key，设为默认；可点「测试连接」。
   - **评审引擎**：首次启动自动注册默认 ocr 引擎并设为全局默认；可按需新增引擎、按仓库 / 监控规则覆盖（详见第 6 节）。
   - **MCP 服务器**：内置 CodeGraph 默认启用。可按需注册其他服务器并绑定仓库（详见第 6 节）。
   - **通知配置**：邮件渠道、聊天机器人渠道，选择触发规则（全部完成 / 仅失败 / 仅成功）。
   - **监控规则**：轮询间隔（>= 30 秒）、人员白名单、路径前缀、回溯节点数，启用后开始轮询。
   - **手动触发 / 任务列表**：单节点或区间触发，查看任务状态与报告。失败任务可「重试」，新任务会评审同一提交或版本。报告问题可标记「误报」「已修复」或「不修复」。
   - **项目记忆**（可选）：仓库详情行点「项目记忆」进入管理页，可手工维护条目、生成项目画像、预览注入内容（详见第 6 节）。

### 3.1 登录与鉴权扩展点

平台使用用户名和密码登录，按角色控制权限。密码以 scrypt 哈希存储，会话保存在 SQLite 中。鉴权入口为 `server/src/auth/authRoutes.ts`。

---

## 4. 通知渠道对接

通知在任务到达终态（成功 / 失败）后异步发送，失败重试 3 次（退避 500ms / 1500ms），最终结果写入通知日志（渠道、任务、原因），**不影响评审任务本身**。

### 4.1 邮件（SMTP）

在「通知配置 → 邮件渠道」填写：SMTP 主机、端口（587 / 465）、是否 TLS、发件人、收件人列表（多个用逗号分隔）、用户名与口令（口令加密存储，回显为 `********`）。保存后可点「发送测试」验证。

### 4.2 聊天机器人（通用 webhook）

适用于任意企业私有聊天软件：填写机器人 webhook 地址，可选自定义请求 header（如 `Authorization`），并编辑消息模板。占位符：

| 占位符 | 含义 |
| --- | --- |
| `{{repo}}` | 仓库名称 |
| `{{node}}` | SVN revision 或 Git commit sha |
| `{{author}}` | 上库人员 |
| `{{status}}` | 任务状态（成功 / 失败） |
| `{{summary}}` | 评审摘要（失败时为错误原因） |
| `{{report_url}}` | 报告链接（基于 `PUBLIC_BASE_URL` 或「系统设置 → 公网访问地址」，界面配置优先） |

模板有两种模式：

- **纯文本模板**：渲染后包一层默认信封 `{"text": "<渲染结果>"}`。
- **整包 JSON 模板**：模板以 `{` 或 `[` 开头时，渲染结果会被 `JSON.parse` 后原样作为请求体（校验失败会在发送时报错并写入通知日志）。

示例（常见私有平台的 markdown 结构）：

```json
{
  "msgtype": "markdown",
  "markdown": {
    "content": "**代码评审** {{repo}} {{node}} {{status}}\n> 上库人员：{{author}}\n> 摘要：{{summary}}\n> [查看报告]({{report_url}})"
  }
}
```

示例（纯文本）：

```
【代码评审】{{repo}} {{node}} {{status}}
上库人员：{{author}}
摘要：{{summary}}
报告：{{report_url}}
```

### 4.3 网关推送（gateway 渠道）

通过任意实现「按收件人账号点对点推文本」契约的 REST 网关，把评审结果**点对点推送**到收件人。在「通知配置 → 网关推送」填写：

| 字段 | 说明 |
| --- | --- |
| 推送接口地址 | 接收批量推送的 URL，如网关服务的 `/api/send-batch` |
| 自定义 Header（可选） | 随请求发送的鉴权头（如网关密钥），**加密存储**，回显为 `********` |
| 标题 / 正文长度上限（可选） | 渲染后消息的截断上限；**留空不限制**，超限由网关校验并通过 `rejected` 报回 |
| 消息模板（可选） | 与机器人渠道共用占位符（见 4.2 表格）；**第一行为标题，其余为正文**，留空用默认模板 |

**推送契约**（平台 → 网关，单次批量 POST）：

```json
{
  "items": [
    { "receiverUid": "收件人账号", "title": "标题", "body": "正文", "url": "https://报告链接" }
  ]
}
```

收件人规则：成功通知发给上库人（`author`，多个用逗号分隔即批量分发）；失败告警与注册提醒发给失败策略里的管理员。响应中 `rejected` 数组非空视为失败并重试。

> 参考实现：[`hiklink_official_gateway`](../hiklink_official_gateway)（HikLink 服务号推送网关，独立仓库）——把上述契约对接到能力开放中心「发送官方账号消息」接口。部署其它 IM 的推送网关时按同一契约实现即可，平台侧无需改动。

未配置模板时使用内置纯文本模板。保存后可点「发送测试」验证 webhook 可达。

---

## 5. 评审与监控行为说明

- **手动单节点**：SVN 输入 revision 号（必须存在），Git 输入完整或短 commit sha（短 sha 需唯一）。
- **手动区间**：SVN 输入 `from`/`to` revision（`to` 超出 HEAD 会自动截断到 HEAD），Git 输入起止 commit；区间内**逐节点**创建独立评审任务（旧 → 新）。已评审过的节点默认跳过，可带 `force` 重新评审。
- **自动监控**：首次启用时以当前 HEAD 为起点（可用「回溯 N 节点」补评最近 N 个）；之后按间隔增量轮询。人员白名单与路径前缀**同时配置时为 AND 语义**；未命中的节点写入"跳过"日志并记录原因；已评审节点不重复建任务。处理位置持久化，服务重启后从上次位置继续。
- **执行并发**：同一仓库默认可并行 **2 条**评审（仓库设置中可调，设为 1 即串行），不同仓库并行，实例总上限默认 4（`REVIEW_MAX_CONCURRENCY`）。每个并行槽独占一份完整工作副本、ocr HOME 和 CodeGraph 索引（详见 6.1「隔离模型」）。
- **模型限流重试**：开启「失败自动重试」后，OCR 和 Pi 对模型限流统一退避。Pi 收到有效的 `Retry-After` 时按响应头等待（秒数或 HTTP 日期，超过 15 分钟则不自动重试）；没有可靠等待时间时，从 60 秒起指数递增，另加最多 10% 随机延迟，每次等待最多 5 分钟。等待期间可以取消，但仍占用任务槽位。明确的余额或额度耗尽、SVN 环境错误不重试；普通临时错误仍等 3 秒。退避不限制每分钟请求量，并行任务共用额度时仍需调整并发数（见 6.1「ocr 并发设置」）。
- **服务重启**：残留的 `running` 任务标记为 `failed`（原因 `service restarted`），`queued` 任务继续执行。

---

## 6. 评审引擎、MCP 服务器与项目记忆

### 6.1 评审引擎（可插拔）

- 首次启动自动注册一个默认 **ocr** 引擎并设为全局默认；「评审引擎」页可新增 / 编辑 / 启停 / 设默认 / 查看能力声明（支持的 VCS、MCP 接入方式、记忆注入方式等）。内置 OCR 和 Pi Agent 两种适配器。
- **三级选择**：任务的引擎按 监控规则级 → 仓库级 → 全局默认 解析；解析失败（引擎被删除或停用）任务**直接失败并写明原因，不静默回退**。被历史任务引用的引擎只能停用、不能删除。
- **版本门控**：每次评审前探测 `ocr --version`，低于 **1.13** 的运行时自动跳过 MCP 注入与记忆注入（评审照常执行，任务详情标注降级原因）。
- **ocr 并发设置**：编辑 ocr 引擎可设置「分组并发数」（单个任务同时评审的文件分组数，默认 8，对应 `--concurrency`）和「LLM 请求并发上限」（单个任务同时在途的模型请求数，默认 4，`0` 表示不限制，对应 `--llm-max-concurrency`）。模型服务有调用频率限制时，建议把请求上限设在 3~5，并用 `REVIEW_MAX_CONCURRENCY` 控制并行任务数——多个任务共用同一份额度。请求上限仅 SVN 分支的 ocr 支持，其余版本自动跳过，运行日志会标注降级。
- **隔离模型**：在「仓库设置」中配置评审并发数（默认 2，设为 1 串行）和评审模型池。每个运行中的任务独占一个完整工作副本、ocr HOME 和 CodeGraph 索引，副本按需创建并复用。模型可继承全局配置，或勾选一个或多个仓库 Provider：任务入队时按「该仓库当前排队/运行任务对每个模型的占用最少」分配，并记录在任务列表和详情中。失败后重试的新任务按当时的配置分配模型。并发评审可以分散到多个模型（例如 3 并发配 2 个模型 = 2+1）。服务实例总并发同时受 `REVIEW_MAX_CONCURRENCY` 限制。

#### 用 Pi Agent 评审一个仓库

1. 在「LLM Provider」中配置支持工具调用的模型、API 地址和密钥。Pi 支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。仓库模型池会跳过 Bedrock。没有兼容模型时任务会明确失败。
2. 在「评审引擎」新增 **Pi Agent**。选择测试模型，点击「实测工具调用」。测试会向所选模型发送虚构的小补丁并产生少量调用费用，不读取仓库。无需单独安装 Pi CLI 或配置用户目录。
3. 在「仓库」编辑页选择 Pi 引擎并保存，手动评审一次。可在「监控规则」覆盖仓库选择。恢复为继承或选择 OCR 即可切回，已入队任务保留原引擎。
4. 在「任务与报告」查看执行轮数、工具调用、输入和输出 Token、涉及文件数及评审意见。

每次评审在独立 Node 子进程内执行。Pi 会把补丁、选中的项目记忆和按需查询的代码上下文发送给任务绑定的模型。只开放查询补丁、读取文件、列目录、搜索代码和提交报告五个工具，不加载项目脚本、MCP 或用户 Pi 扩展。项目记忆开关控制评审前的注入。

新建引擎默认使用简体中文，最多 500 轮、3600 秒。已保存的轮数和超时设置保持不变。Git 合并提交相对第一父节点评审，SVN 按单版本评审，区间由平台逐节点展开。所有补丁块共享轮数、Token 预算和时限。模型看到的补丁带有行号。现存文件的问题必须定位到本块的新增行或上下文行，整文件删除时可省略行号。任一条目无效，整份报告退回，模型可在剩余轮数内修正后重交。同一位置、同一描述的问题合并为一条。模型只回复普通文本时会再提醒一次提交。任务失败时不会发布部分报告。

#### 使用本地模型（Ollama 等）

Pi 可以连接本机或内网的模型服务。在「LLM Provider」选择 OpenAI Chat Completions 协议，地址填服务的 base URL（如 `http://127.0.0.1:11434/v1`）；服务不校验密钥时，密钥栏填任意占位符。本地小模型与云端模型差别较大，请在 Pi 引擎表单里按实际情况设置：

- **上下文窗口（token）**：填模型实际能接收的长度，例如 8192。补丁分块、注入的记忆、工具输出和单次输出长度都随它缩小，每轮会根据提示、工具定义和对话历史估算可用余量，推理和回答共用这份预算。没有足够余量时会在请求发出前停止。默认值 128000 是按云端模型估的，小模型沿用默认值时，第一次请求就会超出窗口。
- **模型思考能力**：「自动」只按模型名识别常见系列，自定义模型名（如 `qwen3:4b`）需要手动声明。声明「支持」后才会按思考级别发送思考参数（`off` 即关闭），参数是否生效取决于服务端，可用「实测工具调用」确认；模型不认这些参数时选「不支持」。
- **输出长度上限参数**：Ollama 的 OpenAI 兼容接口只认 `max_tokens`，请选 `max_tokens`。如果服务忽略输出上限，平台会累计估算本轮的文本、推理和工具参数，超过本轮请求上限的两倍时中止并说明原因。
- **二进制或受保护文件**默认让任务失败。改为跳过后，摘要会列出跳过的文件，读取、搜索和列表工具都会排除它们。

#### Pi 补丁分块

Pi 优先保留完整文件和差异段。新建引擎默认自动拆分超大差异段，在每块容量的后 40% 内优先寻找顶层右花括号、嵌套代码块结尾或空行，找不到时按完整行拆分。相邻片段的首尾各最多 6 行、每侧最多 1 KiB 只用于补充上下文。每条变更只归属一个块，报告仍按本块行号校验。

- **升级已有引擎**时保留已保存的策略。若原来是「评审失败」，请在「评审引擎」编辑 Pi，将「超过单块上限的差异段」改为「自动拆分」并保存。此设置和最大执行轮数相互独立。
- **单块容量**填 0 时自动按上下文窗口数值的一半（字节）分块，至少 2 KiB。也可手动填写 KiB。默认窗口 128000 对应 62.5 KiB。文件头和差异段头计入容量。单行加头部也无法放下时，任务会明确失败，不会截断代码。
- **补丁采集上限**默认 3200 KiB，Git 和 SVN 在采集时执行。**补丁块数上限**默认 100。超过所设上限时整次评审失败，不会发布部分报告。
- Pi 不再给轮数、超时、上下文窗口、补丁总量、块数和单块容量设置固定最大值。请填安全整数。仍须考虑模型的实际上下文、可用内存及调用成本。手动设置过大的单块容量可能导致提示词无法放入上下文。

小窗口会产生更多补丁块。每个后续块至少预留一轮，预算不足时可提高轮数或拆分提交。

#### 查看 Pi 调用统计和调整预算

在「评审引擎」的「Pi 模型调用统计」选择引擎、模型和近 7、30 或 90 天。统计取最近 5000 条有记录的成功和失败任务，每个任务仅计最后一次尝试。统计不含工具调用测试、取消任务及没有完成任何一轮的任务。历史失败任务没有记录的部分无法补回。任务详情随每轮更新，显示已用轮数和任务上限、补丁块进度、各工具调用次数、提交失败和重复查询拦截次数。统计不保存提示词、代码或工具参数。

- 最少、平均、P95 和最多轮数只计算成功任务。P95 表示至少 95% 的成功任务在该轮数内完成。失败任务耗尽单块预算也会单独计数，可能仍有为后续块预留的轮数。
- 成功样本达到 20 条且没有轮数耗尽失败时，面板按 P95 上浮 25% 给出参考值。请检查大提交和各模型的分布，再编辑引擎保存。平台不会自动改动配置。
- 每块剩余 10 轮、5 轮时提醒模型收尾，最后一轮只提供 `submit_review`。连续第三次相同查询会被拦截，随后最多用三轮提交。连续五轮提交被拒时提前停止。通过校验后立即结束本块，无最低轮数要求。
- 「Token 预算」默认为 0（不限）。按模型上报的输入和输出量在轮次之间检查，全任务所有补丁块共享，每次重试重新计数。最后一次请求可能超出预算，模型不返回用量时无法据此限额。

### 6.2 MCP 服务器

平台启动时默认注册 [CodeGraph](https://github.com/colbymchenry/codegraph)。Git / SVN 工作副本切到目标节点后，平台先初始化或同步本地索引，再向支持 MCP 的评审引擎提供 `codegraph_explore`。查询范围限定为当前任务的工作副本。索引失败会记录原因，本次评审继续执行。

CodeGraph 随 npm 生产依赖安装，macOS 和 Windows 免安装包包含对应平台的运行时。打包时请安装 npm 可选依赖。目标机器无需单独安装 CodeGraph，评审时也无需下载运行时。管理员可在「MCP 服务器」页停用 `codegraph`。

- **配置方式**（「MCP 服务器」页）：填写名称、传输类型与连接配置——
  - `stdio`：启动命令 + 参数（空格分隔）+ 可选环境变量（JSON），例如 `codegraph` + `serve --mcp`；
  - `http`：URL + 可选请求头（JSON，可放鉴权 token）。
- **作用域**：全局（所有仓库生效）或绑定单个仓库；评审时收集「全局启用 + 本仓库绑定启用」一并注入。
- **工具白名单**（可选）：ocr 引擎不支持按工具过滤，白名单会以「未强制执行」标注在任务审计中（引擎支持时会强制）。
- **连通性测试**：页内一键测试，stdio 完成 MCP initialize 握手并枚举 tools/list；http 按 Streamable HTTP 语义调用。测试展示工具清单，不改注册表。
- **审计**：每次评审的任务详情展示注入了哪些服务器、白名单是否强制、引擎上报的工具调用统计（引擎未上报时显式标注）。
- **脱敏**：headers / env 中的鉴权值在列表与详情接口回显为 `********`，完整值仅用于注入与测试。
- **⚠️ 风险提示**：MCP 服务器以平台服务账号的权限执行任意命令（stdio）或访问网络地址（http），**仅应添加可信来源的 MCP**；配置接口仅管理员可用。

### 6.3 项目记忆

按仓库沉淀可复用的评审知识，让同一工程的评审随使用次数增多而更准、更快。

- **六类记忆**：architecture（架构）/ convention（约定）/ pitfall（坑点）/ suppression（误报抑制）/ history（历史修复）/ glossary（术语）。
- **双存储**：SQLite（含 FTS5 trigram 全文索引，支持中文检索）为准；`data/memory/<repo-id>/` 下按类型组织的 markdown 为投影，可手工编辑后点「重载 markdown」生效。
- **评审前注入**：平台采集本次变更文件（svn / git diff），按作用范围和全文检索召回，优先提供变更文件对应的「不修复」记录。其余条目按置信度、时间新近度和命中次数排序，按 1500 token 的条目预算选取，经 ocr `--background-file` 注入。命中条目与计数可在任务详情查看。仓库无记忆或引擎不支持时评审照常执行。
- **反馈闭环**：误报按指纹（文件前缀 + 类型 + 描述归一化）聚合进 suppression 记忆，同一模式每累计 3 次确认，置信度增加 0.1。「已修复」生成 history 记忆。「不修复」须填写理由（最多 500 字符），生成 pitfall 记忆。后续评审召回该记录时，由模型结合原理由核对现状，并在有证据表明条件实质变化时重新报告。
- **确定性抑制**：报告入库前按 suppression 指纹过滤，命中的 issue 默认不展示于报告与通知（报告详情可展开审计），不依赖引擎是否遵从注入提示。
- **记忆查询 MCP 桥**（内置 `memory.query` 服务器）：ocr ≥ 1.13 且引擎支持 MCP 时，评审 agent 可在循环中**按需查询**记忆（`memory_search` / `memory_get` / `memory_stats` 三个只读工具），例如"这个模块以前有什么已确认的误报"。桥以只读方式访问记忆库，仓库作用域由平台强制注入，无需配置；不想启用时在「MCP 服务器」页停用名为 `memory.query` 的记录即可。
- **评审后蒸馏**：评审成功后异步调用 LLM 提炼候选记忆（每次至多 5 条，与既有条目按标题归一化合并），失败仅记日志、不影响任务。
- **演化治理**：90 天未命中且低置信度的条目自动归档；每完成 20 次评审合并重复条目；「生成项目画像」按钮可对新仓库冷启动（扫描工作副本产出架构 / 约定基础记忆，可重复执行为更新）。
- **降级**：环境缺少 FTS5 / trigram 时全文检索自动降级为 LIKE（记忆页有提示）；置信度 < 0.3 的条目不参与召回。

---

## 7. 跨平台冒烟验证

`scripts/smoke.mjs` 会自建临时 SVN / Git 仓库、本地 webhook 接收器与本地 SMTP stub，驱动一个运行中的平台实例走完整流程（10 个阶段、43 项检查）：

1. 启动与依赖检查、首次设置口令、登录鉴权
2. LLM Provider 配置（可选）
3. 通知渠道（聊天 + 邮件）测试发送
4. 配置 SVN / Git 仓库
5. 手动单节点（SVN r2 / Git sha）与 SVN 区间评审
6. 报告读取
7. 通知投递（webhook + SMTP 均收到，且包含仓库名）
8. 自动监控（作者 + 路径过滤命中 / 跳过）
9. 触发规则（仅失败 / 仅成功）与失败通知
10. 服务重启恢复（可选，需由脚本托管服务进程）

```bash
# Linux（服务已另行启动）
BASE_URL=http://127.0.0.1:3000 node scripts/smoke.mjs

# 由脚本自己启动/重启服务（覆盖第 10 阶段）
SMOKE_SERVER_CMD="node server/dist/index.js" \
SMOKE_SERVER_CWD=/opt/code-review-hub \
SMOKE_DATA_DIR=/tmp/crp-smoke/data \
SMOKE_DIR=/tmp/crp-smoke/scratch \
BASE_URL=http://127.0.0.1:3996 \
node scripts/smoke.mjs
```

```powershell
# Windows
$env:PATH="D:\tools\svn-1.14.5\bin;$env:PATH"
$env:SMOKE_SERVER_CMD="node server/dist/index.js"
$env:SMOKE_SERVER_CWD="D:\code\code-review-hub"
$env:SMOKE_DATA_DIR="D:\tmp\crp-smoke\data"
$env:SMOKE_DIR="D:\tmp\crp-smoke\scratch"
$env:BASE_URL="http://127.0.0.1:3997"
node scripts/smoke.mjs
```

可选环境变量：`ADMIN_PASSWORD`（默认 `smoke-admin-123`）、`SMOKE_LLM_BASE` / `SMOKE_LLM_MODEL` / `SMOKE_LLM_KEY` / `SMOKE_LLM_PROTOCOL`（创建 Provider）、`SMOKE_TIMEOUT_MS`、`SMOKE_KEEP=1`（保留临时目录）。

已验证结果：Windows 与 WSL2 Ubuntu 均 **49/49 通过**（10 个阶段：启动检查、Provider、通知渠道、仓库、手动评审、报告、通知投递、自动监控、触发规则与失败通知、服务重启恢复）。

> 未配置 Provider 时 `ocr` 回退到运行账号的 `~/.opencodereview/config.json`；该文件不存在时评审会以
> `resolve LLM endpoint: no valid LLM endpoint configured` 失败。跨平台冒烟前请先确认运行账号下这份配置可用
> （或改用 `SMOKE_LLM_BASE` 创建 Provider）。

两套冒烟脚本都将 `SMOKE_DIR` 作为父目录，在其中创建独立的临时子目录并打印实际路径。未指定时使用系统临时目录。结束时只清理本次子目录，设置 `SMOKE_KEEP=1` 可保留它。请为测试平台单独指定 `SMOKE_DATA_DIR`。

### Pi 引擎冒烟

`scripts/smoke-pi.mjs` 不依赖真实模型：它在回环地址启动一个按脚本应答的 OpenAI 兼容服务，驱动平台走完 Pi 引擎的配置与实测、Git 与 SVN 手动评审及问题定位、通知、监控规则选择 Pi 并自动命中、切回 OCR、超时与失败通知，以及服务重启恢复（需 `SMOKE_SERVER_CMD` 托管服务进程，环境变量同上）。未安装 `svnadmin` 时跳过 SVN 阶段。

```bash
SMOKE_SERVER_CMD="node server/dist/index.js" \
SMOKE_SERVER_CWD=/opt/code-review-hub \
SMOKE_DATA_DIR=/tmp/crp-smoke-pi/data \
BASE_URL=http://127.0.0.1:3998 \
node scripts/smoke-pi.mjs
```

「切回 OCR」只核对新提交由哪个引擎接手。该阶段的 OCR 被指向一个不可达的 Provider，整个过程不会调用真实模型。

### WSL2 注意事项

- WSL 内无法访问 Windows 上绑定 `127.0.0.1` 的服务。若 LLM 端点在 Windows 主机上，可用 `scripts/tcp-forward.mjs` 转发到 `0.0.0.0`，再用 Windows 局域网 IP 访问：

  ```bash
  # Windows 侧
  node scripts/tcp-forward.mjs 3426 127.0.0.1:3425
  # WSL 侧
  SMOKE_LLM_BASE=http://<Windows 局域网 IP>:3426 ...
  ```

- 从 Windows 复制过来的 `node_modules` 含平台相关二进制（`@rollup/rollup-linux-x64-*`、`better-sqlite3`），在 WSL 中需重新安装：`rm -rf web/node_modules web/dist && npm ci && npm --prefix web ci && npm run build`。
- 用 `nohup ... &` 在独立的 `wsl -e bash -lc` 会话里启动服务会在该会话退出时被回收；冒烟时请用 `SMOKE_SERVER_CMD` 让脚本托管进程，或在同一个 shell 会话中启动并运行。

---

## 8. 开发

```bash
npm run dev        # 并行启动后端（tsx watch :3000）与前端（Vite :5173，/api 代理到 3000）
npm test           # Vitest（服务端单测 / 集成测试）
npm run lint       # ESLint（server/src、web/src）
npm run build      # 构建服务端与前端
```

目录结构：

```
server/src/
├── index.ts            # 启动：依赖检测 → DB → 引擎引导 → 队列 → 路由 → 静态 SPA
├── auth/               # 管理员口令鉴权（可替换接口层）
├── crypto/             # AES-256-GCM 凭据加密
├── db/                 # SQLite 迁移（v9：引擎/MCP/记忆）
├── deps/               # svn/git/ocr 探测与版本校验
├── engines/            # 可插拔评审引擎：类型、OCR 和 Pi 适配器、注册表、三级选择、任务执行器
├── mcp/                # MCP 注册表、注入器、连通性测试（stdio/http）
├── memory/             # 项目记忆：存储/检索/注入/反馈/蒸馏/演化/确定性抑制
├── monitor/            # 轮询、过滤、监控状态
├── notifications/      # 渠道配置、邮件/聊天适配器、发送器
├── providers/          # LLM Provider 配置与 ocr 隔离 HOME
├── repos/              # 仓库 CRUD 与连通性验证
├── tasks/              # 任务队列、ocr 进程管道、报告解析（含抑制）、手动触发
└── vcs/                # svn / git 命令封装
web/src/pages/          # 仓库 / 监控 / 触发 / 任务 / Provider / 引擎 / MCP / 记忆 / 通知 / 设置
scripts/smoke.mjs       # 跨平台端到端冒烟
openspec/               # 规格驱动开发：specs/ 主规格 + changes/ 历史变更
```

---

## 9. 常见问题

| 现象 | 处理 |
| --- | --- |
| 启动日志显示 `ocr [MISSING]` | `npm i -g @smallfishworld/open-code-review-svn@1.14.5-svn.1`，确认 `ocr --version` 可用 |
| 启动日志显示 `ocr [BROKEN] 版本过低` | 升级到 >= 1.12.13 |
| 任务详情显示引擎降级（跳过 MCP / 记忆注入） | ocr < 1.13，升级后自动恢复注入 |
| `svn [BROKEN]` 或评审报 "is not a git repository or SVN working copy" | `svn --version` 需 >= 1.9（`--show-item` 支持）；Windows 上确认 PATH 中的 svn 不是 TortoiseSVN 的旧版本 |
| 任务失败且错误含 `LLM completion error` | Provider 地址 / Key / 模型不可用；在「LLM Provider」页点「测试连接」，或检查网络 |
| 任务失败且错误含「引擎 … 已停用 / 不存在」 | 「评审引擎」页恢复该引擎或调整 仓库 / 规则级引擎绑定；平台不静默回退到其他引擎 |
| MCP「连通性测试」报启动失败 / 超时 / 协议错误 | 启动失败：确认命令在本机可执行且参数正确；超时：调大该服务器的超时秒数；协议错误：确认目标是 MCP stdio 服务器（如 `codegraph serve --mcp`） |
| 任务详情 MCP 统计显示「引擎未上报工具统计」 | 当前 ocr 版本的 JSON 输出不含工具调用统计，属预期；注入清单仍然可查 |
| 项目记忆页提示 FTS 不可用 | 当前 better-sqlite3 环境缺少 FTS5/trigram，检索已降级为 LIKE（功能可用，仅召回质量略降） |
| 通知日志显示 `failed` | 查看日志中的原因（SMTP 认证失败、webhook 返回 HTTP 4xx/5xx 等）；用「发送测试」复现 |
| 重启后需重新登录 | 会话保存在内存中，属预期行为 |
