#!/usr/bin/env bash
source "$(dirname "${BASH_SOURCE[0]}")/setup-common.sh"
source "$kit/etc/install-services.sh"

require_user
lock_setup
if [[ -f "$kit/etc/backend.conf" ]]; then source "$kit/etc/backend.conf"; fi
if [[ -f "$kit/etc/workers.conf" ]]; then source "$kit/etc/workers.conf"; fi
worker_binary="$kit/bin/remote-execution-worker"
previous_identity_dir=${identity_dir:-}
previous_ticket=${ticket_file:-}
previous_scope=${identity_scope:-}
default_transport=iroh
if [[ -f "$kit/etc/tokens/worker-enrollment-${pool:-}" ]]; then default_transport=https; fi
prompt "Worker transport (iroh/https)" "${worker_transport:-$default_transport}"
worker_transport=$answer
case $worker_transport in
  iroh)
    default_ticket="$kit/etc/pool.ticket"
    if [[ -n ${pool:-} ]]; then default_ticket="$kit/etc/tickets/pool-$pool.ticket"; fi
    prompt "Iroh pool ticket file" "${ticket_source:-$default_ticket}"
    ticket_source=$answer
    connection_source=$ticket_source
    absolute_path "$connection_source"
    [[ -f $connection_source && -s $connection_source && -r $connection_source ]] ||
      die "The pool ticket must be a readable, nonempty file."
    scope=$("$worker_binary" --ticket-identity-scope="$ticket_source")
    connection_name=worker.ticket
    ticket_file="$kit/etc/$connection_name"
    ;;
  https)
    need openssl
    default_scheduler=
    if [[ -n ${site_host:-} ]]; then default_scheduler="https://$site_host"; fi
    prompt "HTTPS scheduler origin" "${worker_scheduler:-$default_scheduler}"
    worker_scheduler=${answer%/}
    case $worker_scheduler in
      https://*|http://127.0.0.1:*|http://\[::1\]:*) ;;
      *) die "Use an HTTPS scheduler origin or a loopback HTTP origin." ;;
    esac
    prompt "Worker pool ID" "${worker_pool:-${pool:-}}"
    worker_pool=$answer
    [[ $worker_pool =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$ ]] || die "Enter a valid worker pool ID."
    prompt "Shared enrollment key file" "${enrollment_key_source:-$kit/etc/tokens/worker-enrollment-$worker_pool}"
    enrollment_key_source=$answer
    connection_source=$enrollment_key_source
    absolute_path "$connection_source"
    [[ -f $connection_source && -s $connection_source && -r $connection_source ]] ||
      die "The enrollment key must be a readable, nonempty file."
    scope=$(printf 'https:%s\n%s\n' "$(printf '%s' "$worker_scheduler" | tr '[:upper:]' '[:lower:]')" "$worker_pool" |
      openssl dgst -sha256 -r | cut -d ' ' -f 1)
    connection_name=worker-enrollment.key
    enrollment_key_file="$kit/etc/$connection_name"
    ;;
  *) die "Enter iroh or https." ;;
esac
[[ $scope =~ ^[0-9a-f]{64}$ ]] || die "Invalid worker identity scope."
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

prompt "Shared input cache budget in GiB (0 disables it)" "${worker_cache_gib:-10}"
worker_cache_gib=$answer
[[ $worker_cache_gib =~ ^[0-9]{1,5}$ ]] && ((10#$worker_cache_gib <= 16384)) ||
  die "Choose between 0 and 16384 GiB."
worker_cache_gib=$((10#$worker_cache_gib))
if ((worker_cache_gib)); then
  prompt "Persistent input cache directory" "${worker_cache_dir:-$kit/var/worker-cas}"
  worker_cache_dir=$answer
  absolute_path "$worker_cache_dir"
  private_directory "$worker_cache_dir"
  worker_cache_dir=$(cd -- "$worker_cache_dir" && pwd -P)
  socket_dir="$kit/var/cas"
  private_directory "$socket_dir"
  worker_cache_socket="$socket_dir/s"
  [[ $(LC_ALL=C printf '%s' "$worker_cache_socket" | wc -c) -le 103 ]] ||
    die "The kit path is too long for the cache socket. Move the kit to a shorter path or disable caching."
fi

private_directory "$identity_dir"
# Migrate old slot keys only when the saved ticket identifies the same pool.
if [[ $worker_transport = iroh && -z $previous_scope && -n $previous_identity_dir && -d $previous_identity_dir &&
      $(cd -- "$previous_identity_dir" && pwd -P) = "$identity_root" && -s $previous_ticket ]] &&
   [[ $("$worker_binary" --ticket-identity-scope="$previous_ticket") = "$scope" ]]; then
  for key in "$identity_root"/worker-*.key; do
    [[ -f $key && ! -L $key && ! -e "$identity_dir/${key##*/}" ]] || continue
    install -m 600 -- "$key" "$identity_dir/${key##*/}"
  done
fi

staging=$(mktemp -d "$kit/etc/.workers.XXXXXXXX")
identity_scope=$scope
cat -- "$connection_source" > "$staging/connection"
config="$staging/config"
for key in worker_transport worker_scheduler worker_pool enrollment_key_source enrollment_key_file \
           ticket_source ticket_file identity_root identity_dir identity_scope worker_count runner_path developer_dir \
           worker_cache_gib worker_cache_dir worker_cache_socket; do
  printf '%s=%q\n' "$key" "${!key-}"
done > "$config"
previously_active=0
if worker_services_active; then previously_active=1; fi
for file in "$connection_name" workers.conf; do
  if [[ -f "$kit/etc/$file" ]]; then cp -p -- "$kit/etc/$file" "$staging/previous-$file"; fi
done

configuration_replaced=0
finish_worker_setup() {
  local result=$? file
  if ((result != 0)); then
    printf 'Worker setup failed. Restoring the previous worker slots.\n' >&2
    if ((configuration_replaced)); then
      if ! stop_worker_services; then
        printf 'Replacement workers are still loaded. Previous configuration is saved in %s.\n' "$staging" >&2
        staging=
        release_setup
        exit "$result"
      fi
      for file in "$connection_name" workers.conf; do
        if [[ -f "$staging/previous-$file" ]]; then
          mv -- "$staging/previous-$file" "$kit/etc/$file"
        else
          rm -f -- "$kit/etc/$file"
        fi
      done
    fi
    if ((previously_active)) && [[ -f "$kit/etc/workers.conf" ]]; then
      # Configurations generated by older kits have no cache settings.
      unset worker_cache_gib worker_cache_dir worker_cache_socket
      source "$kit/etc/workers.conf"
      start_worker_services || printf 'Could not restart all previous workers.\n' >&2
    fi
  fi
  release_setup
  exit "$result"
}
trap finish_worker_setup EXIT
stop_worker_services
configuration_replaced=1
mv -- "$staging/connection" "$kit/etc/$connection_name"
mv -- "$config" "$kit/etc/workers.conf"
start_worker_services
