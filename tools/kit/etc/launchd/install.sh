# shellcheck shell=bash

# Services run as LaunchDaemons in the system domain with UserName set to the
# setup user, so they start at boot and survive logout. Setup itself stays
# unprivileged; only the launchctl and /Library/LaunchDaemons steps use sudo.
launch_domain=system
launch_directory=/Library/LaunchDaemons
launch_prefix=org.bazel-contrib.kit

# Earlier kits installed per-user LaunchAgents. They are removed on upgrade so
# the same worker identity never runs twice.
legacy_domain="gui/$UID"
legacy_directory="$HOME/Library/LaunchAgents"

launch_authorized=0
# The scheduler accepts actions up to one hour plus time for staging and upload.
worker_exit_timeout=3900

authorize_launchd() {
  ((launch_authorized)) && return
  need launchctl
  need sudo
  printf 'Installing LaunchDaemons requires administrator access (sudo).\n' >&2
  sudo -v || die "Could not get administrator access to manage LaunchDaemons."
  launch_authorized=1
}

launch_job() {
  local domain=$1
  shift
  if [[ $domain = "$launch_domain" ]]; then
    authorize_launchd
    sudo launchctl "$@"
  else
    launchctl "$@"
  fi
}

daemon_loaded() {
  launch_job "$launch_domain" print "$launch_domain/$launch_prefix.$1" >/dev/null 2>&1
}

legacy_agent_loaded() {
  launch_job "$legacy_domain" print "$legacy_domain/$launch_prefix.$1" >/dev/null 2>&1
}

launch_job_has_process() {
  grep -Eq '^[[:space:]]*pid = [0-9]+$' <<< "$1"
}

wait_for_launch_job() {
  local domain=$1 target=$2 deadline=$3 state=$4 details
  while details=$(launch_job "$domain" print "$target" 2>/dev/null); do
    if [[ $state = idle ]] &&
      ! launch_job_has_process "$details"; then
      return 0
    fi
    if ((SECONDS >= deadline)); then
      printf 'Timed out waiting for %s to become %s.\n' "$target" "$state" >&2
      return 1
    fi
    sleep 1
  done
}

bootout_launch_job() {
  local domain=$1 target="$1/$launch_prefix.$2"
  if launch_job "$domain" print "$target" >/dev/null 2>&1; then
    launch_job "$domain" bootout "$target" || return
    wait_for_launch_job "$domain" "$target" "$((SECONDS + worker_exit_timeout))" unloaded
  fi
}

remove_legacy_agent() {
  local service=$1
  bootout_launch_job "$legacy_domain" "$service" || return
  rm -f -- "$legacy_directory/$launch_prefix.$service.plist"
}

prepare_launch_daemons() {
  authorize_launchd
  private_directory "$kit/var/log"
}

stop_launch_daemon() {
  local service=$1 target="$launch_domain/$launch_prefix.$1" plist
  remove_legacy_agent "$service" || return
  plist="$launch_directory/$launch_prefix.$service.plist"
  # Workers installed with SuccessfulExit=false stay loaded but idle after a
  # clean SIGTERM. Give them time to finish accepted actions before bootout.
  if [[ $service = worker-* && -f $plist &&
        $(/usr/bin/plutil -extract KeepAlive.SuccessfulExit raw "$plist" 2>/dev/null) = false ]] &&
     daemon_loaded "$service"; then
    local details
    details=$(launch_job "$launch_domain" print "$target") || return
    if launch_job_has_process "$details"; then
      launch_job "$launch_domain" kill SIGTERM "$target" || return
      wait_for_launch_job "$launch_domain" "$target" "$((SECONDS + worker_exit_timeout))" idle || return
    fi
  fi
  bootout_launch_job "$launch_domain" "$service"
}

# Escape a value for XML text and then for a sed replacement.
plist_value() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\\&|]/\\&/g'
}

