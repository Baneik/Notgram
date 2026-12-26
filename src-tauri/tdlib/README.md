# TDLib runtime

The Windows x64 runtime is pinned to TDLib 1.8.72. Until a release URL is
published, `npm run tdlib:fetch` looks for the pinned ZIP in `artifacts/tdlib/`.
Use `npm run tdlib:fetch -- -ArchivePath <zip>` to provide a different location.
Add `-Force` only to replace an existing mismatched runtime. The archive and each DLL
are checked against `scripts/tdlib/version.json` before this directory changes.
Run `npm run tdlib:build` instead to build the pinned official TDLib source and
populate this directory locally. Runtime files remain ignored by Git.
Each revision gets a separate source and build tree under `vendor/tdlib-build/<short-commit>/`.

## Schema compatibility

`npm run tdlib:check` runs offline as part of `npm run check`. It checks the Rust
request allowlist and literal native types, static TypeScript request fields,
administrator rights, ephemeral update routing and MessageContent handling.
Dynamic fields and spread arguments still need transport and Rust tests.

For upgrades, pin the official commit and the LF-normalized SHA-256 of
`td/generate/scheme/td_api.tl` in `scripts/tdlib/version.json`. With that checkout
in the build tree, run `node scripts/verify-tdlib-schema.mjs --write` and review
the generated declaration subset and its checksum. Regenerate when using new
types or methods. When available, the checker compares the local source with
the pinned hash and regenerates the subset in memory. TDLib declarations in
`scripts/tdlib/schema.txt` are covered by [the TDLib license](licenses/TDLib-LICENSE_1_0.txt).

## Database upgrades

TDLib 1.8.72 upgrades the message database from version 14 to 15 and enables
FTS secure deletion. Fully exit all clients before taking a consistent backup
of each account's database, binlog, files, protected key records and Notgram
state, including any custom storage paths. Keep the original Windows user and
key configuration. Validate upgrades on a separate copy. Before restoring,
stop the new client and set the upgraded data aside. Restore the complete
pre-upgrade backup together with its matching runtime in isolation. Opening
version 15 data directly in 1.8.66 can drop and recreate message tables.
Keep production updates forward-only.

Expected JSON dynamic library names:

- Windows: `tdjson.dll`
- macOS: `libtdjson.dylib`
- Linux: `libtdjson.so`

You can instead set `NOTGRAM_TDLIB_PATH` to the dynamic library or its containing directory.

Windows builds also include the OpenSSL and zlib runtime DLLs required by
`tdjson.dll`. Dependency licenses are stored in `licenses/` and packaged with
the application. The pinned TDLib commit, vcpkg baseline, prebuilt archive, and
required runtime files are recorded in `scripts/tdlib/version.json`; verify a
populated runtime with `npm run verify:tdlib -- -RequirePinnedHashes`.
