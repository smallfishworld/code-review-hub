#!/usr/bin/env bash
# Dedicated to a fresh GitHub-hosted Ubuntu VM. Do not run on a deployment.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] || {
  echo 'Requires a disposable GitHub-hosted runner.' >&2
  exit 1
}
archive=$(realpath "$1")
name=code-review-hub
unit=$name.service
root=/opt/hub-ci
bundle="$root/Hub QA 100%"
user_config=${XDG_CONFIG_HOME:-"$HOME/.config"}
system_env=/etc/$name/service.env
user_env="$user_config/$name/service.env"
system_data=/var/lib/$name
user_data="$HOME/.local/share/$name"
for path in "$root" "/etc/systemd/system/$unit" "$user_config/systemd/user/$unit" \
            "$system_env" "$user_env" "$system_data" "$user_data"; do
  [[ ! -e $path && ! -L $path ]] || { echo "Not an empty VM: $path already exists" >&2; exit 1; }
done
! id "$name" >/dev/null 2>&1 || exit 1
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
sudo systemctl start "user@$(id -u).service"
systemctl --user show -p Version --value >/dev/null
cleanup() {
  if [[ $? != 0 ]]; then
    sudo journalctl -u "$unit" --no-pager -n 30 || true
    journalctl --user -u "$unit" --no-pager -n 30 || true
  fi
  if [[ -e "$user_config/systemd/user/$unit" ]]; then systemctl --user disable --now "$unit"; fi
  if [[ -e "/etc/systemd/system/$unit" ]]; then sudo systemctl disable --now "$unit"; fi
}
trap cleanup EXIT
sudo mkdir "$root"
sudo tar -xzf "$archive" --no-same-owner -C "$root"
sudo mv "$root/$name" "$bundle"
cd "$bundle"
test -x install-service.sh
test -x start.sh
test -s SYSTEMD.md

wait_ready() {
  for _ in {1..60}; do
    if curl -fs --max-time 2 "$url/api/health" | grep -q '"status":"ok"'; then return 0; fi
    sleep 0.5
  done
  return 1
}
check_mode() {
  local mode=$1 data=$2 config=$3 owner=$4 port=$5
  local url="http://127.0.0.1:$port"
  local elevate=() scope=()
  if [[ $mode == system ]]; then elevate=(sudo); else scope=(--user); fi
  local ctl=("${elevate[@]}" systemctl "${scope[@]}")
  "${elevate[@]}" ./install-service.sh "--$mode"
  "${elevate[@]}" sed -i "s/^PORT=.*/PORT=$port/" "$config"
  # Reinstall to check that the operator's environment file is preserved.
  "${elevate[@]}" ./install-service.sh "--$mode"
  "${elevate[@]}" grep -qx "PORT=$port" "$config"
  "${ctl[@]}" enable --now "$unit"
  "${ctl[@]}" is-enabled "$unit"
  wait_ready
  "${ctl[@]}" is-active "$unit"
  curl -fsS "$url/login" | grep -q 'manifest.webmanifest'
  local pid key
  pid=$("${ctl[@]}" show "$unit" -p MainPID --value)
  [[ $pid -gt 1 && $(ps -o uid= -p "$pid" | xargs) == "$(id -u "$owner")" ]]
  [[ $(sudo readlink "/proc/$pid/cwd") == "$bundle" ]]
  sudo grep -zqx 'OPEN_BROWSER=false' "/proc/$pid/environ"
  sudo test -s "$data/platform.db"
  key=$(sudo sha256sum "$data/keys/secret.key")
  sudo test -s "$data/initial-admin-password.txt"
  "${ctl[@]}" restart "$unit"
  wait_ready
  [[ $("${ctl[@]}" show "$unit" -p MainPID --value) != "$pid" ]]
  [[ $(sudo sha256sum "$data/keys/secret.key") == "$key" ]]
  "${ctl[@]}" stop "$unit"
  [[ $("${ctl[@]}" show "$unit" -p ActiveState --value) == inactive ]]
  [[ $("${ctl[@]}" show "$unit" -p ExecMainStatus --value) == 0 ]]
  if curl -fs --max-time 2 "$url/api/health"; then echo 'Port still open' >&2; exit 1; fi
  echo "$mode manager: installed, enabled, started, healthy, restarted and stopped as $owner on $port; persisted key verified"
}
# A shell-only XDG_CONFIG_HOME is not necessarily in the running manager's search path.
if XDG_CONFIG_HOME="$RUNNER_TEMP/other-config" ./install-service.sh --user 2>"$RUNNER_TEMP/skew.log"; then
  echo 'An unregistered user unit was reported as loaded' >&2
  exit 1
fi
grep -q 'manager did not load' "$RUNNER_TEMP/skew.log"
check_mode user "$user_data" "$user_env" "$(id -un)" 33071
check_mode system "$system_data" "$system_env" "$name" 33072
