#!/data/data/com.termux/files/usr/bin/bash
# claude (FieldWind native mode): Anthropic's linux-arm64 Claude Code, run in Termux
# through glibc and the launcher in $PREFIX/libexec/claude-code-android. See install.sh.
P=/data/data/com.termux/files/usr
D=${POCKET_CLAUDE_HOME:-$HOME/.local/share/pocket-claude}
V=$(cat "$D/current" 2>/dev/null)
if [ -z "$V" ] || [ ! -x "$D/versions/$V" ]; then
  echo "claude: Claude Code is not installed for native mode; run the FieldWind install command again." >&2; exit 127
fi
# adb run-as and some contexts make termux-exec start programs through Android's linker,
# which refuses glibc programs; the Termux app does not need it either way.
export TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE=disable
export USE_BUILTIN_RIPGREP=0 DISABLE_AUTOUPDATER=1
export CC_NATIVE_PAYLOAD="$D/versions/$V" CC_NATIVE_STATE="$D/versions"
L=$P/lib/libtermux-exec-ld-preload.so; [ -f "$L" ] || L=$P/lib/libtermux-exec.so
export LD_PRELOAD=$L
# Grep/Glob tools instead of the embedded find/grep that cannot start here (README). Not for
# subcommands (auth, mcp ...) and --version/--help, which do not take the option.
case "${1:-}" in
  auth|mcp|plugin|plugins|update|upgrade|install|doctor|config|setup-token|migrate-installer|-v|--version|-h|--help) ;;
  *) set -- --allowedTools Grep,Glob "$@" ;;
esac
exec "$P/libexec/claude-code-android/launcher" "$@"
