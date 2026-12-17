#!/usr/bin/env bash
# Install a unit in place. Never start a second instance or overwrite local settings.
set -euo pipefail
umask 077
die() { echo "code-review-hub: $*" >&2; exit 1; }
[[ $# == 1 ]] || die "Usage: ./install-service.sh --user | sudo ./install-service.sh --system"
cd -P -- "$(dirname -- "$0")"
bundle=$PWD
name=code-review-hub
case "$1" in
  --user)
    (( EUID != 0 )) || die 'Run --user as the target account, without sudo.'
    config=${XDG_CONFIG_HOME:-"$HOME/.config"}
    unit_dir="$config/systemd/user"
    template=$name.user.service.example
    ctl=(systemctl --user)
    ;;
  --system)
    (( EUID == 0 )) || die 'Run --system with sudo or as root.'
    config=/etc
    unit_dir=/etc/systemd/system
    template=$name.service.example
    ctl=(systemctl)
    ;;
  *) die 'Choose --system or --user.' ;;
esac
unit="$unit_dir/$name.service"
env_file="$config/$name/service.env"
for path in "$bundle" "$config"; do
  [[ $path == /* && $path != *[[:cntrl:]]* && $path != *\\* && $path != *[[:space:]] ]] ||
    die "Use an absolute path without controls, backslashes or trailing whitespace."
done
for file in "$template" service.env.example start.sh server/dist/index.js web/dist/index.html; do
  [[ -f $file && -r $file ]] || die "Incomplete package: missing $file"
done
[[ -x bin/node && -x vendor/ocr/ocr ]] || die 'Bundled Node and OCR must be executable.'
"${ctl[@]}" show -p Version --value >/dev/null || die "Cannot reach ${ctl[*]}; check the systemd manager and login session."
[[ ! -L $unit && ! -L $env_file ]] || die "Refusing symlinked unit or configuration."
# WorkingDirectory and EnvironmentFile are single path values, not shell
# commands. Leave spaces literal and escape systemd's percent specifiers.
render() {
  while IFS= read -r line; do
    case $line in
      WorkingDirectory=*) printf 'WorkingDirectory=%s\n' "${bundle//%/%%}" ;;
      EnvironmentFile=*) printf 'EnvironmentFile=%s\n' "${env_file//%/%%}" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$template"
}
if [[ -e $unit ]] && ! render | cmp -s - "$unit"; then
  die "Existing $unit differs. Stop the service and back up the unit before replacing it."
fi

if [[ $1 == --system ]]; then
  home=/var/lib/$name
  if ! id -u "$name" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$home" --no-create-home --shell "$(command -v nologin)" "$name"
  fi
  [[ $(id -u "$name") != 0 ]] || die 'Refusing a privileged service account.'
  runuser -u "$name" -- test -x "$bundle/bin/node" &&
    runuser -u "$name" -- test -r "$bundle/start.sh" ||
    die "Move the package to a stable, readable location such as /opt/$name."
  if [[ ! -e $home && ! -L $home ]]; then
    install -d -m 0700 -o "$name" -g "$(id -gn "$name")" "$home"
  fi
  runuser -u "$name" -- test -w "$home" || die "Check service account ownership of $home before upgrading."
  if [[ ! -e $config/$name && ! -L $config/$name ]]; then
    # The manager reads service.env as root; only the service needs to traverse
    # this directory to read a separately provisioned TLS key and chain.
    install -d -m 0750 -o root -g "$(id -gn "$name")" "$config/$name"
  fi
fi

mkdir -p -- "$unit_dir" "$config/$name"
if [[ ! -e $env_file ]]; then
  install -m 0600 service.env.example "$env_file"
fi
if [[ ! -e $unit ]]; then
  tmp=$(mktemp "$unit_dir/.$name.XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  render > "$tmp"
  chmod 0644 "$tmp"
  mv -- "$tmp" "$unit"
fi
"${ctl[@]}" daemon-reload
loaded=$("${ctl[@]}" show -p FragmentPath --value "$name.service") || loaded=
[[ -n $loaded && $loaded -ef $unit ]] ||
  die "The manager did not load $unit. Check XDG_CONFIG_HOME and higher-priority units."
printf 'Unit: %s\nCheck HOST, PORT and DATA_DIR in %s before starting.\n' "$unit" "$env_file"
if [[ $1 == --system ]]; then ctl=(sudo systemctl); fi
printf 'Start: %s enable --now %s.service\n' "${ctl[*]}" "$name"
