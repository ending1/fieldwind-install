# Native mode runtime (no proot)

In native mode ("기본 모드" in install.sh, the default from 0.40) Claude Code runs straight in Termux. Anthropic's
linux-arm64 `claude` is a glibc program; Termux runs it through its glibc packages
(`glibc-runner`, `patchelf-glibc`) and the two small helpers here.

- `launcher.c`, `execpath-shim.c`: unchanged copies from
  [ferrumclaudepilgrim/claude-code-android](https://github.com/ferrumclaudepilgrim/claude-code-android)
  commit `ac6a960f0fea00f09c011c63f2f3ce82742f9edd` (`native/`). `execpath-shim.c` is
  George Taylor Buchanan's (gtbuchanan/claude-code-termux), `launcher.c` adapted from his
  launcher. MIT: `LICENSE` (Buchanan) and `LICENSE.claude-code-android`.
- `launcher`, `execpath.so`: built from those sources on a phone with Termux's clang by
  `build.sh` (the same flags as claude-code-android's build-native-runtime.sh). install.sh
  downloads them from the install repo and checks their sha256.
- `../lib/claude.sh`: installed as `$PREFIX/bin/claude` (install.sh, and the bridge at start
  when it differs, so bridge updates carry it). Picks the version from
  `~/.local/share/pocket-claude/current` and starts it through the launcher. When the files it
  depends on change (glibc, termux-exec, launcher, the Claude binary: size and time, in `ok`),
  it runs `--version` again first; if that fails it switches `current` to the newest older
  version that starts. The last result is in `check` for the health check.

Why `--allowedTools Grep,Glob` (lib/claude.sh): Claude Code 2.1.334 otherwise drops its Grep and
Glob tools and puts `find`/`grep` functions in the shell that re-run its own binary
(`process.execPath`) as bfs/ugrep. Those start with Termux's bionic LD_PRELOAD and fail
("invalid ELF header"). Asking for Grep/Glob at launch turns the embedded tools off, and with
`USE_BUILTIN_RIPGREP=0` they use Termux's `rg`. Checked on a phone 2026-12-14 and, with 2.1.356,
2026-12-23.
