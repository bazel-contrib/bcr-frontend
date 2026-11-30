#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/setup-common.sh"

require_user
[[ $(uname -s) = Darwin ]] || die "This installer runs on macOS."
need limactl

prompt_worker_ticket

cpus=$(sysctl -n hw.ncpu)
suggested=$((cpus > 2 ? cpus - 2 : 1))
prompt "Number of workers" "${worker_count:-$suggested}"
worker_count=$answer
validate_worker_count

payload="$kit/share/linux-workers.zip"
[[ -s $payload ]] || die "The kit is missing its Linux worker payload."
# Keep a dedicated VM per kit, with no host mounts.
private_directory "$kit/var/lima"
export LIMA_HOME="$kit/var/lima"
vm=bazel-kit-workers
if [[ -f "$LIMA_HOME/$vm/lima.yaml" ]]; then
  limactl start --tty=false "$vm"
else
  limactl start --tty=false --name="$vm" --plain --cpus="$suggested" template:debian-13
fi

guest_temp=$(limactl shell --workdir / "$vm" mktemp -d)
[[ $guest_temp =~ ^/tmp/tmp\.[a-zA-Z0-9]+$ ]] || die "Unexpected guest temporary directory."
cleanup() {
  limactl shell --workdir / "$vm" rm -rf -- "$guest_temp" >/dev/null 2>&1 || true
}
trap cleanup EXIT
limactl copy "$payload" "$vm:$guest_temp/workers.zip"
limactl copy "$ticket_source" "$vm:$guest_temp/pool.ticket"
limactl shell --workdir / "$vm" bash -s -- "$guest_temp" "$worker_count" <<'GUEST'
set -euo pipefail
umask 077
staging=$1
count=$2
if ! command -v bwrap >/dev/null || ! command -v unzip >/dev/null || [[ ! -x /usr/bin/prlimit ]]; then
  sudo apt-get update
  sudo apt-get install -y bubblewrap unzip util-linux
fi
bwrap --unshare-all --ro-bind / / -- /usr/bin/true
unzip -q "$staging/workers.zip" -d "$staging/kit"
if ! "$staging/kit/bin/remote-execution-worker" --help >/dev/null; then
  printf 'The worker payload must be built for Debian 13 and this VM architecture.\n' >&2
  exit 1
fi

worker_kit="$HOME/.local/share/bazel-kit-workers"
mkdir -p -- "$worker_kit/etc"
cp -a -- "$staging/kit/." "$worker_kit/"
install -m 600 -- "$staging/pool.ticket" "$worker_kit/etc/pool.ticket"
sudo loginctl enable-linger "$(id -un)"
printf '%s\n' "$worker_kit/etc/pool.ticket" "$worker_kit/var/workers" "$count" |
  "$worker_kit/setup-workers.sh"
GUEST

limactl autostart enable "$vm"
config=$(mktemp "$kit/etc/.workers.XXXXXXXX")
printf 'ticket_source=%q\nworker_count=%q\n' "$ticket_source" "$worker_count" > "$config"
mv -- "$config" "$kit/etc/workers.conf"
printf 'Configured %s worker(s) in the Linux VM. The VM starts at macOS login.\n' "$worker_count"
