#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/setup-common.sh"
source "$kit/etc/install-services.sh"

require_user
prompt_worker_ticket
prompt "Persistent worker identity directory" "${identity_dir:-$kit/var/workers}"
identity_dir=$answer
absolute_path "$identity_dir"

case $(uname -s) in
  Darwin)
    need launchctl
    cpus=$(sysctl -n hw.ncpu)
    selected_dir=$(/usr/bin/xcode-select -p 2>/dev/null || true)
    prompt "Xcode developer directory" "${developer_dir:-$selected_dir}"
    developer_dir=$answer
    absolute_path "$developer_dir"
    runner_path=/usr/bin/sandbox-exec
    "$kit/bin/remote-execution-worker" --check-runner --developer-dir="$developer_dir"
    ;;
  Linux)
    for dependency in systemctl bwrap nproc; do need "$dependency"; done
    runner_path=$(command -v bwrap)
    [[ $runner_path = /* && -x $runner_path ]] || die "Bubblewrap must be an executable on PATH."
    [[ -x /usr/bin/prlimit ]] || die "Install prlimit at /usr/bin/prlimit."
    cpus=$(nproc)
    developer_dir=
    ;;
  *) die "Workers require Linux or macOS." ;;
esac

suggested=$((cpus > 2 ? cpus - 2 : 1))
prompt "Number of workers" "${worker_count:-$suggested}"
worker_count=$answer
validate_worker_count

private_directory "$identity_dir"
ticket_file="$kit/etc/worker.ticket"
stop_worker_services
temporary=$(mktemp "$kit/etc/.worker-ticket.XXXXXXXX")
cat -- "$ticket_source" > "$temporary"
mv -- "$temporary" "$ticket_file"

config=$(mktemp "$kit/etc/.workers.XXXXXXXX")
for key in ticket_source ticket_file identity_dir worker_count runner_path developer_dir; do
  printf '%s=%q\n' "$key" "${!key}"
done > "$config"
mv -- "$config" "$kit/etc/workers.conf"
start_worker_services
