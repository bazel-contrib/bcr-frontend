# shellcheck shell=bash

start_services() {
  local domain="gui/$UID" directory="$HOME/Library/LaunchAgents" escaped service label plist
  need launchctl
  launchctl print "$domain" >/dev/null || die "Run setup from a logged-in macOS user session."
  mkdir -p -- "$directory"
  private_directory "$kit/var/log"
  escaped=$(printf '%s' "$kit" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\&|]/\\&/g')
  for service in backend site gateway; do
    label="org.bazel-contrib.kit.$service"
    plist="$directory/$label.plist"
    if launchctl print "$domain/$label" >/dev/null 2>&1; then
      launchctl bootout "$domain/$label"
    fi
    sed -e "s|@KIT@|$escaped|g" -e "s|@SERVICE@|$service|g" "$kit/etc/launchd/service.plist" > "$plist"
    launchctl enable "$domain/$label"
    launchctl bootstrap "$domain" "$plist"
  done
}
