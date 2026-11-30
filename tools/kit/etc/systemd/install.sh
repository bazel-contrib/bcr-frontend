# shellcheck shell=bash

start_services() {
  local service services=(bazel-backend.service bazel-execution-gateway.service)
  need systemctl
  systemctl --user show-environment >/dev/null
  for service in "${services[@]}"; do install_unit "$service"; done
  systemctl --user daemon-reload
  systemctl --user enable "${services[@]}"
  systemctl --user restart "${services[@]}"
}

stop_worker_services() {
  systemctl --user show-environment >/dev/null
  # Stop old instances before changing the target so removed slots stay stopped.
  if systemctl --user is-active --quiet bazel-execution-workers.target; then
    systemctl --user stop bazel-execution-workers.target
  fi
}

start_worker_services() {
  local target=bazel-execution-workers.target worker
  install_unit bazel-execution-worker@.service
  install_unit "$target"
  mkdir -p -- "$units/$target.d"
  {
    printf '[Unit]\n'
    for ((worker=1; worker<=worker_count; worker++)); do
      printf 'Wants=bazel-execution-worker@%s.service\n' "$worker"
    done
  } > "$units/$target.d/worker-count.conf"
  systemctl --user daemon-reload
  systemctl --user enable --now "$target"
  printf 'Started %s worker service(s). Check them with systemctl --user status "%s".\n' "$worker_count" "$target"
}
