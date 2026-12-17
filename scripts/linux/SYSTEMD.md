# Code Review Hub · Linux systemd

## 简体中文

从 Linux x64 / arm64 便携包解压后的固定目录运行，**系统服务和用户服务二选一**。需要 systemd、Bash 和常用 Linux 工具；Git / SVN 按需安装。脚本只注册服务和刷新配置，不会开机启用或启动，也不改已有环境文件。首次启用前核对监听地址、端口和数据目录。

### 用户服务（普通用户，免 sudo）

在有 systemd 用户会话的账户下执行。例如将程序放在 `~/.local/opt/code-review-hub`，不要放在临时目录：

```sh
./install-service.sh --user
# 编辑 ${XDG_CONFIG_HOME:-$HOME/.config}/code-review-hub/service.env
systemctl --user enable --now code-review-hub
systemctl --user status code-review-hub
journalctl --user -u code-review-hub -n 50
systemctl --user restart code-review-hub
systemctl --user stop code-review-hub
```

默认数据目录为 `~/.local/share/code-review-hub`。用户管理器通常随登录启动；若希望无人登录也运行，经管理员同意可执行 `sudo loginctl enable-linger "$USER"`。脚本不会修改 linger。报 “Failed to connect to bus” 时应先核对实际登录会话和用户管理器，不要改用 sudo 运行用户模式。

### 系统服务（管理员安装、专用账号运行）

使用校验过的程序包，把程序放在 root 管理、服务账号可读且能进入的稳定目录（例如 `/opt/code-review-hub`），不要在私人家目录或他人可写的目录中执行 sudo。需要 useradd、nologin 和 runuser。安装脚本会在缺少时创建专用账号 `code-review-hub`，HOME 和默认数据目录均为 `/var/lib/code-review-hub`。

```sh
sudo ./install-service.sh --system
sudoedit /etc/code-review-hub/service.env
sudo systemctl enable --now code-review-hub
sudo systemctl status code-review-hub
sudo journalctl -u code-review-hub -n 50
sudo systemctl restart code-review-hub
sudo systemctl stop code-review-hub
```

两种模式都默认只监听 `127.0.0.1:3000`，不打开浏览器。启动后在服务器用 `curl -fsS http://127.0.0.1:3000/api/health` 验证。首次管理员密码文件在实际数据目录下的 `initial-admin-password.txt`。使用内网 HTTPS 时，在环境文件里配置实际 `HOST`、`PORT`、`PUBLIC_BASE_URL` 和成对的 `HTTPS_CERT_FILE`、`HTTPS_KEY_FILE`，或在同机使用 HTTPS 反向代理。使用绝对路径；私钥放在 Web 目录之外，仅授权服务账号读取。证书需受客户端信任且匹配访问地址（按 IP 访问需 IP SAN）。环境文件修改后重启；系统设置中保存的公网地址优先于环境变量。

### 迁移、升级与卸载

- 先等评审结束，停止旧进程，完整备份原 `DATA_DIR`（特别是 `platform.db`、`keys/secret.key`）和配置。服务停止时最多等待 30 秒；未完成任务按启动恢复规则处理。不要让两个实例共用数据库或端口。
- 从 `./start.sh` 迁移时，原目录通常是包内 `data/`，与服务默认值不同。先在环境文件指定原数据目录的绝对路径，或迁移整个目录；确认运行账号可读写，并重新核对 Git / SVN 凭据。脚本不改旧数据的所有者，不覆盖不同的 unit。旧版本 root 服务改用专用账号前需由管理员检查目录权限。
- 升级时保留数据和环境文件，将程序文件更新到相同路径（含启动脚本）。如需替换已有的自定义 unit，先备份、核对差异并移走旧 unit，再重新注册、启动并验证原报告可读。
- 卸载：用对应的 `systemctl --user disable --now code-review-hub` 或 `sudo systemctl disable --now code-review-hub`，仅移除脚本输出的 unit 文件，然后执行同一模式的 `daemon-reload`。保留环境文件、数据和账号。

## English

Choose **one** mode. Use a verified Linux archive in a stable, readable directory with systemd and Bash. The commands above include status, journal, restart and stop; stop is for maintenance. The installer registers the unit and reloads the manager, but does not start or enable it. Review the environment file first.

- **User:** run `./install-service.sh --user` in the target user's login session, without sudo. Edit `${XDG_CONFIG_HOME:-$HOME/.config}/code-review-hub/service.env` before `systemctl --user enable --now code-review-hub`. Default data: `~/.local/share/code-review-hub`. An administrator can optionally enable lingering for boot and logged-out operation. The installer does not do so.
- **System:** use a root-controlled location accessible to the service, e.g. `/opt/code-review-hub`. Run `sudo ./install-service.sh --system` (requires useradd, nologin and runuser). It creates the dedicated non-root account if missing. HOME and default data: `/var/lib/code-review-hub`. Edit `/etc/code-review-hub/service.env` before `sudo systemctl enable --now code-review-hub`.
- Both listen on loopback by default and never open a browser. Check `curl -fsS http://127.0.0.1:3000/api/health`. The initial password file is `initial-admin-password.txt` under the active data directory. For LAN HTTPS use a trusted reverse proxy or set HOST, PORT, PUBLIC_BASE_URL and both HTTPS_CERT_FILE and HTTPS_KEY_FILE to match the actual address. Use absolute paths, include the IP SAN for IP access and restrict the private key outside the web root. Restart after changing the environment. The console's saved public URL takes precedence.
- **Migration:** wait for active reviews, stop the old instance and back up the full DATA_DIR (including platform.db and keys/secret.key) and configuration. The unit allows a 30-second drain before normal startup recovery applies. Do not share a live port or database. Set DATA_DIR to the absolute original path (terminal default: bundle/data) or migrate the complete directory; verify service account access and Git/SVN credentials. Ownership is never silently changed.
- **Upgrade:** replace program files including start.sh in place, preserving data and service.env. A differing unit is not overwritten: back up, compare and move it aside before re-registering. Start and verify existing reports. **Uninstall:** use the matching systemctl scope to disable --now code-review-hub, remove only the reported unit and run daemon-reload in that scope. Keep configuration, account and data.
