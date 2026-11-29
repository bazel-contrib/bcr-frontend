"provides the release_archive rule"

def _write_executable_action(ctx, archive_file):
    ctx.actions.write(
        output = ctx.outputs.executable,
        content = """
{server} "$@" {archive_file}
""".format(
            server = ctx.executable._releaseserver.short_path,
            archive_file = archive_file.short_path,
        ),
        is_executable = True,
    )

def _compile_release_action(ctx):
    output = ctx.actions.declare_file(ctx.label.name + ".tar")

    # Build arguments for the compiler
    args = ctx.actions.args()
    args.add("--output_file")
    args.add(output)
    args.add("--index_html_file")
    args.add(ctx.file.index_html)
    args.add("--registry_file")
    args.add(ctx.file.registry_file)
    if ctx.file.module_registry_symbols_file:
        args.add("--module_registry_symbols_file")
        args.add(ctx.file.module_registry_symbols_file)
    if ctx.file.module_registry_packages_file:
        args.add("--module_registry_packages_file")
        args.add(ctx.file.module_registry_packages_file)
    if ctx.file.bazel_flag_db_file:
        args.add("--bazel_flag_db_file")
        args.add(ctx.file.bazel_flag_db_file)
    if ctx.file.prerendered_pages_tar:
        args.add("--prerendered_pages_tar")
        args.add(ctx.file.prerendered_pages_tar)

    # Collect files to exclude from hashing
    exclude_from_hash = [src.basename for src in ctx.files.srcs]

    if len(exclude_from_hash) > 0:
        args.add("--exclude_from_hash", ",".join(exclude_from_hash))

    for f in ctx.files.asset_trees:
        args.add("--asset_tree", f.path)

    for f in ctx.files.modules_srcs:
        args.add("--modules_src", f)

    # Positional args (asset files) must come last, after all flags
    args.add_all(ctx.files.srcs)
    args.add_all(ctx.files.hashed_srcs)

    # Build inputs list
    inputs = ctx.files.srcs + ctx.files.hashed_srcs + ctx.files.asset_trees + ctx.files.modules_srcs + [
        ctx.file.index_html,
        ctx.file.registry_file,
    ] + (
        [ctx.file.module_registry_symbols_file] if ctx.file.module_registry_symbols_file else []
    ) + (
        [ctx.file.module_registry_packages_file] if ctx.file.module_registry_packages_file else []
    ) + (
        [ctx.file.bazel_flag_db_file] if ctx.file.bazel_flag_db_file else []
    ) + (
        [ctx.file.prerendered_pages_tar] if ctx.file.prerendered_pages_tar else []
    )

    ctx.actions.run(
        executable = ctx.executable._releasecompiler,
        arguments = [args],
        inputs = inputs,
        outputs = [output],
        mnemonic = "CompileRelease",
        progress_message = "Compiling app release",
    )

    return output

def _release_archive_impl(ctx):
    archive_file = _compile_release_action(ctx)
    _write_executable_action(ctx, archive_file)

    return [
        DefaultInfo(
            files = depset([archive_file]),
            runfiles = ctx.runfiles(files = [archive_file, ctx.executable._releaseserver]),
        ),
    ]

release_archive = rule(
    implementation = _release_archive_impl,
    attrs = {
        "asset_trees": attr.label_list(doc = "Static asset directories included under their directory names."),
        "hashed_srcs": attr.label_list(allow_files = True),
        "modules_srcs": attr.label_list(
            allow_files = True,
            doc = "Files to include under modules/ in the tarball, preserving subdirectory structure",
        ),
        "srcs": attr.label_list(allow_files = True),
        "index_html": attr.label(allow_single_file = True, mandatory = True),
        "registry_file": attr.label(allow_single_file = True, mandatory = True),
        "module_registry_symbols_file": attr.label(allow_single_file = True, mandatory = True),
        "module_registry_packages_file": attr.label(
            allow_single_file = True,
            doc = "Optional ModuleRegistryPackages proto. Gzipped into the tarball as packages.<hash>.pb.gz; the frontend lazy-loads it for the packages tab.",
        ),
        "bazel_flag_db_file": attr.label(
            allow_single_file = True,
            doc = "Optional BazelFlagDb proto. Gzipped into the tarball as bazelflagdb.pb.gz; the frontend lazy-loads it on first navigation to /bazel/flags.",
        ),
        "prerendered_pages_tar": attr.label(
            allow_single_file = [".tar"],
            doc = "Optional tar of prerendered HTML pages whose entries are merged into the release tarball verbatim.",
        ),
        "_releasecompiler": attr.label(
            default = "//cmd/releasecompiler",
            executable = True,
            cfg = "exec",
        ),
        "_releaseserver": attr.label(
            default = "//cmd/releaseserver",
            executable = True,
            cfg = "exec",
        ),
    },
    executable = True,
)
