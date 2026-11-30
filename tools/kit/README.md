# Bazel deployment kit

The kit bundles the Bazel backend with an embedded Tools web UI, the Bazel Frontend agent,
invocation Iroh viewer, and remote execution Iroh gateway. The Linux ZIP
also includes the native remote execution worker and systemd templates.
The macOS ZIP includes launchd templates for the backend and gateway.

## Build a kit

Use the repository's Bazel version through Bazelisk. Build on a machine or VM
with the same OS and architecture as the destination.

| Destination | Build on | Command |
| --- | --- | --- |
| Linux x86-64 | Linux x86-64 | `bazel build //tools/kit:systemd` |
| Linux ARM64 | AArch64 Linux or an ARM64 Linux VM | `bazel build //tools/kit:systemd` |
| macOS (Apple silicon or Intel) | macOS of the same architecture, with Xcode Command Line Tools | `bazel build //tools/kit:launchd` |

On an Apple silicon Mac building for Linux ARM64, run the Linux command inside
an ARM64 Linux VM. For Linux x86-64 from macOS, use an x86-64 Linux VM or builder.
Both kits embed the Tools UI with dummy registry data in the backend executable.
The build can run without initializing the registry submodule.

The output is `bazel-bin/tools/kit/bazel-kit-systemd.zip` or
`bazel-bin/tools/kit/bazel-kit-launchd.zip`. The architecture follows the build
host, so include it in the filename if publishing multiple Linux or macOS ZIPs.
Use a build environment with a compatible system C library for the Linux VM.

## Set up the backend

You need an unprivileged service account, Bash, OpenSSL, curl, jq, Caddy 2,
and a reachable Iroh relay URL. On macOS, run setup as the user who will own the
LaunchAgents, from a logged-in session. On Linux, use a systemd user session.
Choose a shared DNS name for the Tools UI and HTTP APIs, plus four names for the gRPC endpoints.

```sh
unzip bazel-kit-systemd.zip -d ~/bazel-kit  # use bazel-kit-launchd.zip on macOS
cd ~/bazel-kit
./setup-backend
```

Setup prompts for hostnames, loopback ports, database and cache directories,
the Iroh relay, the execution instance and pool names, and the Linux worker
architecture. It creates distinct
private tokens under `etc/tokens/`, emits `etc/Caddyfile` and
`etc/client.bazelrc`, and offers to install and start the services. Starting
the services also creates a native Linux pool and instance in SQLite and
publishes its ticket under `etc/tickets/`. Rerunning setup preserves the
existing tokens, gateway identity, and database unless you choose new paths.

The Caddyfile uses HTTPS on port 443 and proxies gRPC to loopback over h2c.
Point the configured names at your reverse proxy, then use the generated
Caddyfile as Caddy's configuration or merge its site blocks into an existing
configuration. Run `caddy validate --config etc/Caddyfile --adapter caddyfile`
before reloading your Caddy service. Use DNS-only records for direct public certificate issuance
on 443, or configure Caddy with your certificate and issuance method.
Protect the Caddyfile and client bazelrc as credentials. The generated Caddy
configuration gates standalone BES and cache gRPC with separate bearer tokens.
The shared UI hostname also serves build event views and cache status, which
the backend exposes without bearer authentication. Use a trusted network or
apply your site's access policy to that hostname before exposing it publicly.

Open the configured UI hostname. Build Events, Remote Cache, Remote Execution,
and Bazel Frontend use that origin by default. In **Tools → Settings**, enter
the credentials for the tools you use. The execution viewer and admin tokens are
`etc/tokens/execution-viewer` and `etc/tokens/execution-admin`. Use the agent
gRPC hostname with `bin/bazel_frontend` and the corresponding agent token.
`bin/invocation-iroh --help` describes issuing Iroh viewer tickets.

To build on a client, transfer the private `etc/client.bazelrc` to that client.

```sh
bazel --bazelrc=/path/to/client.bazelrc build --config=kit-bes --config=kit-exec //path:target
```

Use `--config=kit-cache` in place of `--config=kit-exec` for standalone
caching. The execution endpoint serves its own cache.

## Set up Linux workers

Use Linux with systemd, Bubblewrap, `prlimit`, and unprivileged user
namespaces available to the worker account. Install action-specific tools on
the worker as needed. On a separate VM, copy the appropriate Linux kit and
only the pool ticket. The macOS backend can schedule workers on these VMs
through its Iroh gateway. Native workers use Linux namespaces.

```sh
./setup-workers.sh
systemctl --user status bazel-execution-workers.target
journalctl --user -u 'bazel-execution-worker@*.service'
```

Setup prompts for the ticket, a persistent identity directory, and how many
single-slot workers to start. Rerun it to change capacity. It stops the current
target before changing its worker count and retains each instance's identity.

On Linux, enable lingering for the service user with
`sudo loginctl enable-linger YOUR_USER` to bring enabled units up at boot
without a login session. Backend logs are available from
`journalctl --user -u bazel-backend.service`. On macOS, the LaunchAgents start
with the user session and write logs to `var/log/` in the extracted kit.
