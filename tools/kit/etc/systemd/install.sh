# shellcheck shell=bash

start_services() {
  local service services=(bazel-backend.service bazel-tools-site.service bazel-execution-gateway.service)
  need systemctl
  systemctl --user show-environment >/dev/null
  for service in "${services[@]}"; do install_unit "$service"; done
  systemctl --user daemon-reload
  systemctl --user enable "${services[@]}"
  systemctl --user restart "${services[@]}"
}
