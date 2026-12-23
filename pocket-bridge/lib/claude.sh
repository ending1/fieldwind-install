#!/data/data/com.termux/files/usr/bin/bash
# claude (FieldWind native mode): Anthropic's linux-arm64 Claude Code, run in Termux
# through glibc and the launcher in $PREFIX/libexec/claude-code-android. See install.sh.
# Installed as $PREFIX/bin/claude by install.sh, and kept up to date by the bridge.
P=/data/data/com.termux/files/usr
D=${POCKET_CLAUDE_HOME:-$HOME/.local/share/pocket-claude}
RT=$P/libexec/claude-code-android
V=$(cat "$D/current" 2>/dev/null)
# A new version is tried once before it becomes the current one (lib/cliupdate.js).
TRY=${POCKET_CLAUDE_VERSION:-}; [ -z "$TRY" ] || V=$TRY
if [ -z "$V" ] || [ ! -x "$D/versions/$V" ]; then
  echo "claude: Claude Code is not installed for native mode; run the FieldWind install command again." >&2; exit 127
fi
# adb run-as and some contexts make termux-exec start programs through Android's linker,
# which refuses glibc programs; the Termux app does not need it either way.
export TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE=disable
export USE_BUILTIN_RIPGREP=0 DISABLE_AUTOUPDATER=1
L=$P/lib/libtermux-exec-ld-preload.so; [ -f "$L" ] || L=$P/lib/libtermux-exec.so
export LD_PRELOAD=$L
# glibc asks for the IPv4 and IPv6 addresses at once; some networks drop one answer, so
# every lookup waited the 5 s resolver timeout. Claude Code's first fetch of the claude.ai
# connectors gives up at 5 s, so connectors (Atlassian ...) came late or not at all.
# single-request-reopen notices the lost answer and asks again (5.3 s -> 0.2 s measured).
# The same fix as Ubuntu mode's resolv.conf (pocket-bridge.sh dns_fix).
export RES_OPTIONS="${RES_OPTIONS:-single-request-reopen}"

# After a Termux update (glibc, termux-exec) or a launcher change, test the Claude version
# again before using it; if it no longer starts, switch to an older one that does.
# "ok" holds the version and a fingerprint (size and time) of the files it depends on.
ctx() { stat -L -c '%s %Y' "$P/glibc/lib/ld-linux-aarch64.so.1" "$P/glibc/lib/libc.so.6" \
  "$RT/launcher" "$RT/execpath.so" "$L" "$D/versions/$1" 2>/dev/null | cksum | cut -d' ' -f1; }
works() { CC_NATIVE_PAYLOAD="$D/versions/$1" CC_NATIVE_STATE="$D/versions" timeout 60 "$RT/launcher" --version 2>/dev/null </dev/null | grep -q "^$1 "; }
note() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M')" "$1" >"$D/check.tmp.$$" && mv -f "$D/check.tmp.$$" "$D/check"; }
c=$(ctx "$V")
if [ -z "$TRY" ] && [ "$(cat "$D/ok" 2>/dev/null)" != "$V $c" ]; then
  if works "$V"; then
    echo "$V $c" >"$D/ok.tmp.$$" && mv -f "$D/ok.tmp.$$" "$D/ok"
    note "ok $V"
  else
    W=
    for v in $(ls -1 "$D/versions" 2>/dev/null | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | grep -vxF "$V" | sort -Vr); do
      [ -x "$D/versions/$v" ] && works "$v" && { W=$v; break; }
    done
    if [ -n "$W" ]; then
      echo "claude: $V does not start any more (Termux changed?); using $W" >&2
      echo "$W" >"$D/current.tmp.$$" && mv -f "$D/current.tmp.$$" "$D/current"
      echo "$W $(ctx "$W")" >"$D/ok.tmp.$$" && mv -f "$D/ok.tmp.$$" "$D/ok"
      note "fallback $V $W"; V=$W
    else
      note "fail $V"
      echo "claude: Claude Code $V does not start in this Termux (after a package update?). Run the FieldWind install command again." >&2
      exit 70
    fi
  fi
fi

export CC_NATIVE_PAYLOAD="$D/versions/$V" CC_NATIVE_STATE="$D/versions"
# Grep/Glob tools instead of the embedded find/grep that cannot start here (README). Not for
# subcommands (auth, mcp ...) and --version/--help, which do not take the option.
case "${1:-}" in
  auth|mcp|plugin|plugins|update|upgrade|install|doctor|config|setup-token|migrate-installer|-v|--version|-h|--help) ;;
  *) set -- --allowedTools Grep,Glob "$@" ;;
esac
exec "$RT/launcher" "$@"
