#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/setup-common.sh"
source "$kit/etc/install-services.sh"

require_user
lock_setup
prompt_worker_ticket
worker_binary="$kit/bin/remote-execution-worker"
scope=$("$worker_binary" --ticket-identity-scope="$ticket_source")
[[ $scope =~ ^[0-9a-f]{64}$ ]] || die "Worker returned an invalid identity scope."
previous_identity_dir=${identity_dir:-}
previous_ticket=${ticket_file:-}
previous_scope=${identity_scope:-}
prompt "Persistent worker identity directory" "${identity_root:-${identity_dir:-$kit/var/workers}}"
identity_root=$answer
absolute_path "$identity_root"
private_directory "$identity_root"
identity_root=$(cd -- "$identity_root" && pwd -P)
identity_dir="$identity_root/$scope"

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
# Migrate old slot keys only when the saved ticket identifies the same pool.
if [[ -z $previous_scope && -n $previous_identity_dir && -d $previous_identity_dir &&
      $(cd -- "$previous_identity_dir" && pwd -P) = "$identity_root" && -s $previous_ticket ]] &&
   [[ $("$worker_binary" --ticket-identity-scope="$previous_ticket") = "$scope" ]]; then
  for key in "$identity_root"/worker-*.key; do
    [[ -f $key && ! -L $key && ! -e "$identity_dir/${key##*/}" ]] || continue
    install -m 600 -- "$key" "$identity_dir/${key##*/}"
  done
fi

staging=$(mktemp -d "$kit/etc/.workers.XXXXXXXX")
ticket_file="$kit/etc/worker.ticket"
identity_scope=$scope
cat -- "$ticket_source" > "$staging/ticket"
config="$staging/config"
for key in ticket_source ticket_file identity_root identity_dir identity_scope worker_count runner_path developer_dir; do
  printf '%s=%q\n' "$key" "${!key}"
done > "$config"
previously_active=0
if worker_services_active; then previously_active=1; fi
for file in worker.ticket workers.conf; do
  if [[ -f "$kit/etc/$file" ]]; then cp -p -- "$kit/etc/$file" "$staging/previous-$file"; fi
done

finish_worker_setup() {
  local result=$? file
  if ((result != 0)); then
    printf 'Worker setup failed. Restoring the previous configuration.\n' >&2
    stop_worker_services || printf 'Could not stop all replacement workers.\n' >&2
    for file in worker.ticket workers.conf; do
      if [[ -f "$staging/previous-$file" ]]; then
        mv -- "$staging/previous-$file" "$kit/etc/$file"
      else
        rm -f -- "$kit/etc/$file"
      fi
    done
    if ((previously_active)) && [[ -f "$kit/etc/workers.conf" ]]; then
      source "$kit/etc/workers.conf"
      start_worker_services || printf 'Could not restart all previous workers.\n' >&2
    fi
  fi
  release_setup
  exit "$result"
}
trap finish_worker_setup EXIT
stop_worker_services
mv -- "$staging/ticket" "$ticket_file"
mv -- "$config" "$kit/etc/workers.conf"
start_worker_services