install_launch_daemon() {
  local service=$1 command=$2 slot=${3:-} rendered
  local label="$launch_prefix.$service"
  local plist="$launch_directory/$label.plist"
  local argument= user group keep_alive='<true/>' exit_timeout=30
  if [[ -n $slot ]]; then
    argument="<string>$slot</string>"
    keep_alive='<dict><key>SuccessfulExit</key><false/></dict>'
    exit_timeout=$worker_exit_timeout
  fi
  user=$(id -un) && group=$(id -gn) || return
  rendered=$(mktemp) || return
  if ! sed -e "s|@KIT@|$(plist_value "$kit")|g" -e "s|@SERVICE@|$service|g" \
      -e "s|@COMMAND@|$command|g" -e "s|@ARGUMENT@|$argument|g" \
      -e "s|@USER@|$(plist_value "$user")|g" -e "s|@GROUP@|$(plist_value "$group")|g" \
      -e "s|@HOME@|$(plist_value "$HOME")|g" -e "s|@KEEPALIVE@|$keep_alive|g" \
      -e "s|@EXIT_TIMEOUT@|$exit_timeout|g" \
      "$kit/etc/launchd/service.plist" > "$rendered" ||
    ! /usr/bin/plutil -lint -s "$rendered"; then
    rm -f -- "$rendered"
    return 1
  fi
  # launchd refuses daemon plists that are not owned by root or are writable by others.
  sudo install -m 644 -o root -g wheel -- "$rendered" "$plist" || { rm -f -- "$rendered"; return 1; }
  rm -f -- "$rendered"
  sudo launchctl enable "$launch_domain/$label" || return
  sudo launchctl bootstrap "$launch_domain" "$plist"
}

start_services() {
  local service
  prepare_launch_daemons || return
  for service in backend gateway; do
    stop_launch_daemon "$service" || return
    if [[ $service = gateway && -z $relay ]]; then
      sudo rm -f -- "$launch_directory/$launch_prefix.$service.plist" || return
    else
      install_launch_daemon "$service" "$service" || return
    fi
  done
}

# Prints the service name of each installed worker, daemon or legacy agent.
installed_workers() {
  local plist service
  for plist in "$launch_directory/$launch_prefix".worker-*.plist \
      "$legacy_directory/$launch_prefix".worker-*.plist; do
    [[ -f $plist ]] || continue
    service=${plist##*/}
    service=${service#"$launch_prefix".}
    service=${service%.plist}
    [[ $service =~ ^worker-[0-9]+$ ]] || continue
    printf '%s\n' "$service"
  done | sort -u
}

worker_services_active() {
  local service
  if [[ -f "$launch_directory/$launch_prefix.worker-cache.plist" ]] && daemon_loaded worker-cache; then
    return 0
  fi
  while IFS= read -r service; do
    if legacy_agent_loaded "$service" || daemon_loaded "$service"; then return 0; fi
  done < <(installed_workers)
  return 1
}

stop_worker_services() {
  local service
  prepare_launch_daemons || return
  while IFS= read -r service; do
    stop_launch_daemon "$service" || return
    sudo rm -f -- "$launch_directory/$launch_prefix.$service.plist" || return
  done < <(installed_workers)
  stop_launch_daemon worker-cache || return
  sudo rm -f -- "$launch_directory/$launch_prefix.worker-cache.plist"
}

start_worker_services() {
  local worker target details
  prepare_launch_daemons || return
  if ((${worker_cache_gib:-0})) && ! daemon_loaded worker-cache; then
    install_launch_daemon worker-cache worker-cache || return
  fi
  for ((worker=1; worker<=worker_count; worker++)); do
    target="$launch_domain/$launch_prefix.worker-$worker"
    if details=$(launch_job "$launch_domain" print "$target" 2>/dev/null); then
      # A partial rollback can leave the previous label loaded but idle.
      if ! launch_job_has_process "$details"; then
        launch_job "$launch_domain" kickstart "$target" || return
      fi
    elif ! legacy_agent_loaded "worker-$worker"; then
      install_launch_daemon "worker-$worker" worker "$worker" || return
    fi
  done
  printf 'Started %s Darwin worker(s) as LaunchDaemons running as %s. Worker logs are in %s.\n' \
    "$worker_count" "$(id -un)" "$kit/var/log"
}
