"""Expose a Linux worker ZIP built for the Mac's Linux guest architecture."""

def _linux_worker_payload_impl(ctx):
    archive = ctx.getenv("BAZEL_KIT_LINUX_WORKERS", "")
    if not archive or not archive.startswith("/") or not ctx.path(archive).exists:
        fail("Set --repo_env=BAZEL_KIT_LINUX_WORKERS=/absolute/path/bazel-kit-linux-workers.zip. See tools/kit/README.md.")
    ctx.watch(ctx.path(archive))
    ctx.symlink(ctx.path(archive), "workers.zip")
    ctx.file("BUILD.bazel", 'exports_files(["workers.zip"])\n')

linux_worker_payload = repository_rule(
    implementation = _linux_worker_payload_impl,
    local = True,
)
