#!/data/data/com.termux/files/usr/bin/sh
# pocket-bridge launcher (runs on the Termux side). Starts the bridge inside proot Ubuntu, or
# straight in Termux in native mode (install.sh "기본 모드"; ~/.pocket-mode says "native"; no file = an old Ubuntu install).
# usage: pocket-bridge start|stop|restart|status|update|token|log|mode
PORT=${POCKET_PORT:-8765}
# Fixed paths: callers do not always set HOME (e.g. `run-as`), and the log must not move.
TH=/data/data/com.termux/files/home
LOG="${POCKET_LOG:-$TH/.pocket-bridge.log}"
MODE=$(cat "$TH/.pocket-mode" 2>/dev/null)
[ "$MODE" = native ] || MODE=ubuntu
# Run a command where the bridge lives (Ubuntu, or Termux itself with its usual environment).
if [ "$MODE" = native ]; then
  in_bridge() { env HOME="$TH" POCKET_MODE=native "$@"; }
  BR=$TH/pocket-bridge
else
  in_bridge() { proot-distro login ubuntu -- env POCKET_MODE=ubuntu "$@"; }
  BR=/root/pocket-bridge
fi

health() { curl -s -m 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q pocket-bridge; }
# ctl.js (inside proot) checks with our token that the program on the port is our
# bridge, and can ask it to quit. That covers a bridge pgrep cannot see: one started
# through adb run-as runs in another security context than the Termux app.
ctl() { in_bridge env POCKET_PORT="$PORT" node "$BR/ctl.js" "$@" 2>/dev/null; }
ours() { pgrep -f 'pocket-bridge/server.js' >/dev/null 2>&1 || [ "$(ctl check)" = ours ]; }

# Some mobile networks drop one of the two DNS answers when IPv4 and IPv6 addresses are
# asked for at once, so every lookup in Ubuntu waited the 5 s resolver timeout (curl, git,
# npm, Claude's own commands). single-request-reopen lets glibc notice the lost answer and
# ask again at once. Added once, kept.
dns_fix() {
  [ "$MODE" = ubuntu ] || return 0
  rc="${PREFIX:-/data/data/com.termux/files/usr}/var/lib/proot-distro/installed-rootfs/ubuntu/etc/resolv.conf"
  [ -f "$rc" ] && [ ! -L "$rc" ] && ! grep -q 'single-request' "$rc" && printf 'options single-request-reopen\n' >>"$rc"
  return 0
}

start() {
  if health; then
    if ours; then echo "already running on 127.0.0.1:$PORT"; return 0; fi
    echo "port $PORT answers but it is not our bridge process: another app may be squatting it. Not starting."; return 1
  fi
  command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock >/dev/null 2>&1
  dns_fix
  # proot-distro already binds shared storage at /sdcard. It becomes usable (and a
  # bridge root) once Termux has storage permission (termux-setup-storage).
  # (nohup runs programs, not shell functions: spelled out per mode)
  if [ "$MODE" = native ]; then
    nohup env HOME="$TH" POCKET_MODE=native POCKET_PORT="$PORT" node "$BR/server.js" >>"$LOG" 2>&1 &
  else
    nohup proot-distro login ubuntu -- env POCKET_MODE=ubuntu POCKET_PORT="$PORT" node "$BR/server.js" >>"$LOG" 2>&1 &
  fi
  i=0
  while [ $i -lt 40 ]; do
    if health; then echo "started on 127.0.0.1:$PORT"; return 0; fi
    sleep 1; i=$((i + 1))
  done
  echo "failed to start; last log lines:"; tail -20 "$LOG"; return 1
}

stop() {
  if pkill -f 'pocket-bridge/server.js'; then echo "stopped"
  elif health; then
    case "$(ctl stop)" in
      stopped) echo "stopped (asked it to quit)" ;;
      other) echo "port $PORT is used by another program, not our bridge; left it alone" ;;
      *) echo "the bridge on port $PORT did not stop; restarting the phone stops it" ;;
    esac
  else echo "not running"; fi
  command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock >/dev/null 2>&1
  return 0
}

case "${1:-start}" in
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 2; start ;;
  status)
    if health && ours; then echo running
    elif health; then echo "port $PORT used by another program"; exit 1
    else echo stopped; exit 1; fi ;;
  update)
    # Bridge only (server, screens, this launcher), from the install repo; no apt, no tools.
    # The app itself: FieldWind > left menu > 업데이트 (or the APK on the install page).
    health || start >/dev/null || { echo "bridge is not running and did not start"; exit 1; }
    out=$(ctl update ${2:-}); rc=$?
    echo "$out"
    case $rc in
      0) echo "restarting the bridge"; stop; sleep 2; start ;;
      3) echo "already the latest version (pocket-bridge update --force reinstalls it)" ;;
      *) exit 1 ;;
    esac ;;
  token) if [ "$MODE" = native ]; then cat "$TH/.pocket-bridge/token"; else proot-distro login ubuntu -- cat /root/.pocket-bridge/token; fi ;;
  mode) echo "$MODE" ;;
  log) tail -50 "$LOG" ;;
  *) echo "usage: pocket-bridge start|stop|restart|status|update|token|log|mode"; exit 2 ;;
esac
