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

write_launch_daemon() {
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
}

load_launch_daemon() {
  local label="$launch_prefix.$1"
  sudo launchctl enable "$launch_domain/$label" || return
  sudo launchctl bootstrap "$launch_domain" "$launch_directory/$label.plist"
}

install_launch_daemon() {
  write_launch_daemon "$@" || return
  load_launch_daemon "$1"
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
  # Foreground mode and interactive configuration need no administrator access.
  if launchctl print "$launch_domain/$launch_prefix.worker-cache" >/dev/null 2>&1; then return 0; fi
  while IFS= read -r service; do
    if legacy_agent_loaded "$service" ||
       launchctl print "$launch_domain/$launch_prefix.$service" >/dev/null 2>&1; then return 0; fi
  done < <(installed_workers)
  return 1
}

worker_services_installed() {
  [[ -f "$launch_directory/$launch_prefix.worker-cache.plist" || -n $(installed_workers) ]]
}

stop_worker_services() {
  local service
  prepare_launch_daemons || return
  while IFS= read -r service; do
    stop_launch_daemon "$service" || return
  done < <(installed_workers)
  stop_launch_daemon worker-cache
}

configure_worker_services() {
  local service worker
  prepare_launch_daemons || return
  if ((${worker_cache_gib:-0})); then
    write_launch_daemon worker-cache worker-cache || return
  else
    sudo rm -f -- "$launch_directory/$launch_prefix.worker-cache.plist" || return
  fi
  for ((worker=1; worker<=worker_count; worker++)); do
    write_launch_daemon "worker-$worker" worker "$worker" || return
  done
  while IFS= read -r service; do
    remove_legacy_agent "$service" || return
    if ((10#${service#worker-} > worker_count)); then
      sudo rm -f -- "$launch_directory/$launch_prefix.$service.plist" || return
    fi
  done < <(installed_workers)
}

install_worker_services() {
  configure_worker_services
}

start_worker_services() {
  local service target details
  authorize_launchd
  if [[ -f "$launch_directory/$launch_prefix.worker-cache.plist" ]] &&
     ! daemon_loaded worker-cache; then
    load_launch_daemon worker-cache || return
  fi
  while IFS= read -r service; do
    target="$launch_domain/$launch_prefix.$service"
    if details=$(launch_job "$launch_domain" print "$target" 2>/dev/null); then
      if ! launch_job_has_process "$details"; then
        launch_job "$launch_domain" kickstart "$target" || return
      fi
    elif ! legacy_agent_loaded "$service"; then
      load_launch_daemon "$service" || return
    fi
  done < <(installed_workers)
}

worker_services_status() {
  local service details result=0
  worker_services_installed || { printf 'Worker services are not installed.\n'; return 1; }
  while IFS= read -r service; do
    if details=$(launchctl print "$launch_domain/$launch_prefix.$service" 2>/dev/null) ||
       details=$(launchctl print "$legacy_domain/$launch_prefix.$service" 2>/dev/null); then
      printf '%s\n' "$details"
      if ! launch_job_has_process "$details"; then result=1; fi
    else
      printf '%s is stopped.\n' "$service"
      result=1
    fi
  done < <(installed_worker_services)
  return "$result"
}

installed_worker_services() {
  if [[ -f "$launch_directory/$launch_prefix.worker-cache.plist" ]]; then printf '%s\n' worker-cache; fi
  installed_workers
}

uninstall_worker_services() {
  local service
  while IFS= read -r service; do
    sudo rm -f -- "$launch_directory/$launch_prefix.$service.plist" || return
  done < <(installed_workers)
  sudo rm -f -- "$launch_directory/$launch_prefix.worker-cache.plist"
}
