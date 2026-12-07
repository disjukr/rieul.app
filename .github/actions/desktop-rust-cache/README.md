# Desktop Rust build cache

Native CI builds the release dependency profiles for both Cargo workspaces
(the daemon under the repository root and GPUI under `daemon/gui`). Successful
native CI runs on trusted `main` can save these dependencies. Pull requests and
installer builds only restore them. Release tags can read the default branch's
cache, but cannot read caches written by a different release tag.

Keep the platform namespace, runner architecture, Rust toolchain and compiler
environment aligned between native CI and installer jobs. The cache deliberately
excludes workspace crates; Cargo builds the app and daemon binaries for the
current source and release version. Installer packaging, signatures, notarization
and update metadata are produced fresh. If no cache is available, Cargo builds
normally.

To check reuse, look for the matching key and `Restored from cache` in the
desktop Rust cache step on each OS. Compare the MSI / macOS build step time with
a cold run separately from runner queue and notarization time.
