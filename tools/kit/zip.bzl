"""Package the deployment kit without depending on Bazel runfiles at runtime."""

_COMMON_FILES = {
    "//app/bcr:release": "share/frontend.tar",
    "//cmd/bazel_backend": "bin/bazel_backend",
    "//cmd/bazel_frontend": "bin/bazel_frontend",
    "//cmd/releaseserver": "bin/releaseserver",
    "//tools/invocation-iroh": "bin/invocation-iroh",
    "//tools/kit:README.md": "README.md",
    "//tools/kit:bin/run-service": "bin/run-service",
    "//tools/kit:etc/tokens/README.md": "etc/tokens/README.md",
    "//tools/kit:setup-backend": "setup-backend",
    "//tools/kit:setup-common.sh": "setup-common.sh",
    "//tools/remote-execution-worker:remote-execution-gateway": "bin/remote-execution-gateway",
}

def kit_zip(name, os, files):
    kit_files = _COMMON_FILES | files
    native.genrule(
        name = name,
        srcs = kit_files.keys(),
        outs = ["bazel-kit-%s.zip" % name],
        cmd = "$(location @bazel_tools//tools/zip:zipper) cC $@ " + " ".join([
            "'%s=$(location %s)'" % (path, label)
            for label, path in kit_files.items()
        ]),
        tags = ["manual"],
        target_compatible_with = ["@platforms//os:" + os],
        tools = ["@bazel_tools//tools/zip:zipper"],
        visibility = ["//visibility:public"],
    )
