"""Package the deployment kit without depending on Bazel runfiles at runtime."""

_COMMON_FILES = {
    "//cmd/bazel_backend:bazel_backend_with_ui": "bin/bazel_backend",
    "//cmd/bazel_frontend": "bin/bazel_frontend",
    "//tools/invocation-iroh": "bin/invocation-iroh",
    ":README.md": "README.md",
    ":bin/run-service": "bin/run-service",
    ":etc/tokens/README.md": "etc/tokens/README.md",
    ":setup-backend": "setup-backend",
    ":setup-common.sh": "setup-common.sh",
    "//tools/remote-execution-worker:remote-execution-gateway": "bin/remote-execution-gateway",
}

def kit_zip(name, os, files):
    kit_files = _COMMON_FILES | files
    package_path = native.package_name()
    native.genrule(
        name = name,
        srcs = kit_files.keys(),
        outs = ["bazel-kit-%s.zip" % name],
        cmd = "$(location @bazel_tools//tools/zip:zipper) cC $@ " + " ".join([
            "'%s/%s=$(location %s)'" % (package_path, path, label)
            for label, path in kit_files.items()
        ]),
        tags = ["manual"],
        target_compatible_with = ["@platforms//os:" + os],
        tools = ["@bazel_tools//tools/zip:zipper"],
        visibility = ["//visibility:public"],
    )
