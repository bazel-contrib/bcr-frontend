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

authorize_launchd() {
  ((launch_authorized)) && return
  need launchctl
  need sudo
  printf 'Installing LaunchDaemons requires administrator access (sudo).\n' >&2
  sudo -v || die "Could not get administrator access to manage LaunchDaemons."
  launch_authorized=1
}

daemon_loaded() {
  authorize_launchd
  sudo launchctl print "$launch_domain/$launch_prefix.$1" >/dev/null 2>&1
}

legacy_agent_loaded() {
  launchctl print "$legacy_domain/$launch_prefix.$1" >/dev/null 2>&1
}

remove_legacy_agent() {
  local service=$1
  if legacy_agent_loaded "$service"; then
    launchctl bootout "$legacy_domain/$launch_prefix.$service" || return
  fi
  rm -f -- "$legacy_directory/$launch_prefix.$service.plist"
}

prepare_launch_daemons() {
  authorize_launchd
  private_directory "$kit/var/log"
}

stop_launch_daemon() {
  local service=$1
  remove_legacy_agent "$service" || return
  if daemon_loaded "$service"; then
    sudo launchctl bootout "$launch_domain/$launch_prefix.$service" || return
  fi
}

# Escape a value for XML text and then for a sed replacement.
plist_value() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\\&|]/\\&/g'
}

install_launch_daemon() {
  local service=$1 command=$2 slot=${3:-} rendered
  local label="$launch_prefix.$service"
  local plist="$launch_directory/$label.plist"
  local argument= user group
  if [[ -n $slot ]]; then argument="<string>$slot</string>"; fi
  user=$(id -un) && group=$(id -gn) || return
  rendered=$(mktemp) || return
  if ! sed -e "s|@KIT@|$(plist_value "$kit")|g" -e "s|@SERVICE@|$service|g" \
      -e "s|@COMMAND@|$command|g" -e "s|@ARGUMENT@|$argument|g" \
      -e "s|@USER@|$(plist_value "$user")|g" -e "s|@GROUP@|$(plist_value "$group")|g" \
      -e "s|@HOME@|$(plist_value "$HOME")|g" \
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
}

start_worker_services() {
  local worker
  prepare_launch_daemons || return
  for ((worker=1; worker<=worker_count; worker++)); do
    install_launch_daemon "worker-$worker" worker "$worker" || return
  done
  printf 'Started %s Darwin worker(s) as LaunchDaemons running as %s. Worker logs are in %s.\n' \
    "$worker_count" "$(id -un)" "$kit/var/log"
}
