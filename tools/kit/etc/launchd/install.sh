# shellcheck shell=bash

launch_domain="gui/$UID"
launch_directory="$HOME/Library/LaunchAgents"
launch_prefix=org.bazel-contrib.kit

prepare_launch_agents() {
  need launchctl
  launchctl print "$launch_domain" >/dev/null || die "Run setup from a logged-in macOS user session."
  mkdir -p -- "$launch_directory"
  private_directory "$kit/var/log"
}

stop_launch_agent() {
  local label="$launch_prefix.$1"
  if launchctl print "$launch_domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$launch_domain/$label"
  fi
}

install_launch_agent() {
  local service=$1 command=$2 slot=${3:-} escaped
  local label="$launch_prefix.$service"
  local plist="$launch_directory/$label.plist"
  local argument=
  if [[ -n $slot ]]; then argument="<string>$slot</string>"; fi
  escaped=$(printf '%s' "$kit" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\\&|]/\\&/g')
  sed -e "s|@KIT@|$escaped|g" -e "s|@SERVICE@|$service|g" -e "s|@COMMAND@|$command|g" \
    -e "s|@ARGUMENT@|$argument|g" "$kit/etc/launchd/service.plist" > "$plist"
  launchctl enable "$launch_domain/$label"
  launchctl bootstrap "$launch_domain" "$plist"
}

start_services() {
  local service
  prepare_launch_agents
  for service in backend gateway; do
    stop_launch_agent "$service"
    install_launch_agent "$service" "$service"
  done
}

stop_worker_services() {
  local plist service
  prepare_launch_agents
  for plist in "$launch_directory/$launch_prefix".worker-*.plist; do
    [[ -f $plist ]] || continue
    service=${plist##*/}
    service=${service#"$launch_prefix".}
    service=${service%.plist}
    [[ $service =~ ^worker-[0-9]+$ ]] || continue
    stop_launch_agent "$service"
    rm -- "$plist"
  done
}

start_worker_services() {
  local worker
  for ((worker=1; worker<=worker_count; worker++)); do
    install_launch_agent "worker-$worker" worker "$worker"
  done
  printf 'Started %s Darwin worker(s). Worker logs are in %s.\n' "$worker_count" "$kit/var/log"
}
