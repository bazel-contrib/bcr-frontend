#!/usr/bin/env bash
# Sourced by the interactive installers.
set -euo pipefail
umask 077

kit=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null || die "Missing dependency: $1"
}

prompt() {
  local label=$1 default=$2
  printf '%s [%s]: ' "$label" "$default" >&2
  IFS= read -r answer || die "Input ended before configuration was complete."
  answer=${answer:-$default}
}

port() {
  prompt "$1" "$2"
  [[ $answer =~ ^[0-9]{1,5}$ ]] && ((10#$answer >= 1024 && 10#$answer <= 65535)) ||
    die "Use a port from 1024 to 65535."
  answer=$((10#$answer))
}

hostname() {
  prompt "$1" "$2"
  answer=$(printf '%s' "$answer" | tr '[:upper:]' '[:lower:]')
  local label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  [[ ${#answer} -le 253 && $answer =~ ^$label(\.$label)+$ ]] || die "Use a DNS hostname without a scheme or port."
}

absolute_path() {
  [[ $1 = /* && $1 != / && $1 != *$'\n'* && $1 != *$'\r'* ]] || die "Use an absolute path to a file or directory."
}

private_directory() {
  [[ ! -L $1 ]] || die "Expected a directory, not a symlink: $1"
  mkdir -p -- "$1"
  chmod -- 700 "$1"
}

install_unit() {
  local name=$1 escaped=$kit
  # Escape both systemd quoted strings and the sed replacement.
  escaped=${escaped//\\/\\\\}
  escaped=${escaped//\"/\\\"}
  escaped=${escaped//%/%%}
  escaped=${escaped//\$/\$\$}
  escaped=${escaped//\\/\\\\}
  escaped=${escaped//&/\\&}
  escaped=${escaped//|/\\|}
  mkdir -p -- "$units"
  sed "s|@KIT@|$escaped|g" "$kit/etc/systemd/$name" > "$units/$name"
}

require_user() {
  [[ $EUID != 0 ]] || die "Run this as an unprivileged user."
  absolute_path "$kit"
}

validate_worker_count() {
  [[ $worker_count =~ ^[0-9]{1,4}$ ]] &&
    ((10#$worker_count >= 1 && 10#$worker_count <= 1024)) ||
    die "Choose between 1 and 1024 workers."
  worker_count=$((10#$worker_count))
}

prompt_worker_ticket() {
  local default_ticket="$kit/etc/pool.ticket"
  if [[ -f "$kit/etc/backend.conf" ]]; then
    source "$kit/etc/backend.conf"
    default_ticket="$kit/etc/tickets/pool-$pool.ticket"
  fi
  if [[ -f "$kit/etc/workers.conf" ]]; then source "$kit/etc/workers.conf"; fi
  prompt "Iroh pool ticket file" "${ticket_source:-$default_ticket}"
  ticket_source=$answer
  absolute_path "$ticket_source"
  [[ -f $ticket_source && -s $ticket_source && -r $ticket_source ]] ||
    die "The pool ticket must be a readable, nonempty file."
}

lock_setup() {
  staging=
  local lock="$kit/etc/.setup.lock"
  mkdir -- "$lock" || die "Another setup may be running. Check $lock/pid before removing the lock."
  trap release_setup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf '%s\n' "$$" > "$lock/pid"
}

release_setup() {
  [[ -z ${staging:-} ]] || rm -rf -- "$staging"
  rm -rf -- "$kit/etc/.setup.lock"
}
