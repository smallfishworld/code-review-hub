<p align="center"><img src="web/public/logo.png" alt="Code Review Hub logo" width="96" height="96" /></p>

# code-review-hub (Automated AI Code Review Platform)

[简体中文](README.md) | **English**

An automated AI code review platform built on [`ocr`](https://github.com/smallfishworld/open-code-review-svn) (the SVN fork of `open-code-review`): automatically invokes AI review engines for every commit/revision pushed to **SVN / Git** repositories, supporting manual single-node & range reviews, author/path-filtered automatic monitoring, web report browsing, and email / chat bot notifications.

- **Bilingual Web Console**: Full **English** and **Simplified Chinese** UI with browser language detection and one-click switching
- **Pluggable Review Engines**: Unified `ReviewEngine` adapter interface (OCR and Pi Agent included), resolved in 3-tier priority: Monitor Rule → Repository → Global Default
- **MCP Server Integration**: Centralized management of MCP servers (`stdio` / `http`) injected into the review engine so review agents can invoke MCP tools (e.g. bundled CodeGraph symbol search), with connectivity testing and per-task call auditing
- **Project Memory**: Per-repository knowledge distilled across 6 categories (architecture / convention / pitfall / suppression / history / glossary), retrieved and injected before review, LLM-distilled after review, and closed-loop false-positive suppression
- **Single-Process Deployment**: HTTP API + Web Console + Task Runner + Repository Poller + Notification Dispatcher
- **Full Persistence**: SQLite + raw JSON report files, recoverable across service restarts
- **Cross-Platform**: Runs on **Linux**, **Windows**, and **macOS** (with self-contained portable release packages for all three platforms)

---

## 5-Minute Quick Start: From SVN / Git Commit to Review Notification

Pick a repository you use and verify the full end-to-end flow: **Push code → Auto-trigger AI review → Receive report link**. Below uses email as an example. First start the service following Section 2, and prepare a test repo, LLM API credentials, and an SMTP account.

1. **Add a repository and configure an LLM Provider.** On first visit, sign in as `admin` using the initial password from Section 3, then change it when prompted. In **Repositories**, add a repo: for **SVN**, enter the monitored path URL (e.g. `.../trunk`); for **Git**, enter the remote URL and monitored branch (e.g. `main`). In **LLM Providers**, configure API Base URL, Model, Protocol, and API Key, test connectivity, and click **Set Default**.
2. **Configure notifications.** In **Notifications**, add and enable an email channel with SMTP details and test recipients, save, and click **Send Test**. Note that trigger rules are global—matching completions notify all enabled channels. If recipients open reports from other hosts, set `PUBLIC_BASE_URL` to an externally reachable address when starting the service; alternatively configure it in **Settings → Public Base URL** (the console setting takes precedence over the env var and applies immediately, no restart — LAN IPv4 addresses can be detected with one click).
3. **Enable monitoring and push a test commit.** In **Monitor Rules**, select the repo, set Poll Interval to `30` seconds and Initial Backtrack Nodes to `0`. Optionally configure Author Whitelist and Path Prefixes: **SVN** uses the committer username; **Git** uses the commit author name (`git log -1 --format=%an`), not the GitHub username. When both are set, commits must match both (AND). Enable the rule, wait one poll cycle to establish the baseline, then commit to the monitored SVN path or push to the monitored Git branch.
4. **Verify report and email.** Find the task in **Tasks & Reports** by SVN revision (e.g. `r123`) or Git commit SHA. Once succeeded, confirm the test inbox received the email and open the report link. If no task was created, check monitor logs; if the task succeeded without email, check notification logs.

> **Author whitelist decides whose commits are reviewed; notification channels decide who receives reports.** The platform does not automatically email commit authors.

---

## 1. Requirements

| Dependency | Version | Notes |
| --- | --- | --- |
| Node.js | 22.19+ (22.x), 24.x, or 26+ (CI: 22.23.5) | Backend runtime and frontend build |
| `ocr` | **>= 1.12.13** (`1.14.5-svn.1` recommended) | Required for OCR reviews only. `< 1.12.13` only supports SVN working-copy mode; **`< 1.13` automatically skips MCP & project memory injection** (reviews still run, degradation is recorded on the task) |
| `svn` | **>= 1.9** (1.14.x recommended) | Required only for SVN repos (`ocr` uses `svn info --show-item`) |
| `git` | >= 2.20 | Required only for Git repos |

> On startup, the platform probes these commands and prints a dependency report (also available at `GET /api/deps` and in **Settings → Dependency Status**).

### Install `ocr`

Hub v0.2.8 portable packages bundle [OCR v1.14.5-svn.3](https://github.com/smallfishworld/open-code-review-svn/releases/tag/v1.14.5-svn.3). The npm commands below are for installing Hub from source.

```bash
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1
ocr --version    # Expected: open-code-review v1.14.5-svn.1 ...
```

Configure LLM credentials for `ocr` via either method:

1. **Recommended**: Add a provider in **LLM Providers** in the Web Console and mark it as default. You can also assign multiple providers to a repository (concurrent reviews are load-balanced across the pool, with the first item preferred). Each review slot uses an isolated `ocr` HOME directory.
   - `ocr` requires a non-empty API Key even for unauthenticated local endpoints (e.g. Ollama / llama-server). Enter any placeholder string in the API Key field.
2. Fallback: If no provider is configured in the platform, `ocr` falls back to `~/.opencodereview/config.json`.

### Install SVN

- **Windows**: `ocr` requires `svn --show-item` (SVN >= 1.9). Older `svn` bundled with TortoiseSVN may be insufficient; install Apache Subversion 1.14.x and add its `bin` folder to `PATH`:
  ```powershell
  $env:PATH = "D:\tools\svn-1.14.5\bin;$env:PATH"
  svn --version --quiet   # 1.14.5
  ```
- **Linux**: `sudo apt install subversion` / `sudo dnf install subversion`
- **macOS**: `brew install subversion`

---

## 2. Installation & Startup

Interactive local launches (`npm start`, Windows `start.cmd`, macOS `start.command` / `start.sh`, Linux `start.sh`) open the default browser only after the web server is listening. Headless, SSH, CI and background service launches do not open it by default. Set `OPEN_BROWSER=false` to disable it, or `OPEN_BROWSER=true` to explicitly enable it on a graphical desktop.

### 2.1 Portable Release Packages (Recommended)

Download the pre-built self-contained archive for your platform from [GitHub Releases](https://github.com/smallfishworld/code-review-hub/releases). Every package bundles **Node.js**, **`ocr` CLI**, and **CodeGraph MCP**—no global Node/npm installation needed:

| Platform | Arch | Archive | Launcher |
| --- | --- | --- | --- |
| Windows | `x64` | `code-review-hub-win-x64-v*.zip` | `start.cmd` / `start-background.cmd` |
| macOS (Apple Silicon) | `arm64` | `code-review-hub-macos-arm64-v*.tar.gz` | `./start.command` / `./start.sh` |
| macOS (Intel) | `x64` | `code-review-hub-macos-x64-v*.tar.gz` | `./start.command` / `./start.sh` |
| Linux | `x64` | `code-review-hub-linux-x64-v*.tar.gz` | `./start.sh` / systemd unit |
| Linux | `arm64` | `code-review-hub-linux-arm64-v*.tar.gz` | `./start.sh` / systemd unit |

### 2.2 Build from Source

#### Linux services (portable package)

Choose one [systemd mode](scripts/linux/SYSTEMD.md) from the final installation directory:

| Mode | Register | Start after checking the environment |
| --- | --- | --- |
| Current user (no sudo) | `./install-service.sh --user` | `systemctl --user enable --now code-review-hub` |
| System (dedicated non-root user) | `sudo ./install-service.sh --system` | `sudo systemctl enable --now code-review-hub` |

Both services default to `127.0.0.1:3000` and suppress browser launch. Review HOST, PORT and DATA_DIR in the indicated service.env before enabling. When migrating from the terminal, stop the old process, back up the complete data directory and point DATA_DIR to it. Never share a live database between instances.

#### Linux

```bash
sudo apt update && sudo apt install -y subversion git
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

cd /opt/code-review-hub
npm ci --include=optional
npm --prefix web ci
npm run build

PORT=3000 DATA_DIR=/var/lib/code-review-hub npm start
```

Open `http://<server-host>:3000` in your browser.

#### Windows

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
# Install Apache Subversion 1.14.x and add bin/ to PATH if using SVN
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

cd D:\code\code-review-hub
npm ci --include=optional
npm --prefix web ci
npm run build

$env:PORT="3000"; $env:DATA_DIR="D:\code\code-review-hub\data"; npm start
```

Open `http://127.0.0.1:3000`.

#### macOS

```bash
brew install node subversion
npm install -g @smallfishworld/open-code-review-svn@1.14.5-svn.1

cd /opt/code-review-hub
npm ci --include=optional
npm --prefix web ci
npm run build

PORT=3000 DATA_DIR=/var/lib/code-review-hub npm start
```

Open `http://127.0.0.1:3000`.

### 2.3 Local Packaging & GitHub Release Pipeline

Build a self-contained portable package locally on the target OS/architecture:

```bash
npm run package:win                              # Windows x64 (.zip)
npm run package:mac -- --arch arm64              # macOS arm64 / x64 (.tar.gz)
npm run package:linux -- --arch x64              # Linux x64 / arm64 (.tar.gz)
```

**Automated GitHub Release Pipeline** (`.github/workflows/release.yml`):

1. Optionally add curated English & Chinese release highlights under `## [X.Y.Z] - YYYY-MM-DD` in [`CHANGELOG.md`](CHANGELOG.md).
2. Push a semver tag (e.g. `git tag v0.2.0 && git push origin v0.2.0`) or trigger the **Release** workflow manually via `workflow_dispatch`.
3. The pipeline automatically:
   - Runs lint, unit/integration tests, and full build.
   - Packages portable bundles for **Windows x64**, **macOS arm64**, **macOS x64**, **Linux x64**, and **Linux arm64**.
   - Generates `SHA256SUMS.txt` and standardized **bilingual (English & 简体中文)** release notes via `scripts/generate-release-notes.mjs`.
   - Publishes the GitHub Release with all archives and checksums attached.

### 2.4 Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `HTTPS_CERT_FILE`, `HTTPS_KEY_FILE` | unset | PEM chain and private key paths. Supply both to enable HTTPS; omit both to retain HTTP. |
| `REVIEW_MAX_CONCURRENCY` | `4` | Global max concurrent review tasks across all repos |
| `DATA_DIR` | `<cwd>/data` | Data directory: SQLite DB, encryption keys, reports, workcopies, `ocr-home` |
| `AUTH_REQUIRED` | `true` | Set to `false` to disable admin password auth (trusted environments only) |
| `PUBLIC_BASE_URL` | `http://localhost:<PORT>` | External base URL used for report links in notifications; can be overridden by **Settings → Public Base URL** (console setting wins, applies immediately) |

#### Install in Chrome

- On the Hub computer, use `http://localhost:3000/` or `http://127.0.0.1:3000/`. Open **Settings → Install help** for current browser status and instructions. When the browser allows it, **Install app** is available on both the sign-in toolbar and in Settings.
- **Plain HTTP on a LAN IP is not a secure context.** Upgrading alone cannot enable in-page installation. Use a trusted HTTPS reverse proxy at the site root (`/`) or configure Hub directly. Clients must trust the issuing CA and the certificate must include an IP SAN when accessing Hub by IP. Setting only `PUBLIC_BASE_URL` does not enable TLS.
- Desktop Chrome may also offer **⋮ → Cast, save, and share → Install page as app**. Creating a shortcut alone saves a link. Already installed apps may not prompt again.

For a Linux/macOS portable package, replace the IP and PEM file paths below. Keep the private key outside the web directory and readable only by the service account. In Windows PowerShell set the same variables with `$env:NAME="value"`, then run `.\start.cmd`.

```sh
HOST=192.168.1.10 PUBLIC_BASE_URL=https://192.168.1.10:3000 \
HTTPS_CERT_FILE=/etc/hub/fullchain.pem HTTPS_KEY_FILE=/etc/hub/private-key.pem ./start.sh
```

Restart, open `https://192.168.1.10:3000/` without certificate warnings and sign in again. This port now serves HTTPS only. Update **Settings → Public Base URL** if it was set previously.

Data directory layout:

```
data/
├── platform.db              # SQLite (repos / tasks / reports / monitor / notifications / engines / MCP / memory)
├── keys/secret.key     # AES-256-GCM master key (generated on first run, mode 0600)
├── reports/<task>.json # Raw ocr review output
├── workcopies/<repo>/  # Per-repo SVN working copies / Git clone caches
├── memory/<repo-id>/   # Project memory markdown projection (SQLite is source of truth)
└── ocr-home/<repo-id>/ # Isolated ocr HOME per repo/slot (LLM Provider + MCP config)
```

Back up by copying `DATA_DIR` as a whole (`keys/secret.key` and `platform.db` must be kept together to decrypt stored credentials).

---

## 3. Initial Setup

1. After the first start, sign in as `admin` using the initial password in `DATA_DIR/initial-admin-password.txt` on the server. If you supplied `INIT_ADMIN_PASSWORD` in the deployment environment, use that password instead; no password file is created. The password is not printed to the terminal or written to runtime logs.
2. Change the password when prompted (at least 8 characters, including letters and digits). The initial password stops working, and the generated file is removed. If the initial password file cannot be written, fix the data directory permissions and restart, or securely supply `INIT_ADMIN_PASSWORD` in the deployment environment.
3. Configure in order:
   - **Repositories**: Add SVN or Git repositories (connectivity is verified via `svn info` / `git ls-remote` before saving).
   - **LLM Providers**: Add API Base URL / Model / Protocol / Key, test connectivity, and set as default.
   - **Review Engines**: Default `ocr` engine is auto-registered on first start.
   - **MCP Servers**: Built-in CodeGraph is enabled by default; add custom `stdio` / `http` MCP servers as needed.
   - **Notifications**: Configure SMTP email and/or chat bot webhooks, and select the trigger rule (All / Failed only / Succeeded only).
   - **Monitor Rules**: Set poll interval (`>= 30s`), author whitelist, path prefixes, and initial backtrack nodes, then enable monitoring.
   - **Manual Trigger / Tasks & Reports**: Trigger single-node or range reviews, inspect issues, retry failed tasks, and submit feedback (**False Positive** / **Fixed** / **Won't Fix**).
   - **Project Memory** (optional): Click **Memory** on any repository row to manage entries, generate a project profile, or preview injected context.

### 3.1 Auth Extension Point

The platform uses username and password sign-in with role-based permissions. Passwords are hashed with scrypt and sessions are stored in SQLite. See `server/src/auth/authRoutes.ts` for the authentication routes.

---

## 4. Notification Channels

Notifications are dispatched asynchronously once a task reaches a terminal state (`succeeded` / `failed`), with 3 retries (500ms / 1500ms backoff). Failures are logged and never affect the review task itself.

### 4.1 Email (SMTP)

Configure SMTP host, port (`587` / `465`), SSL/TLS, sender, recipients (comma/newline-separated), username, and password (encrypted at rest). Click **Send Test** to verify.

### 4.2 Chat Bot (Generic Webhook)

Works with any enterprise chat platform supporting webhooks (Slack, Teams, DingTalk, WeCom, Feishu, etc.). Supported template placeholders:

| Placeholder | Meaning |
| --- | --- |
| `{{repo}}` | Repository name |
| `{{node}}` | SVN revision or Git commit SHA |
| `{{author}}` | Commit author |
| `{{status}}` | Task status |
| `{{summary}}` | Review summary (or error message on failure) |
| `{{report_url}}` | Report URL (based on `PUBLIC_BASE_URL` or **Settings → Public Base URL**; console setting wins) |

Two template modes:
- **Plain text**: Rendered text is wrapped in `{"text": "<rendered>"}`.
- **Raw JSON**: Templates starting with `{` or `[` are parsed with `JSON.parse` after placeholder rendering and sent as the request body.

Example (Markdown webhook):

```json
{
  "msgtype": "markdown",
  "markdown": {
    "content": "**Code Review** {{repo}} {{node}} {{status}}\n> Author: {{author}}\n> Summary: {{summary}}\n> [View Report]({{report_url}})"
  }
}
```

---

## 5. Review & Monitoring Behavior

- **Manual Single Node**: Enter an SVN revision number or a full/unique short Git commit SHA.
- **Manual Range**: Enter `from`/`to` revisions or commits. Creates one task per node in chronological order (old → new). Already-reviewed nodes are skipped unless `force` is requested.
- **Auto Monitoring**: Starts from current HEAD on first enable (optionally backtracks N commits), then polls incrementally. Author whitelist and path prefixes use **AND** semantics when both are configured. Unmatched nodes are logged as skipped; cursor position persists across restarts.
- **Concurrency & Isolation**: Each repository defaults to **2** concurrent review slots (configurable per repo; `1` for serial), bounded globally by `REVIEW_MAX_CONCURRENCY` (default `4`). Each slot has its own isolated working copy, `ocr` HOME, and CodeGraph index.
- **Rate-limit retries**: When auto-retry is enabled, OCR and Pi share one backoff policy. Pi honors `Retry-After` (seconds or an HTTP date) and skips automatic retries beyond 15 minutes. Without a reliable delay, waits start at 60s and double with up to 10% added jitter, capped at 5 minutes per retry. Waiting is cancellable but occupies a task slot. Explicit quota exhaustion and SVN environment failures are not retried. Other transient failures still wait 3s. Backoff is not a requests-per-minute limit; tune concurrency for shared quotas (see 6.1 “ocr concurrency”).
- **Restart Recovery**: In-flight `running` tasks are marked `failed` (`service restarted`); `queued` tasks resume automatically.

---

## 6. Review Engines, MCP Servers & Project Memory

### 6.1 Review Engines (Pluggable)

- Auto-registers the default `ocr` engine on startup. **Review Engines** adds, edits, enables/disables and sets engines as default, and shows their declared capabilities.
- **3-tier resolution**: Monitor Rule → Repository → Global Default. If a resolved engine is disabled or missing, the task fails explicitly without silent fallback.
- **Version gating**: Probes `ocr --version` before execution; `< 1.13` skips MCP and memory injection cleanly.
- **ocr concurrency**: Edit an `ocr` engine to set **Concurrent file groups** (file groups one task reviews at the same time; default 8, `--concurrency`) and **Max concurrent LLM requests** (model requests a single task has in flight; default 4, `0` = unlimited, `--llm-max-concurrency`). If the model service limits how often it can be called, start around 3–5 and size `REVIEW_MAX_CONCURRENCY` accordingly — parallel tasks share the same quota. Only the SVN fork of ocr supports the request cap; other builds skip it and the runtime log notes the degradation.

#### Try Pi Agent on one repository

1. Configure a tool-capable model and API key in **LLM Providers**. Pi supports OpenAI Chat Completions, OpenAI Responses and Anthropic Messages. It skips Bedrock entries in mixed repository pools and fails explicitly if no supported model is available.
2. Add **Pi Agent** in **Review Engines**. **Test tool call** sends a synthetic patch to the selected model and may incur a small charge. The test never reads repository files. The SDK ships with the server. No global Pi CLI or user login is needed.
3. Select Pi for a repository or override it in a monitor rule. Reverting to OCR or inheritance affects future tasks. Queued tasks retain their engine.
4. Check the task details for turns, tool calls, token usage, changed files and findings.

A dedicated Node process sends the patch, enabled project memory and requested source context to the selected provider. It can inspect the patch, read files, search code, list files and submit a report. It does not load shell tools, MCP or user extensions. New engines default to 500 turns and 3600 seconds per attempt. Existing explicit settings are preserved. Git merges use the first parent. Ranges are expanded into single revisions. All patch chunks share the turn, time and token budgets. The model sees a numbered patch. Findings on existing files must point to an added or context line in the chunk. Findings on entirely deleted files may omit line numbers. Any invalid entry sends the entire submission back for correction while turns remain. Findings that share a location and description are merged. A model that answers in plain text is asked once more to submit. Failed tasks never publish a partial report.

#### Using a local model (Ollama and similar)

Pi can talk to a model service on the local machine or the intranet. In **LLM Providers** choose the OpenAI Chat Completions protocol and enter the base URL of the service (for example `http://127.0.0.1:11434/v1`); when the service does not check keys, type any placeholder as the key. Small local models differ a lot from cloud models, so set the following in the Pi engine form to match the model:

- **Context window (tokens)**: the number of tokens the model really accepts, for example 8192. Patch chunks, injected memory, tool output and the length of one response all shrink with it, and reasoning and answers share the estimated room left after the prompt, tool definitions and conversation history. Pi stops before sending a request if there is too little room. The default of 128000 is sized for cloud models; a small model on the default overflows on its first request.
- **Model thinking**: automatic detection only knows common model families, so a custom name such as `qwen3:4b` has to be declared. Thinking parameters follow the thinking level only once the model is declared supported (`off` turns thinking off); whether the service honors them is up to the service, and **Test tool call** shows it. Choose not supported when the model rejects these parameters.
- **Output length limit parameter**: the OpenAI-compatible endpoint of Ollama only honors `max_tokens`, so choose it there. If a service ignores the limit, Pi stops when the estimated text, reasoning and tool arguments together exceed twice the output limit sent for that turn.
- **Binary or protected files** fail the review by default. Skipping a file lists it in the summary and excludes it from reads, searches and directory listings.

#### Pi patch splitting

Pi keeps whole files and hunks together where possible. New engines split oversized hunks automatically. In the last 40% of available space, Pi prefers top-level closing braces, nested block ends and blank lines, then falls back to complete lines. Each side can include up to six neighboring lines (at most 1 KiB) as reference only. Each change belongs to one chunk, and findings are validated against that chunk alone.

- Existing engines retain their saved policy. To enable splitting, edit the Pi engine and change **Hunks larger than one chunk** from **Fail the review** to **Split at block or line boundaries**. The turn limit is independent.
- Set chunk size in KiB or use zero to allocate half the numeric context window in bytes with a 2 KiB minimum. The default 128000-token window allows 62.5 KiB. Headers count toward this limit. A line that cannot fit with its headers fails explicitly without truncation.
- **Patch limit** defaults to 3200 KiB and applies during both Git and SVN collection. **Maximum chunks** defaults to 100. Exceeding either configured limit stops the entire review without publishing a partial report.
- Pi accepts safe integers without fixed application ceilings for turns, timeout, context window, patch size, chunk count and chunk size. Consider memory, actual model capacity and cost. An oversized manual chunk may leave no room for a completion.

A small window produces more chunks. Pi reserves one turn per remaining chunk. Increase the limit or split the commit if the budget cannot cover them all.

#### Tuning Pi reviews

In Review Engines, filter Pi model usage by engine, model and the last 7, 30 or 90 days. The latest 5,000 recorded successes and failures count once per task, using the last attempt. Probes, cancelled tasks and tasks with no completed turns are excluded. Earlier failures without usage data cannot be reconstructed. Task details show progress, tool counts, rejected submissions and repeat blocks without storing prompts, code or arguments in the metrics.

- Min, mean, P95 and max turns cover successful tasks only. At least 95% of successes finish within P95 turns. Exhaustion includes failed chunks that ran out of their allocation even if other chunks still have reserved turns. With 20 or more successes and no exhaustion, the panel suggests 25% headroom above P95. Changes require manual review and saving.
- Pi nudges the model with 10 and 5 turns remaining and offers only `submit_review` on the final turn. A third consecutive identical query is blocked and leaves up to three submission turns. Five consecutive turns with rejected submissions stop the review. There is no minimum turn count.
- The token budget defaults to zero (unlimited). Reported input and output usage is checked between turns across all chunks, resetting on retry. The last call can overshoot and providers that omit usage cannot be capped this way.

### 6.2 MCP Servers

- Built-in [CodeGraph](https://github.com/colbymchenry/codegraph) is auto-registered and bundled in production dependencies and portable release packages.
- Supports `stdio` (local command) and `http` (Streamable HTTP) transports, global or per-repository scope, optional tool allowlists, one-click connectivity testing, per-task audit logs, and automatic secret masking.
- **Security Note**: MCP servers execute commands or network calls with the service account's privileges—only register trusted MCP servers.

### 6.3 Project Memory

- **6 categories**: `architecture`, `convention`, `pitfall`, `suppression`, `history`, `glossary`.
- **Dual storage**: SQLite (with FTS5 trigram full-text search) as source of truth, projected to editable markdown files under `data/memory/<repo-id>/`.
- **Pre-review injection**: Recalls relevant entries for changed files within a 1500-token budget via `ocr --background-file`.
- **Feedback loop & deterministic suppression**: False positives aggregate by fingerprint into `suppression` memories and deterministically filter matching issues before report storage. `fixed` generates `history` memories; `wont_fix` requires a rationale (up to 500 chars) and generates `pitfall` memories.
- **Built-in `memory.query` MCP bridge**: Allows review agents (`ocr >= 1.13`) to query repository memory on demand (`memory_search`, `memory_get`, `memory_stats`).

---

## 7. Cross-Platform Smoke Verification

`scripts/smoke.mjs` creates temporary SVN & Git repos, a local webhook receiver, and a local SMTP stub to verify 10 stages end-to-end:

```bash
SMOKE_SERVER_CMD="node server/dist/index.js" \
SMOKE_SERVER_CWD=/opt/code-review-hub \
SMOKE_DATA_DIR=/tmp/crp-smoke/data \
SMOKE_DIR=/tmp/crp-smoke/scratch \
BASE_URL=http://127.0.0.1:3996 \
node scripts/smoke.mjs
```

Both smoke scripts create a unique directory under `SMOKE_DIR` or the system temporary directory and print its path. Cleanup removes only that run’s directory. Set `SMOKE_KEEP=1` to keep it. Use a separate `SMOKE_DATA_DIR` for the test platform.

`scripts/smoke-pi.mjs` needs no real model. It starts a scripted OpenAI-compatible service on loopback and takes the platform through the Pi engine: configuration and the tool-call test, Git and SVN reviews with findings located on patch lines, notifications, a monitor rule that selects Pi and picks up new commits, switching back to OCR, timeouts and failure notifications, and service-restart recovery. It uses the same environment variables and skips the SVN stage where `svnadmin` is not installed.

```bash
SMOKE_SERVER_CMD="node server/dist/index.js" \
SMOKE_SERVER_CWD=/opt/code-review-hub \
SMOKE_DATA_DIR=/tmp/crp-smoke-pi/data \
BASE_URL=http://127.0.0.1:3998 \
node scripts/smoke-pi.mjs
```

The "back to OCR" stage only checks which engine takes the new commit. OCR is pointed at an unreachable provider there, so the run never calls a real model.

---

## 8. Development

```bash
npm run dev        # Start backend (tsx watch :3000) + frontend (Vite :5173)
npm test           # Run Vitest server unit/integration tests
npm run lint       # Run ESLint (server) & oxlint (web)
npm run build      # Build server TypeScript + web SPA
```

Directory structure:

```
server/src/
├── index.ts            # Bootstrap: deps → DB → engines → queue → routes → static SPA
├── auth/               # Pluggable admin password authentication
├── crypto/             # AES-256-GCM credential encryption
├── db/                 # SQLite migrations
├── deps/               # svn/git/ocr probing & version checks
├── engines/            # Pluggable review engines, OCR and Pi adapters
├── mcp/                # MCP registry, injector, connectivity prober
├── memory/             # Project memory: store / recall / inject / feedback / distill / suppress
├── monitor/            # Polling, filtering, monitor state
├── notifications/      # Channels, SMTP/webhook adapters, dispatcher
├── providers/          # LLM Provider configs & isolated ocr HOME
├── repos/              # Repository CRUD & connectivity verification
├── tasks/              # Task queue, ocr runner, report parser, manual triggers
└── vcs/                # svn / git wrappers
web/src/
├── i18n/               # zh-CN / en translations & LanguageSwitcher
├── components/         # Layout, ConfirmDialog, NodePicker, Toast
└── pages/              # Repos / Monitor / Trigger / Tasks / Providers / Engines / MCP / Memory / Notifications / Logs / Settings
scripts/                # Packaging (win/mac/linux), bilingual release notes, smoke tests
.github/workflows/      # CI & cross-platform Release pipelines
```

---

## 9. Troubleshooting

| Symptom | Resolution |
| --- | --- |
| Startup log shows `ocr [MISSING]` | Run `npm i -g @smallfishworld/open-code-review-svn@1.14.5-svn.1` and verify `ocr --version` |
| Startup log shows `ocr [BROKEN]` version too low | Upgrade `ocr` to `>= 1.12.13` (`>= 1.13` for MCP & memory injection) |
| `svn [BROKEN]` or `"is not a git repository or SVN working copy"` | Ensure `svn --version` is `>= 1.9` (`--show-item` support) |
| Task fails with `LLM completion error` | Verify API Base URL, Model, and Key in **LLM Providers** using **Test Connection** |
| Task fails with disabled/missing engine | Re-enable the engine in **Review Engines** or update the repo/rule binding |
| MCP connectivity test fails | Check command/args (`stdio`), URL/headers (`http`), or increase timeout seconds |
| Project Memory shows FTS unavailable | Environment lacks FTS5/trigram; full-text search automatically falls back to `LIKE` |
| Re-login required after restart | Sessions are stored in memory by design |
