#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/setup-common.sh"
source "$kit/etc/install-services.sh"

require_user
usage() {
  printf 'Usage: ./svc.sh {install|start|stop|restart|status|uninstall}\n'
}
[[ $# -eq 1 ]] || { usage >&2; exit 2; }
case $1 in
  -h|--help) usage; exit 0 ;;
  status) worker_services_status; exit ;;
  install|start|stop|restart|uninstall) ;;
  *) usage >&2; exit 2 ;;
esac

lock_setup workers
case $1 in
  install)
    load_worker_config
    if worker_services_active; then die "Stop the worker services before installing."; fi
    install_worker_services
    ;;
  start|restart)
    load_worker_config
    worker_services_installed || die "Run ./svc.sh install first."
    if [[ $1 = restart ]]; then
      stop_worker_services
    elif worker_services_active; then
      start_worker_services
      exit 0
    fi
    # Apply changes made by config.sh while the services were stopped.
    configure_worker_services
    start_worker_services
    ;;
  stop)
    if worker_services_installed; then stop_worker_services; fi
    ;;
  uninstall)
    if worker_services_installed; then
      stop_worker_services
      uninstall_worker_services
    fi
    ;;
esac
