#!/data/data/com.termux/files/usr/bin/bash
# FieldWind installer for Termux.
#
#   curl -fsSL https://raw.githubusercontent.com/ending1/fieldwind-install/main/install.sh | bash
#
# Two ways to run (chosen on the first install, kept on later runs):
#   native  (기본 모드, the default from 0.40) straight in Termux, no proot: Termux packages,
#           and Anthropic's linux-arm64 Claude Code run through Termux's glibc and a small
#           launcher (bridge/native, from claude-code-android, MIT). File-heavy work (search,
#           git) is 10-30 times faster. JDKs: Termux's 17/21/25, and Temurin JDK 8 (linux, glibc).
#   ubuntu  (Ubuntu 모드, optional: POCKET_MODE=ubuntu) proot Ubuntu with Node, git, ripgrep,
#           Claude Code and the tools, for programs that need a normal Linux system.
# Then the FieldWind bridge, the app APK and the Claude login.
# Safe to run again: finished steps are skipped or redone harmlessly.
#
# Settings (environment variables, all optional):
#   POCKET_MODE     native | ubuntu. Without it: the mode already installed, else native.
#                   Switching does not move conversations or projects.
#   POCKET_TOOLS    tools to add without asking, comma list: java21,java25,python,javals
#                   ("none" for none; javals = Java code completion in the editor, needs
#                   Java 21 or newer and adds java21 when no such JDK is chosen).
#                   Also accepted, for older apps and legacy projects (not in the menu):
#                   java8, and java6 = JDK 8 compiling for Java 6 (see java_setup); the menu's
#                   "5" is java8,java6. Native mode: JDK 8 is Temurin's linux build run through
#                   Termux's glibc (jdk8_native).
#   POCKET_JDK_DEFAULT  JDK to make the default, e.g. 21. Without it a rerun keeps the
#                   current default, and a first install takes the newest JDK chosen.
#   POCKET_PURPOSE  office | make | dev: what the phone is for, asked first when not given
#                   (the app's setup screen passes it). office = Python and the Excel/Word/PDF
#                   libraries, make = Python; both skip the code-completion servers unless
#                   POCKET_LSP=1. dev = the tool menu (or POCKET_TOOLS). Saved for the app's
#                   first screen (~/.pocket-bridge/purpose).
#   POCKET_LSP=0    skip the Python/JavaScript language servers (editor code completion)
#   POCKET_STORAGE=0  do not ask Android for the phone storage permission
#   POCKET_APP=reinstall  download and install the app even when it is installed (otherwise an
#                   installed app is left alone: it updates itself from its update menu)
#   POCKET_YES=1    take the default answer for every question (no prompts)
# Progress for the app: ~/.pocket-install-progress (key=value lines, rewritten as it goes):
#   state=running|done|failed, step=3/6, title, task, bytes/total (MB, big downloads), at=epoch.
#   POCKET_BASE     where the bridge files and APK are downloaded from
#   CLAUDE_VERSION  Claude Code version (the bridge is tested with the default)

# Script run inside Ubuntu (as root) after the JDK packages are installed.
# - `jdk` lists the JDKs and switches the default java/javac (mvn and ant follow it).
# - Java 6: no JDK 6 is built for ARM, so `javac6` compiles with JDK 8 for Java 6
#   (-source/-target 1.6) against the Java 6 class library (rt.jar etc. taken from
#   Azul Zulu 6, which only exists for x64; jar files are the same on every CPU).
# - Writes /root/.claude/pocket-tools.md, merged into CLAUDE.md, so Claude knows the setup.
java_setup() { cat <<'JAVA_SETUP'
set -e
arch=$(dpkg --print-architecture)
cat >/usr/local/bin/jdk <<'EOF'
#!/bin/sh
# jdk           list the installed JDKs
# jdk 21|25     make that JDK the default java/javac (mvn and ant use it too)
arch=$(dpkg --print-architecture)
if [ -z "$1" ]; then
  for d in /usr/lib/jvm/java-*-openjdk-$arch; do  # skip Ubuntu's java-1.8.0-... aliases
    [ -L "$d" ] || [ ! -x "$d/bin/javac" ] || echo "  $(basename "$d" | cut -d- -f2)   $d"
  done
  [ -f /opt/jdk6-api/bootclasspath ] && echo "  6   javac6 (JDK 8로 Java 6용 컴파일)"
  echo "현재 기본: $(readlink -f "$(command -v javac)" 2>/dev/null)"
  exit 0
fi
d=/usr/lib/jvm/java-$1-openjdk-$arch
[ -x "$d/bin/javac" ] || { echo "JDK $1 이(가) 설치되어 있지 않습니다. 설치 명령을 다시 실행해 추가하세요."; exit 1; }
for t in java javac jar javap javadoc; do
  p=$(update-alternatives --list "$t" 2>/dev/null | grep "^$d/" | head -1)
  [ -n "$p" ] && update-alternatives --set "$t" "$p" >/dev/null
done
echo "기본 JDK: $1 ($d)"
EOF
chmod 755 /usr/local/bin/jdk

if [ -n "$WANT_JDK6" ] && [ ! -f /opt/jdk6-api/bootclasspath ]; then
  url=https://cdn.azul.com/zulu/bin/zulu6.22.0.3-jdk6.0.119-linux_x64.tar.gz
  sum=dd4765b45d9f1fc319a6e5be0bbc79371582daa8fd77872d51072f16deca2625
  curl -fsSL --retry 3 --speed-limit 1024 --speed-time 60 -o /tmp/zulu6.tgz "$url"
  echo "$sum  /tmp/zulu6.tgz" | sha256sum -c -
  mkdir -p /opt/jdk6-api
  tar -xzf /tmp/zulu6.tgz -C /opt/jdk6-api --strip-components=3 --wildcards \
    '*/jre/lib/rt.jar' '*/jre/lib/jce.jar' '*/jre/lib/jsse.jar' '*/jre/lib/charsets.jar'
  rm -f /tmp/zulu6.tgz
  echo /opt/jdk6-api/rt.jar:/opt/jdk6-api/jce.jar:/opt/jdk6-api/jsse.jar:/opt/jdk6-api/charsets.jar >/opt/jdk6-api/bootclasspath
fi
if [ -f /opt/jdk6-api/bootclasspath ]; then
  cat >/usr/local/bin/javac6 <<'EOF'
#!/bin/sh
# javac for Java 6: JDK 8 compiler, Java 6 class files, checked against the Java 6 API.
j8=$(ls -d /usr/lib/jvm/java-8-openjdk-* 2>/dev/null | head -1)
[ -n "$j8" ] || { echo "JDK 8 이 필요합니다"; exit 1; }
exec "$j8/bin/javac" -source 1.6 -target 1.6 -bootclasspath "$(cat /opt/jdk6-api/bootclasspath)" "$@"
EOF
  chmod 755 /usr/local/bin/javac6
fi
if [ -n "$JDK_DEFAULT" ]; then
  /usr/local/bin/jdk "$JDK_DEFAULT" || { [ -n "$JDK_FALLBACK" ] && /usr/local/bin/jdk "$JDK_FALLBACK"; } || echo "warning: default JDK left as it is"
fi

jdks=$(for d in /usr/lib/jvm/java-*-openjdk-$arch; do [ -L "$d" ] || [ ! -x "$d/bin/javac" ] || basename "$d" | cut -d- -f2; done | sort -n | paste -sd, -)
cur=$(readlink -f "$(command -v javac)" 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
mkdir -p /root/.claude
{
  echo '<!-- pocket-tools:begin -->'
  echo '## Java on this phone (written by the installer)'
  echo "- Installed JDKs: ${jdks:-none}; default now: ${cur:-none}. \`jdk\` lists them, \`jdk <version>\` (e.g. \`jdk 21\`) switches java/javac, which mvn and ant follow."
  command -v mvn >/dev/null && echo '- Maven is installed (`mvn`).'
  command -v ant >/dev/null && echo '- Ant is installed (`ant`).'
  if [ -f /opt/jdk6-api/bootclasspath ]; then
    echo '- Java 6 targets: no JDK 6 runs on this CPU. Compile with JDK 8 for Java 6 instead: `javac6` = JDK 8 javac with `-source 1.6 -target 1.6 -bootclasspath $(cat /opt/jdk6-api/bootclasspath)` (the Java 6 class library). In Ant, set source="1.6" target="1.6" and that bootclasspath on <javac>; in Maven, set source/target 1.6 and pass -bootclasspath through maven-compiler-plugin <compilerArgs>. Use JDK 8 (`jdk 8`) for the build. Check a class with `javap -v X.class | grep major` (50 = Java 6, 52 = Java 8). Tell the user that the final release build should still be done on the real JDK 6 build machine.'
  fi
  echo '<!-- pocket-tools:end -->'
} >/root/.claude/pocket-tools.md
JAVA_SETUP
}

# Script run inside Ubuntu (as root): language servers for the editor (code completion,
# explanations, error marks), in /root/.pocket-lsp where the bridge looks for them.
# Python and JavaScript/TypeScript always (npm, about 65MB); Java (Eclipse JDT LS, about
# 50MB, runs on Java 21) when WANT_JAVA_LS=1. Versions are pinned; a rerun skips what is there.
lsp_setup() { cat <<'LSP_SETUP'
set -e
L=$HOME/.pocket-lsp
T=${TMPDIR:-/tmp}
mkdir -p "$L/node_modules"
cd "$L"
# Plain downloads from the npm registry, checked against the registry's sha512: npm
# itself trips over proot now and then (cache renames fail). None of these packages
# has dependencies; the bridge runs their files with node directly.
fetch_pkg() {  # name version sha512(base64)
  local n=$1 v=$2 sum=$3 tgz=$T/pocket-lsp-$1.tgz got
  curl -fsSL --retry 3 -o "$tgz" "https://registry.npmjs.org/$n/-/$n-$v.tgz"
  got=$(node -e 'process.stdout.write(require("crypto").createHash("sha512").update(require("fs").readFileSync(process.argv[1])).digest("base64"))' "$tgz")
  if [ "$got" != "$sum" ]; then echo "$n $v: checksum mismatch"; rm -f "$tgz"; return 1; fi
  rm -rf "node_modules/$n.new" && mkdir -p "node_modules/$n.new"
  tar xzf "$tgz" -C "node_modules/$n.new" --strip-components=1 --no-same-owner
  rm -rf "node_modules/$n" && mv "node_modules/$n.new" "node_modules/$n" && rm -f "$tgz"
}
# typescript-language-server 5 needs Node 20 or newer; older Node gets 4.x.
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -ge 20 ]; then TSLS="5.1.3 r+pAcYtWdN8tKlYZPwiiHNA2QPjXnI02NrW5Sf2cVM3TRtuQ3V9EKKwOxqwaQ0krsaEXk/CbN90I5erBuf84Vg=="
else TSLS="4.3.4 0pQ4ffAarsf10VwFhyyyqNJhuDd4r6f4dSsQN38WdbQ3WVxqi08p/bI//v1VnOV5CSVd4AeOUY/jfJYheHTQPQ=="; fi
WANT="pyright@1.1.414 typescript@5.9.3 typescript-language-server@${TSLS%% *}"
if [ "$(cat versions 2>/dev/null)" != "$WANT" ]; then
  rm -f versions
  fetch_pkg pyright 1.1.414 'FPZZb51jepDX4eP7TEYDeNFtmE3WgwkkEcJpvH3/QmUSsj0EAy3LXu+xB4T/FWDejtsXlCfFr/rbWFjwuwuXww=='
  fetch_pkg typescript 5.9.3 'jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw=='
  fetch_pkg typescript-language-server ${TSLS%% *} "${TSLS#* }"
  echo "$WANT" > versions
fi
echo "python/js language servers: $WANT"
if [ "${WANT_JAVA_LS:-}" = 1 ]; then
  # 1.61 is the last JDT LS that runs on Java 21 (1.62 and later need Java 25).
  JV=1.61.0-202609031315
  SHA=338e7e73d61836651ba2453919a0d34fa763eb4e7c03342092309bffb8934c64
  if [ "$(cat jdtls/pocket-version 2>/dev/null)" != "$JV" ]; then
    curl -fsSL --retry 3 --speed-limit 1024 --speed-time 60 -o "$T/jdtls.tgz" "https://download.eclipse.org/jdtls/milestones/${JV%%-*}/jdt-language-server-$JV.tar.gz"
    echo "$SHA  $T/jdtls.tgz" | sha256sum -c -
    rm -rf jdtls.new && mkdir jdtls.new && tar xzf "$T/jdtls.tgz" -C jdtls.new
    echo "$JV" > jdtls.new/pocket-version
    rm -rf jdtls && mv jdtls.new jdtls && rm -f "$T/jdtls.tgz"
  fi
  ls /usr/lib/jvm "${PREFIX:-/nonexistent}/lib/jvm" 2>/dev/null | grep -Eq '^java-(2[1-9]|[3-9][0-9])' || echo "warning: no Java 21 or newer found; the Java language server needs it"
  echo "java language server: $JV"
fi
LSP_SETUP
}

# ---------------------------------------------------------------- native mode (기본 모드)
# Claude Code release the bridge is tested with, and the checksums of the launcher files
# (bridge/native, built from source on a phone; publish.sh checks they match these).
NATIVE_LAUNCHER_SHA=f0e956f178df08f2288c1b73b4ee7f9b46659884a1e516f6a8d74631d1b25076
NATIVE_SHIM_SHA=c8c9c234f681593373bbabf0b449db45036f34aa232bb943bdaf8ac40ede37a1

# `jdk` for Termux (native mode): lists the JDKs in $PREFIX/lib/jvm and switches the default
# through update-alternatives, like the Ubuntu one. Also writes the tools section of CLAUDE.md.
java_setup_native() { cat <<'JAVA_SETUP'
set -e
J=$PREFIX/lib/jvm
cat >"$PREFIX/bin/jdk" <<'EOF'
#!/data/data/com.termux/files/usr/bin/sh
# jdk           list the installed JDKs
# jdk 21|25     make that JDK the default java/javac (mvn uses it too)
J=/data/data/com.termux/files/usr/lib/jvm
if [ -z "$1" ]; then
  for d in "$J"/java-*-openjdk; do [ -x "$d/bin/javac" ] && echo "  $(basename "$d" | cut -d- -f2)   $d"; done
  echo "현재 기본: $(readlink -f "$(command -v javac)" 2>/dev/null)"
  exit 0
fi
d=$J/java-$1-openjdk
[ -x "$d/bin/javac" ] || { echo "JDK $1 이(가) 설치되어 있지 않습니다. 설치 명령을 다시 실행해 추가하세요."; exit 1; }
n=0
for t in java javac jar javap javadoc jshell keytool jdb jarsigner; do
  p=$(update-alternatives --list "$t" 2>/dev/null | grep "^$d/" | head -1)
  [ -n "$p" ] && update-alternatives --set "$t" "$p" >/dev/null && n=$((n + 1))
done
[ "$n" -gt 0 ] || { echo "기본 JDK를 바꾸지 못했습니다 (update-alternatives에 $d 가 없음)"; exit 1; }
echo "기본 JDK: $1 ($d)"
EOF
chmod 755 "$PREFIX/bin/jdk"
if [ -n "$JDK_DEFAULT" ]; then
  "$PREFIX/bin/jdk" "$JDK_DEFAULT" || { [ -n "$JDK_FALLBACK" ] && "$PREFIX/bin/jdk" "$JDK_FALLBACK"; } || echo "warning: default JDK left as it is"
fi
jdks=$(for d in "$J"/java-*-openjdk; do [ -x "$d/bin/javac" ] && basename "$d" | cut -d- -f2; done 2>/dev/null | sort -n | paste -sd, -)
cur=$(readlink -f "$(command -v javac)" 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
mkdir -p "$HOME/.claude"
{
  echo '<!-- pocket-tools:begin -->'
  echo '## This phone: Termux, no Ubuntu (written by the installer)'
  echo '- You run directly in Termux on Android (FieldWind native mode), not in a normal Linux distribution. Install packages with `pkg install <name>` (no apt-get, no sudo). There is no /usr, /bin or /tmp: programs live in $PREFIX (/data/data/com.termux/files/usr), temporary files go in $TMPDIR. Scripts with `#!/usr/bin/env` or `#!/bin/sh` still work.'
  echo '- Android 12 and later may kill background child processes when there are many of them (the "phantom process" limit). Keep parallel subagents and long-running child processes modest; if commands or builds die with "Killed" or signal 9 for no clear reason, tell the user to turn on Developer options > "Disable child process restrictions" (자식 프로세스 제한 해제).'
  echo '- Programs built for ordinary Linux (glibc), e.g. prebuilt binaries inside npm or pip packages or downloaded tool archives, usually do not run here. Prefer the Termux package (`pkg search <name>`); for npm/pip, packages that build from source or are pure JavaScript/Python work.'
  if [ -n "$jdks" ]; then
    echo "- Installed JDKs: $jdks; default now: ${cur:-none}. \`jdk\` lists them, \`jdk <version>\` switches java/javac, which mvn follows."
    if [ -x "$J/java-8-openjdk/bin/javac" ]; then
      echo '- JDK 8 here is Temurin 8 for Linux, run through Termux'"'"'s glibc: `jdk 8`, then java/javac/mvn work as usual and Java 8 programs and tests run on a real Java 8. Programs it starts get no Termux exec helper, so a child process that runs a `#!/usr/bin/env` script or /bin/sh by path may fail; plain commands on PATH (git, sh) work.'
    fi
    if [ -f "$PREFIX/share/jdk6-api/bootclasspath" ]; then
      echo '- Java 6 targets: `javac6` = JDK 8 javac with `-source 1.6 -target 1.6 -bootclasspath $(cat $PREFIX/share/jdk6-api/bootclasspath)` (the Java 6 class library). In Ant, set source="1.6" target="1.6" and that bootclasspath on <javac>; in Maven, set source/target 1.6 and pass -bootclasspath through maven-compiler-plugin <compilerArgs>. Use JDK 8 (`jdk 8`) for the build. Check a class with `javap -v X.class | grep major` (50 = Java 6, 52 = Java 8). Tell the user that the final release build should still be done on the real JDK 6 build machine.'
    fi
    echo '- Java 8 projects on a newer JDK: build them for Java 8: Maven `<maven.compiler.release>8</maven.compiler.release>` (or `-Dmaven.compiler.release=8`), javac `--release 8`, Ant `release="8"` on <javac>. That gives Java 8 class files checked against the Java 8 API. Code that needs APIs removed after Java 8 (javax.xml.bind/JAXB, javax.activation, JAX-WS, CORBA, Nashorn) needs those as Maven dependencies to run on this JDK; old libraries reading JDK internals may need `--add-opens`. Tell the user that the final release build should still be checked on their real Java 8 build machine.'
    command -v mvn >/dev/null && echo '- Maven is installed (`mvn`).'
  fi
  echo '<!-- pocket-tools:end -->'
} >"$HOME/.claude/pocket-tools.md"
JAVA_SETUP
}

# Temurin JDK 8 (linux aarch64, glibc) for native mode, as $PREFIX/lib/jvm/java-8-openjdk:
# ELF interpreters set to Termux's glibc, each program behind a small script that starts it
# without the bionic preload, registered with update-alternatives like Termux's own JDKs (`jdk 8`).
# Checked on a phone 2026-12-14: javac for Java 6, java, Maven tests, child processes.
# $1 = 1: also the Java 6 class library and `javac6`.
JDK8_URL=https://github.com/adoptium/temurin8-binaries/releases/download/jdk8u514-b01/OpenJDK8U-jdk_aarch64_linux_hotspot_8u514b01.tar.gz
JDK8_SHA=41e3284f630ba8d3543e7f7395ae433406bedff926c23ce70a97373aa8930f92
JDK8_REL=8u514-b01-2  # -2: start scripts that follow links (a rerun redoes an older setup)
jdk8_native() {
  set -e
  local want6=$1 j=$PREFIX/lib/jvm/java-8-openjdk tgz=$TMPDIR/pocket-jdk8.tgz new f d b t s
  if [ "$(cat "$j/pocket-release" 2>/dev/null)" != "$JDK8_REL" ]; then
    echo "$JDK8_SHA  $tgz" | sha256sum -c - >/dev/null 2>&1 || curl -fL --retry 3 --speed-limit 1024 --speed-time 60 -o "$tgz" "$JDK8_URL"
    echo "$JDK8_SHA  $tgz" | sha256sum -c -
    new=$j.new; rm -rf "$new"; mkdir -p "$new"
    tar xzf "$tgz" -C "$new" --strip-components=1 --no-same-owner
    for d in "$new/bin" "$new/jre/bin"; do
      for f in "$d"/*; do
        [ -f "$f" ] && head -c4 "$f" | grep -q ELF || continue
        LD_PRELOAD= TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE=disable "$PREFIX/glibc/bin/patchelf" --set-interpreter "$PREFIX/glibc/lib/ld-linux-aarch64.so.1" "$f"
        b=$(basename "$f"); mv "$f" "$d/.$b"
        # The script drops the bionic preload; env (then without it) execs the glibc program
        # plainly, also where termux-exec would go through Android's linker (adb run-as).
        # readlink -f: $PREFIX/bin/java etc. are links (update-alternatives) to these scripts.
        printf '#!%s/bin/sh\n# JDK 8 (glibc) in Termux: start without the bionic preload, which glibc cannot load.\nunset LD_PRELOAD\nexec %s/bin/env "$(dirname "$(readlink -f "$0")")/.%s" "$@"\n' "$PREFIX" "$PREFIX" "$b" >"$f"
        chmod 755 "$f"
      done
    done
    mkdir -p "$new/etc/profile.d"; echo "export JAVA_HOME=$j/" >"$new/etc/profile.d/java.sh"
    echo "$JDK8_REL" >"$new/pocket-release"
    "$new/bin/java" -version 2>&1 | grep -q '"1.8.0' || { echo "JDK 8 does not start here"; rm -rf "$new"; return 1; }
    rm -rf "$j" && mv "$new" "$j" && rm -f "$tgz"
  fi
  # Same group as Termux's JDKs (master java, slaves follow), lower priority: installing it
  # does not change the default (install.sh sets that).
  s=""
  for t in jar jarsigner javac javadoc javap jcmd jconsole jdb jdeps jinfo jmap jps; do
    [ -x "$j/bin/$t" ] && s="$s --slave $PREFIX/bin/$t $t $j/bin/$t"
  done
  # shellcheck disable=SC2086
  update-alternatives --install "$PREFIX/bin/java" java "$j/bin/java" 30 $s \
    --slave "$PREFIX/etc/profile.d/java.sh" java-profile "$j/etc/profile.d/java.sh" >/dev/null
  # Java 6 class library for javac6 (rt.jar etc. from Azul Zulu 6, as in the Ubuntu mode).
  if [ "$want6" = 1 ] && [ ! -f "$PREFIX/share/jdk6-api/bootclasspath" ]; then
    local z=$TMPDIR/zulu6.tgz a=$PREFIX/share/jdk6-api
    curl -fsSL --retry 3 --speed-limit 1024 --speed-time 60 -o "$z" https://cdn.azul.com/zulu/bin/zulu6.22.0.3-jdk6.0.119-linux_x64.tar.gz
    echo "dd4765b45d9f1fc319a6e5be0bbc79371582daa8fd77872d51072f16deca2625  $z" | sha256sum -c -
    mkdir -p "$a"
    tar -xzf "$z" -C "$a" --strip-components=3 --wildcards '*/jre/lib/rt.jar' '*/jre/lib/jce.jar' '*/jre/lib/jsse.jar' '*/jre/lib/charsets.jar'
    rm -f "$z"
    echo "$a/rt.jar:$a/jce.jar:$a/jsse.jar:$a/charsets.jar" >"$a/bootclasspath"
  fi
  if [ -f "$PREFIX/share/jdk6-api/bootclasspath" ]; then
    cat >"$PREFIX/bin/javac6" <<EOF
#!$PREFIX/bin/sh
# javac for Java 6: JDK 8 compiler, Java 6 class files, checked against the Java 6 API.
exec $j/bin/javac -source 1.6 -target 1.6 -bootclasspath "\$(cat $PREFIX/share/jdk6-api/bootclasspath)" "\$@"
EOF
    chmod 755 "$PREFIX/bin/javac6"
  fi
}

# The Claude Code release: Anthropic's linux-arm64 binary, checked against the release
# manifest, its ELF interpreter set to Termux's glibc. Kept: this version and the one before.
claude_native() {
  set -e
  local v=$1 d=$HOME/.local/share/pocket-claude url sum tmp prev
  url="https://downloads.claude.ai/claude-code-releases/$v"
  mkdir -p "$d/versions"
  if [ ! -x "$d/versions/$v" ]; then
    sum=$(curl -fsSL --retry 3 "$url/manifest.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);process.stdout.write(m.platforms["linux-arm64"].checksum)})')
    echo "$sum" | grep -Eq '^[0-9a-f]{64}$' || { echo "no linux-arm64 checksum in the release manifest"; return 1; }
    tmp="$d/versions/.$v.download"
    # A download that finished in an earlier run is not fetched again (about 350MB).
    if ! echo "$sum  $tmp" | sha256sum -c - >/dev/null 2>&1; then
      curl -fL --retry 3 --speed-limit 1024 --speed-time 60 -o "$tmp" "$url/linux-arm64/claude"
      echo "$sum  $tmp" | sha256sum -c -
    fi
    # patchelf-glibc is itself a glibc program: start it without the bionic preload, and not
    # through Android's linker (termux-exec does that in some contexts, e.g. adb run-as).
    LD_PRELOAD= TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE=disable "$PREFIX/glibc/bin/patchelf" --set-interpreter "$PREFIX/glibc/lib/ld-linux-aarch64.so.1" "$tmp"
    chmod 755 "$tmp" && mv -f "$tmp" "$d/versions/$v"
  fi
  prev=$(cat "$d/current" 2>/dev/null || true)
  echo "$v" >"$d/current.tmp" && mv -f "$d/current.tmp" "$d/current"
  # Start check: --version through the launcher, then the CLI's own start-up (no login needed).
  if ! claude --version | grep -q "^$v " || ! (cd "$TMPDIR" && POCKET_CLAUDE_HOME="$d" HOME="$TMPDIR/pocket-claude-check" timeout 60 claude --setting-sources user --init-only </dev/null >/dev/null 2>&1); then
    echo "Claude Code $v does not start here"
    if [ -n "$prev" ] && [ "$prev" != "$v" ] && [ -x "$d/versions/$prev" ]; then echo "$prev" >"$d/current"; echo "kept $prev"; fi
    rm -rf "$TMPDIR/pocket-claude-check"
    return 1
  fi
  rm -rf "$TMPDIR/pocket-claude-check"
  for f in "$d"/versions/*; do
    case "$(basename "$f")" in "$v"|"$prev") ;; *) rm -f "$f" ;; esac
  done
}

# Steps 2-4 of the native mode (instead of Ubuntu): Termux packages, launcher, Claude, bridge.
install_native() {
  step 2/6 "$(L 'Termux 개발 도구 설치' 'Install Termux developer tools')"
  local pk="git ripgrep curl util-linux poppler" extra
  extra=$(case ",$TOOLS," in *java*) printf ', Java';; esac)$(case ",$TOOLS," in *python*) printf ', Python';; esac)
  command -v node >/dev/null 2>&1 || pk="$pk nodejs-lts"
  case ",$TOOLS," in *,java21,*) pk="$pk openjdk-21 maven" ;; esac
  case ",$TOOLS," in *,java25,*) pk="$pk openjdk-25 maven" ;; esac
  case ",$TOOLS," in *,python,*) pk="$pk python" ;; esac
  echo "  설치 목록: $pk" >>"$LOG"
  run "$(L "Node, git$extra 설치 (3~10분)" "Install Node, git$extra (3-10 min)")" pkg install -y -o Dpkg::Options::=--force-confnew $pk
  run "$(L 'glibc 저장소 추가' 'Add the glibc repository')" pkg install -y glibc-repo
  run "$(L 'glibc 설치 (Claude Code 실행용, 약 50MB)' 'Install glibc (runs Claude Code, about 50MB)')" bash -c 'pkg update -y -o Dpkg::Options::=--force-confnew && pkg install -y -o Dpkg::Options::=--force-confnew glibc-runner patchelf-glibc'

  step 3/6 "$(L 'Claude Code 설치' 'Install Claude Code')"
  local rt=$PREFIX/libexec/claude-code-android f
  mkdir -p "$WORK/native"
  for f in launcher execpath.so; do
    curl -fsSL --retry 3 -o "$WORK/native/$f" "$BASE/native/$f" >>"$LOG" 2>&1 || fail "$(L "실행기 내려받기 ($f)" "Launcher download ($f)")"
  done
  (cd "$WORK/native" && printf '%s  launcher\n%s  execpath.so\n' "$NATIVE_LAUNCHER_SHA" "$NATIVE_SHIM_SHA" | sha256sum -c --quiet -) >>"$LOG" 2>&1 \
    || fail "$(L '실행기 확인 (내려받은 파일이 다릅니다)' 'Launcher check (the downloaded file does not match)')"
  mkdir -p "$rt"
  install -m 755 "$WORK/native/launcher" "$rt/launcher.new" && mv -f "$rt/launcher.new" "$rt/launcher"
  install -m 644 "$WORK/native/execpath.so" "$rt/execpath.so.new" && mv -f "$rt/execpath.so.new" "$rt/execpath.so"
  ok "$(L "실행기 설치 ($rt)" "Launcher installed ($rt)")"
  # The claude wrapper is one of the bridge files (checked against the same SHA256SUMS list).
  curl -fsSL --retry 3 -o "$WORK/SHA256SUMS" "$BASE/pocket-bridge/SHA256SUMS" >>"$LOG" 2>&1 || fail "$(L '브리지 파일 목록 내려받기' 'Bridge file list download')"
  curl -fsSL --retry 3 -o "$WORK/claude.sh" "$BASE/pocket-bridge/lib/claude.sh" >>"$LOG" 2>&1 || fail "$(L 'claude 명령 내려받기' 'claude command download')"
  [ "$(sha256sum "$WORK/claude.sh" | cut -d' ' -f1)" = "$(awk '$2 == "lib/claude.sh" || $2 == "*lib/claude.sh" { print $1 }' "$WORK/SHA256SUMS")" ] || fail "$(L 'claude 명령 확인 (내려받은 파일이 다릅니다)' 'claude command check (the downloaded file does not match)')"
  install -m 755 "$WORK/claude.sh" "$PREFIX/bin/claude"
  if [ "$(cat "$HOME/.local/share/pocket-claude/current" 2>/dev/null)" = "$CLAUDE_VERSION" ] && claude --version 2>/dev/null | grep -q "^$CLAUDE_VERSION "; then
    ok "$(L "Claude Code $CLAUDE_VERSION 이미 설치됨" "Claude Code $CLAUDE_VERSION already installed")"
  else
    RUN_WATCH="$HOME/.local/share/pocket-claude/versions/.$CLAUDE_VERSION.download" RUN_TOTAL=$CLAUDE_MB \
      run "$(L "Claude Code $CLAUDE_VERSION 내려받기·확인 (약 350MB)" "Download and check Claude Code $CLAUDE_VERSION (about 350MB)")" claude_native "$CLAUDE_VERSION"
  fi

  case ",$TOOLS," in *,java8,*)
    run "$(L 'JDK 8 (Temurin, 약 100MB)' 'JDK 8 (Temurin, about 100MB)')$(case ",$TOOLS," in *,java6,*) L ' + Java 6 API 약 65MB' ' + Java 6 API, about 65MB';; esac)" \
      jdk8_native "$(case ",$TOOLS," in *,java6,*) echo 1;; esac)" ;;
  esac
  local prev_jdk new_default
  prev_jdk=$(readlink -f "$(command -v javac 2>/dev/null)" 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
  new_default=${POCKET_JDK_DEFAULT:-${prev_jdk:-$NEW_JDK}}
  java_setup_native >"$WORK/java-setup.sh"
  run "$(L 'Java 설정 (jdk 전환 명령, Claude 안내)' 'Java setup (jdk switch command, notes for Claude)')" env JDK_DEFAULT="$new_default" JDK_FALLBACK="${prev_jdk:-$NEW_JDK}" bash "$WORK/java-setup.sh"
  if [ "${POCKET_LSP:-1}" != 0 ]; then
    local want_jls=
    case ",$TOOLS," in *,javals,*) want_jls=1 ;; esac
    [ -d "$HOME/.pocket-lsp/jdtls" ] && want_jls=1
    lsp_setup >"$WORK/lsp-setup.sh"
    try_run "$(L '코드 자동완성 언어 서버' 'Code completion language servers') (Python, JS$([ -n "$want_jls" ] && printf ', Java'))" env WANT_JAVA_LS="$want_jls" bash "$WORK/lsp-setup.sh"
  fi
}

# Everything is inside main(), so a download cut short by the network runs nothing.
main() {
set -e
BASE=${POCKET_BASE:-https://raw.githubusercontent.com/ending1/fieldwind-install/main}
# publish.sh puts this version into bridge.json: the app's update menu offers it. Change it only
# after the tests with the real CLI (docs/verify-by-hand.md, 2026-12-23), on a phone too.
CLAUDE_VERSION=${CLAUDE_VERSION:-2.1.356}
CLAUDE_MB=334
TERMUX=/data/data/com.termux/files
export PREFIX=${PREFIX:-$TERMUX/usr}
export HOME=${HOME:-$TERMUX/home}
export PATH=$PREFIX/bin:$PATH
export TMPDIR=${TMPDIR:-$PREFIX/tmp}
export LANG=${LANG:-en_US.UTF-8}
# Language of the messages: FW_LANG=ko|en, else the phone's language (Korean for ko*,
# English otherwise). Decided here in Termux (getprop is not there inside Ubuntu); exported
# as FW_LANG for the scripts started from here.
if [ -z "${FW_LANG:-}" ]; then
  FW_LANG=$(getprop persist.sys.locale 2>/dev/null || true)
  [ -n "$FW_LANG" ] || FW_LANG=$(getprop ro.product.locale 2>/dev/null || true)
fi
case "$FW_LANG" in ko*) FW_LANG=ko; EN= ;; *) FW_LANG=en; EN=1 ;; esac
export FW_LANG
# L '한국어' 'English': prints the one for the chosen language.
L() { if [ -n "$EN" ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
LOG=$HOME/pocket-install.log
WORK=$TMPDIR/pocket-install
PROGRESS=$HOME/.pocket-install-progress

c_step=$'\e[1;36m'; c_ok=$'\e[1;32m'; c_err=$'\e[1;31m'; c_off=$'\e[0m'
# Progress for the app (see the top): prog state [task] [bytes total]. Written whole and moved
# into place, so the app never reads half a file. P_STEP and P_TITLE are set by step().
prog() {
  { echo "state=$1"; echo "step=${P_STEP:-}"; echo "title=${P_TITLE:-}"; echo "task=${2:-}"
    [ -n "${3:-}" ] && { echo "bytes=$3"; echo "total=${4:-}"; }
    echo "at=$EPOCHSECONDS"; echo "log=$LOG"; } >"$PROGRESS.tmp" 2>/dev/null && mv -f "$PROGRESS.tmp" "$PROGRESS" 2>/dev/null || :
}
step() { P_STEP=$1; P_TITLE=$2; prog running
  printf '\n%s[%s] %s%s\n' "$c_step" "$1" "$2" "$c_off"; printf '  %s\n' "$(L '정상 진행 중입니다. 휴대폰 화면을 끄거나 Termux를 닫지 마세요.' 'Working normally. Keep the screen on and Termux open.')"; echo "=== [$1] $2 $(date +%T)" >>"$LOG"; }
ok() { printf '%s  ✓ %s%s\n' "$c_ok" "$1" "$c_off"; }
fail() {
  prog failed "$1"
  printf '\n%s%s: %s%s\n' "$c_err" "$(L '설치가 중간에 멈췄습니다' 'The install stopped')" "$1" "$c_off"
  echo "--- $(L "로그 끝부분 ($LOG)" "end of the log ($LOG)") ---"; tail -15 "$LOG" 2>/dev/null
  echo; L '인터넷 연결을 확인한 뒤 같은 명령을 다시 실행하면 이어서 설치됩니다.' 'Check the internet connection and run the same command again: the install picks up where it stopped.'; echo
  exit 1
}
# Pause without external programs: during `pkg upgrade` the libraries of tools such as
# `sleep` are replaced mid-way, and running them then fails ("CANNOT LINK EXECUTABLE").
pause() { read -rt "$1" <> <(:) || :; }
# run "description" command...  (output goes to the log; shows a dot every few seconds)
# A big download sets RUN_WATCH (the file being written) and RUN_TOTAL (its size in MB) for
# the run: its size goes to the progress file every 2 s and on screen every 15 s.
run() {
  local what=$1; shift
  printf '  %s ' "$what"
  prog running "$what"
  "$@" >>"$LOG" 2>&1 &
  local pid=$! n=0 mb
  while kill -0 $pid 2>/dev/null; do pause 1; n=$((n + 1))
    if [ -n "${RUN_WATCH:-}" ] && [ $((n % 2)) -eq 0 ]; then
      mb=$(stat -c %s "$RUN_WATCH" 2>/dev/null) && mb=$((mb / 1048576)) && prog running "$what" "$mb" "${RUN_TOTAL:-}" \
        && [ $((n % 15)) -eq 0 ] && printf ' %s/%sMB ' "$mb" "${RUN_TOTAL:-?}"
    elif [ $((n % 5)) -eq 0 ]; then printf '.'; [ $((n % 10)) -eq 0 ] && prog running "$what"; fi  # fresh "at": still alive
    # every minute: how long, so a long download does not look stuck
    if [ $((n % 60)) -eq 0 ]; then printf ' %s ' "$(L "${n}초째, 정상 진행 중" "${n}s, still working")"; fi; done
  if wait $pid; then printf ' %s%s%s\n' "$c_ok" "$(L 완료 done)" "$c_off"; else printf '\n'; fail "$what"; fi
}
# Like run, but a failure only warns: for optional parts (the install goes on).
try_run() {
  local what=$1; shift
  printf '  %s ' "$what"
  prog running "$what"
  "$@" >>"$LOG" 2>&1 &
  local pid=$! n=0
  while kill -0 $pid 2>/dev/null; do pause 1; n=$((n + 1)); if [ $((n % 5)) -eq 0 ]; then printf '.'; [ $((n % 10)) -eq 0 ] && prog running "$what"; fi; done
  if wait $pid; then printf ' %s%s%s\n' "$c_ok" "$(L 완료 done)" "$c_off"; else printf ' %s\n' "$(L "건너뜀 (나중에 같은 명령으로 다시 시도, 기록: $LOG)" "skipped (run the same command later to try again; log: $LOG)")"; fi
}
have_tty() { [ -r /dev/tty ] && [ -w /dev/tty ] && (exec </dev/tty) 2>/dev/null; }
ub() { proot-distro login ubuntu -- "$@"; }
npm_claude_retry() { npm_claude || { echo "npm failed; retrying with a clean cache"; ub npm cache clean --force; npm_claude; }; }

if [ ! -d "$TERMUX/usr" ] || [ "$(id -u)" = 0 ]; then
  L '이 스크립트는 Android의 Termux 앱 안에서 실행해야 합니다.' 'Run this script inside the Termux app on Android.'; echo; exit 1
fi
mkdir -p "$WORK"
echo "==== pocket-code install $(date)" >>"$LOG"
# Keep the CPU and network awake so the install goes on with the screen off. The lock is
# Termux-wide and the bridge keeps it while it runs, so release it at the end only if
# no bridge is running.
WAKE=
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock >/dev/null 2>&1 && WAKE=1
# On any exit: a run that ends without "done" (an unexpected error, Ctrl+C) says failed.
on_exit() {
  grep -q '^state=running' "$PROGRESS" 2>/dev/null && prog failed "$(L '설치가 중간에 끝났습니다' 'The install ended early')"
  [ -n "$WAKE" ] && { pocket-bridge status >/dev/null 2>&1 || termux-wake-unlock >/dev/null 2>&1; }
  return 0
}
trap on_exit EXIT
P_STEP=0/6; P_TITLE=$(L '시작' 'Starting'); prog running

if [ -n "$EN" ]; then cat <<'EOF'

  ==== FieldWind install ====
  Termux + Claude Code
  Takes 10-20 minutes. Wi-Fi and a charger are recommended.
  The install keeps going with the screen off.
  (If a window asks to let Termux always run in the background, tap [Allow])
EOF
else cat <<'EOF'

  ==== FieldWind 설치 ====
  Termux + Claude Code
  10~20분 걸립니다. Wi-Fi 연결과 충전기를 권장합니다.
  화면을 꺼도 설치는 계속됩니다.
  ('백그라운드에서 항상 실행' 허용 창이 뜨면 [허용]을 누르세요)
EOF
fi

# ---- 0. how to run: POCKET_MODE, else the mode already installed, else native (기본 모드).
# Ubuntu (proot) is optional from 0.40: POCKET_MODE=ubuntu, for programs that need a normal Linux.
MODE_FILE=$HOME/.pocket-mode
OLD_MODE=$(cat "$MODE_FILE" 2>/dev/null || true)
[ -z "$OLD_MODE" ] && command -v proot-distro >/dev/null 2>&1 && proot-distro login ubuntu -- test -d /root/pocket-bridge >/dev/null 2>&1 && OLD_MODE=ubuntu
MODE=${POCKET_MODE:-${OLD_MODE:-native}}
case "$MODE" in ubuntu) ;; *) MODE=native ;; esac
if [ -n "$OLD_MODE" ] && [ "$OLD_MODE" != "$MODE" ]; then
  echo "  $(L "실행 방식을 바꿉니다: $OLD_MODE → $MODE (대화 기록과 프로젝트 폴더는 옮기지 않습니다)" "Switching how it runs: $OLD_MODE → $MODE (conversations and project folders are not moved)")"
fi
echo "  $(L '실행 방식' 'Runs as'): $([ "$MODE" = native ] && L '기본 모드 (Termux)' 'standard mode (Termux)' || L 'Ubuntu 모드 (선택)' 'Ubuntu mode (optional)')"

# ---- 1. what the phone is for, and the developer tools to add
# The purpose is asked only on a first install run by hand with nothing chosen (the app's
# setup screen passes POCKET_PURPOSE; a rerun has POCKET_TOOLS from the app or the old menu).
PURPOSE=${POCKET_PURPOSE:-}
case "$PURPOSE" in office|make|dev) ;; *) PURPOSE= ;; esac
if [ -z "$PURPOSE" ] && [ -z "${POCKET_TOOLS:-}" ] && [ -z "$OLD_MODE" ] && have_tty && [ "${POCKET_YES:-}" != 1 ]; then
  if [ -n "$EN" ]; then cat >/dev/tty <<'EOF'

What will you use FieldWind for? (you can change it later in the app)
  1) Documents and spreadsheets you receive (summaries, filling forms, Excel, PDF)
  2) Making small tools of your own (no programming needed)
  3) Development (choose the developer tools next)
EOF
  else cat >/dev/tty <<'EOF'

FieldWind를 무엇에 쓰실 건가요? (나중에 앱에서 바꿀 수 있습니다)
  1) 받은 문서·엑셀 처리 (공문 요약, 양식 채우기, 엑셀·PDF)
  2) 나만의 작은 도구 만들기 (개발을 몰라도 됩니다)
  3) 개발 (다음 화면에서 개발 도구를 고릅니다)
EOF
  fi
  printf '%s [1]: ' "$(L '번호를 누르고 Enter (모르겠으면 그냥 Enter)' 'Number, then Enter (not sure: just Enter)')" >/dev/tty
  read -r pick </dev/tty || pick=
  case "${pick:-1}" in *2*) PURPOSE=make ;; *3*) PURPOSE=dev ;; *) PURPOSE=office ;; esac
fi
OFFICE_LIBS=
case "$PURPOSE" in
  office) OFFICE_LIBS=1; : "${POCKET_TOOLS:=python}"; : "${POCKET_LSP:=0}" ;;
  make) : "${POCKET_TOOLS:=python}"; : "${POCKET_LSP:=0}" ;;
esac
[ -n "$PURPOSE" ] && echo "  $(L '쓰는 목적' 'Purpose'): $(case "$PURPOSE" in office) L '받은 문서·엑셀 처리' 'documents and spreadsheets';; make) L '나만의 도구 만들기' 'making small tools';; *) L 개발 development;; esac)"
TOOLS=${POCKET_TOOLS:-}
if [ -z "$TOOLS" ] && have_tty && [ "${POCKET_YES:-}" != 1 ]; then
  if [ -n "$EN" ]; then cat >/dev/tty <<'EOF'

Node.js, git, ripgrep and Claude Code are always installed.
Choose extra developer tools (several with commas, e.g. 1,3)
  1) Java 21 (JDK, LTS) + Maven
  2) Java 25 (JDK, LTS) + Maven
  3) Python 3 (pip, venv)
  4) Java code completion (editor language server, about 50MB; adds 1 when there is no Java)
  5) Java 8 + compiling for Java 6 (for older projects, about 170MB)
  0) Nothing extra
(JavaScript and TypeScript come with Node.js, and Python/JS/TS code completion is included)
New to programming and want small tools like spreadsheet cleanups: 3. Not sure: just Enter (you can add later in the app)
EOF
  else cat >/dev/tty <<'EOF'

기본으로 Node.js, git, ripgrep, Claude Code 가 설치됩니다.
추가로 설치할 개발 도구를 고르세요 (여러 개는 쉼표로, 예: 1,3)
  1) Java 21 (JDK, LTS) + Maven
  2) Java 25 (JDK, LTS) + Maven
  3) Python 3 (pip, venv)
  4) Java 코드 자동완성 (편집기용 언어 서버 약 50MB, Java가 없으면 1번 포함)
  5) Java 8 + Java 6용 컴파일 (예전 프로젝트용, 약 170MB)
  0) 추가 없음
(JavaScript·TypeScript는 Node.js로 기본 설치되고, Python·JS·TS 코드 자동완성도 기본으로 들어갑니다)
개발이 처음이고 엑셀 정리 같은 작은 프로그램을 만들려면 3, 잘 모르겠으면 그냥 Enter (나중에 앱에서 추가 가능)
EOF
  fi
  printf '%s [0]: ' "$(L 번호 Number)" >/dev/tty
  read -r pick </dev/tty || pick=
  TOOLS=
  for n in $(echo "${pick:-0}" | tr ', ' '  '); do
    case "$n" in 1) TOOLS="$TOOLS,java21" ;; 2) TOOLS="$TOOLS,java25" ;;
      3) TOOLS="$TOOLS,python" ;; 4) TOOLS="$TOOLS,javals" ;; 5) TOOLS="$TOOLS,java8,java6" ;; esac
  done
fi
case ",$TOOLS," in *,java6,*) TOOLS="$TOOLS,java8" ;; esac
# The Java language server runs on Java 21 or newer: add 21 unless one is chosen or installed.
# (A full JDK, not the Java 21 JRE that maven pulls in: the debugger needs javac.)
has_new_jdk() {
  if [ "$MODE" = native ]; then ls "$PREFIX/lib/jvm" 2>/dev/null | grep -Eq '^java-(2[1-9]|[3-9][0-9])-'; return; fi
  ub sh -c 'for d in /usr/lib/jvm/java-*-openjdk-*; do v=${d#/usr/lib/jvm/java-}; v=${v%%-*}; [ -x "$d/bin/javac" ] && [ "$v" -ge 21 ] 2>/dev/null && exit 0; done; exit 1' >/dev/null 2>&1
}
case ",$TOOLS," in *,javals,*) case ",$TOOLS," in *,java21,*|*,java25,*) ;; *) has_new_jdk || TOOLS="$TOOLS,java21" ;; esac ;; esac
PKGS="nodejs npm git ripgrep curl ca-certificates poppler-utils"
case ",$TOOLS," in *,java8,*) PKGS="$PKGS openjdk-8-jdk-headless maven ant" ;; esac
case ",$TOOLS," in *,java21,*) PKGS="$PKGS openjdk-21-jdk-headless maven" ;; esac
case ",$TOOLS," in *,java25,*) PKGS="$PKGS openjdk-25-jdk-headless maven" ;; esac
case ",$TOOLS," in *,python,*) PKGS="$PKGS python3 python3-pip python3-venv" ;; esac
# Newest JDK chosen in this run; the default is settled after Ubuntu is there (step 3).
NEW_JDK=
for v in 8 21 25; do case ",$TOOLS," in *,java$v,*) NEW_JDK=$v ;; esac; done
case "${POCKET_JDK_DEFAULT:-}" in ''|*[!0-9]*) POCKET_JDK_DEFAULT= ;; esac
echo "  $(L '추가 도구' 'Extra tools'): ${TOOLS#,}" | sed "s/: \$/: $(L 없음 none)/"

# ---- 2. Termux
step 1/6 "$(L 'Termux 설정과 패키지' 'Termux settings and packages')"
mkdir -p "$HOME/.termux"; touch "$HOME/.termux/termux.properties"
if ! grep -q '^allow-external-apps *= *true' "$HOME/.termux/termux.properties"; then
  sed -i '/^allow-external-apps/d' "$HOME/.termux/termux.properties"
  echo 'allow-external-apps = true' >>"$HOME/.termux/termux.properties"
fi
command -v termux-reload-settings >/dev/null && termux-reload-settings >/dev/null 2>&1 || true
ok "$(L 'FieldWind 앱이 Termux에 명령을 보낼 수 있게 허용' 'Let the FieldWind app send commands to Termux')"
export DEBIAN_FRONTEND=noninteractive
# A run cut off in the middle of an upgrade leaves packages half-configured; finish them first.
run "$(L '이전 설치 정리' 'Finish an earlier interrupted install')" dpkg --configure -a --force-confnew
# A fresh Termux picks a random package mirror on every pkg run, and a mirror in the middle of
# a sync fails the update ("File has unexpected size … Mirror sync in progress?", seen on a
# fresh LG V50). Unless a mirror was chosen (termux-change-repo), use the main one
# (packages-cf.termux.dev, Cloudflare): the same every run.
CHOSEN=$PREFIX/etc/termux/chosen_mirrors
if [ ! -e "$CHOSEN" ] && [ ! -L "$CHOSEN" ] && [ -f "$PREFIX/etc/termux/mirrors/default" ]; then
  ln -s "$PREFIX/etc/termux/mirrors/default" "$CHOSEN" && ok "$(L '패키지 서버: Termux 기본 서버로 고정 (다른 서버로 바꾸려면: termux-change-repo)' 'Package mirror: the Termux main mirror (to change it: termux-change-repo)')"
fi
run "$(L '패키지 목록 갱신' 'Update the package lists')" bash -c 'pkg update -y -o Dpkg::Options::=--force-confnew || { echo "retrying once"; sleep 5; pkg update -y -o Dpkg::Options::=--force-confnew; }'
run "$(L 'Termux 업데이트' 'Update Termux')" bash -c 'yes | pkg upgrade -y -o Dpkg::Options::=--force-confnew'
if [ "$MODE" = native ]; then
  install_native
else
run "$(L 'proot-distro 설치' 'Install proot-distro')" pkg install -y proot-distro curl

# ---- 3. Ubuntu
step 2/6 "$(L 'Ubuntu 설치' 'Install Ubuntu')"
if ub true >/dev/null 2>&1; then ok "$(L '이미 설치되어 있음' 'Already installed')"
else run "$(L 'Ubuntu 내려받기 (약 100MB)' 'Download Ubuntu (about 100MB)')" proot-distro install ubuntu; fi
# DNS: some mobile networks drop one of the two answers when IPv4 and IPv6 addresses are
# asked for at once, and every lookup then waits the 5 s timeout. single-request-reopen
# lets glibc notice the lost answer and ask again at once (the bridge launcher does the
# same on start, for phones installed before this).
ub sh -c '[ -f /etc/resolv.conf ] && [ ! -L /etc/resolv.conf ] && ! grep -q single-request /etc/resolv.conf && echo "options single-request-reopen" >>/etc/resolv.conf' >>"$LOG" 2>&1 || :

# ---- 4. tools inside Ubuntu
step 3/6 "$(L '개발 도구 설치 (Ubuntu 안)' 'Install developer tools (inside Ubuntu)')"
run "$(L 'apt 목록 갱신' 'Update the apt lists')" ub env DEBIAN_FRONTEND=noninteractive apt-get update -q
# Default JDK after this run: the one asked for, else the current default (a rerun, or the
# app adding a tool, must not switch it; installing a JDK can move java/javac in auto mode),
# else the newest JDK chosen now.
PREV_JDK=$(ub sh -c 'readlink -f "$(command -v javac)"' 2>/dev/null | sed -n 's|.*/java-\([0-9]*\)-openjdk.*|\1|p')
JDK_DEFAULT=${POCKET_JDK_DEFAULT:-${PREV_JDK:-$NEW_JDK}}
echo "  설치 목록: $PKGS" >>"$LOG"
EXTRA=$(case ",$TOOLS," in *java*) printf ', Java';; esac)$(case ",$TOOLS," in *python*) printf ', Python';; esac)
run "$(L "Node, git$EXTRA 설치 (5~15분)" "Install Node, git$EXTRA (5-15 min)")" ub env DEBIAN_FRONTEND=noninteractive apt-get install -y -q $PKGS
if [ "$(ub claude --version 2>/dev/null | cut -d' ' -f1)" = "$CLAUDE_VERSION" ]; then ok "$(L "Claude Code $CLAUDE_VERSION 이미 설치됨" "Claude Code $CLAUDE_VERSION already installed")"
else
  # npm's cache rename sometimes fails under proot (ENOENT); one retry with a clean cache fixes it.
  npm_claude() { ub npm install -g --no-fund --no-audit "@anthropic-ai/claude-code@$CLAUDE_VERSION"; }
  run "$(L "Claude Code $CLAUDE_VERSION 설치" "Install Claude Code $CLAUDE_VERSION")" npm_claude_retry
fi
if [ -n "$JDK_DEFAULT" ] || ub test -d /usr/lib/jvm; then
  java_setup >"$WORK/java-setup.sh"
  run "$(L 'Java 설정 (jdk 전환 명령' 'Java setup (jdk switch command')$(case ",$TOOLS," in *,java6,*) L ', Java 6 API 약 65MB' ', Java 6 API, about 65MB';; esac))" \
    proot-distro login ubuntu --bind "$WORK:/mnt/pw" -- env JDK_DEFAULT="$JDK_DEFAULT" JDK_FALLBACK="${PREV_JDK:-$NEW_JDK}" \
      WANT_JDK6="$(case ",$TOOLS," in *,java6,*) echo 1;; esac)" bash /mnt/pw/java-setup.sh
fi

if [ "${POCKET_LSP:-1}" != 0 ]; then
  WANT_JAVA_LS=
  case ",$TOOLS," in *,javals,*) WANT_JAVA_LS=1 ;; esac
  ub test -d /root/.pocket-lsp/jdtls && WANT_JAVA_LS=1  # keep an installed one up to date
  lsp_setup >"$WORK/lsp-setup.sh"
  try_run "$(L '코드 자동완성 언어 서버' 'Code completion language servers') (Python, JS$([ -n "$WANT_JAVA_LS" ] && printf ', Java'), $(L 약 about) $([ -n "$WANT_JAVA_LS" ] && echo 115 || echo 65)MB)" \
    proot-distro login ubuntu --bind "$WORK:/mnt/pw" -- env WANT_JAVA_LS="$WANT_JAVA_LS" bash /mnt/pw/lsp-setup.sh
fi
fi  # ubuntu mode

# Excel/Word/PDF libraries for office use (the same as the app's "🧰 엑셀·워드·PDF 도구"
# button, ui/js/easy.js OFFICE_TOOLS_CMD). Optional: a failure leaves the button to try again.
if [ -n "$OFFICE_LIBS" ]; then
  if [ "$MODE" = native ]; then
    try_run "$(L '엑셀·워드·PDF 도구 (2~5분)' 'Excel, Word and PDF tools (2-5 min)')" bash -c 'pkg install -y -o Dpkg::Options::=--force-confnew python-pip && { pkg install -y -o Dpkg::Options::=--force-confnew python-lxml python-pillow || :; } && pip install openpyxl python-docx fpdf2'
  else
    try_run "$(L '엑셀·워드·PDF 도구 (2~5분)' 'Excel, Word and PDF tools (2-5 min)')" ub sh -c 'DEBIAN_FRONTEND=noninteractive apt-get install -y -q python3-openpyxl python3-docx python3-fpdf 2>/dev/null || python3 -m pip install --break-system-packages openpyxl python-docx fpdf2'
  fi
fi

# ---- 5. bridge
step 4/6 "$(L 'Pocket 브리지 설치' 'Install the Pocket bridge')"
rm -rf "$WORK/pb"; mkdir -p "$WORK/pb"
# SHA256SUMS lists every bridge file with its hash; download each one and check them all.
curl -fsSL --retry 3 -o "$WORK/pb/SHA256SUMS" "$BASE/pocket-bridge/SHA256SUMS" >>"$LOG" 2>&1 || fail "$(L '브리지 파일 목록 내려받기' 'Bridge file list download')"
for f in $(awk '{ sub(/^[*]/, "", $2); print $2 }' "$WORK/pb/SHA256SUMS"); do
  case "$f" in /*|*..*) fail "$(L "브리지 파일 목록이 이상합니다 ($f)" "The bridge file list looks wrong ($f)")" ;; esac
  mkdir -p "$(dirname "$WORK/pb/$f")"
  curl -fsSL --retry 3 -o "$WORK/pb/$f" "$BASE/pocket-bridge/$f" >>"$LOG" 2>&1 || fail "$(L "브리지 파일 내려받기 ($f)" "Bridge file download ($f)")"
done
(cd "$WORK/pb" && sha256sum -c --quiet SHA256SUMS) >>"$LOG" 2>&1 || fail "$(L '브리지 파일 확인 (내려받은 파일이 손상됨, 다시 실행해 주세요)' 'Bridge file check (a downloaded file is damaged; please run again)')"
ok "$(L '브리지 파일 내려받음' 'Bridge files downloaded')"
# Copies the bridge into $1 (the home where it runs: /root in Ubuntu, the Termux home).
bridge_copy() { cat <<'BRIDGE_COPY'
set -e
H=$1; S=$2; T=${TMPDIR:-/tmp}
mkdir -p "$H/pocket-bridge/ui" "$H/.claude" "$H/pocket-inbox"
mkdir -p -m 700 "$H/.pocket-bridge"
# The update menu downloads from the same place this install came from.
if [ "$PB_BASE" = "https://raw.githubusercontent.com/ending1/fieldwind-install/main" ] || [ "$PB_BASE" = "https://raw.githubusercontent.com/ending1/pocket-code-install/main" ]; then rm -f "$H/.pocket-bridge/update-base"
else echo "$PB_BASE" > "$H/.pocket-bridge/update-base"; fi
# What the phone is for, chosen at install: the app starts its first screen with it.
if [ -n "$PB_PURPOSE" ]; then echo "$PB_PURPOSE" > "$H/.pocket-bridge/purpose"; fi
cp "$S/server.js" "$S/ctl.js" "$H/pocket-bridge/"
cp -r "$S/ui" "$H/pocket-bridge/"
if [ -d "$S/lib" ]; then cp -r "$S/lib" "$H/pocket-bridge/"; fi
[ -f "$H/.claude/CLAUDE.md" ] || cp "$S/claude-env/CLAUDE.md" "$H/.claude/CLAUDE.md"
# Replace the generated tools section (written by the Java step) at the end of CLAUDE.md.
if [ -f "$H/.claude/pocket-tools.md" ]; then
  awk "/<!-- pocket-tools:begin -->/{s=1} !s{print} /<!-- pocket-tools:end -->/{s=0}" "$H/.claude/CLAUDE.md" >"$T/claude-md"
  cat "$T/claude-md" "$H/.claude/pocket-tools.md" >"$H/.claude/CLAUDE.md"
fi
BRIDGE_COPY
}
bridge_copy >"$WORK/bridge-copy.sh"
pocket-bridge stop >>"$LOG" 2>&1 || true  # the running one may be the other mode's
if [ "$MODE" = native ]; then
  PB_BASE="$BASE" PB_PURPOSE="$PURPOSE" bash "$WORK/bridge-copy.sh" "$HOME" "$WORK/pb" >>"$LOG" 2>&1 || fail "$(L '브리지 파일 복사' 'Bridge file copy')"
else
  cp "$WORK/bridge-copy.sh" "$WORK/pb/.bridge-copy.sh"
  proot-distro login ubuntu --bind "$WORK/pb:/mnt/pb" -- env PB_BASE="$BASE" PB_PURPOSE="$PURPOSE" bash /mnt/pb/.bridge-copy.sh /root /mnt/pb >>"$LOG" 2>&1 || fail "$(L '브리지 파일 복사' 'Bridge file copy')"
fi
echo "$MODE" >"$MODE_FILE"
cp "$WORK/pb/pocket-bridge.sh" "$PREFIX/bin/pocket-bridge"; chmod 755 "$PREFIX/bin/pocket-bridge"
run "$(L '브리지 시작' 'Start the bridge')" pocket-bridge restart

# ---- 6. phone storage, app, login (questions)
step 5/6 "$(L '휴대폰 연결' 'Phone access')"
if [ -d "$HOME/storage" ]; then ok "$(L '저장공간 권한 있음' 'Storage permission already granted')"
elif [ "${POCKET_STORAGE:-1}" != 0 ]; then
  # No yes/no here: Android's own window asks, and [거부] there is the "no".
  prog running "$(L '저장공간 권한 창에서 [허용]을 눌러 주세요' 'Tap [Allow] in the storage permission window')"
  echo "  $(L '휴대폰 저장공간(사진, 다운로드 폴더 등)을 Claude가 읽고 쓸 수 있게 합니다.' 'Lets Claude read and write phone storage (photos, Download folder, etc.).')"
  echo "  $(L '잠시 후 뜨는 권한 창에서 [허용]을 눌러 주세요. 싫으면 [거부]를 눌러도 설치는 계속됩니다.' 'Tap [Allow] in the permission window that opens in a moment. [Deny] is fine too: the install goes on.')"
  termux-setup-storage >>"$LOG" 2>&1 || true
  # The bridge adds /sdcard as a root only if it can see it at start, so wait for the answer.
  n=0; while [ ! -d "$HOME/storage/shared" ] && [ $n -lt 60 ]; do pause 1; n=$((n + 1)); done
  if [ -d "$HOME/storage/shared" ]; then ok "$(L '저장공간 권한 허용됨' 'Storage permission granted')"; else echo "  $(L '권한이 허용되지 않았습니다. 나중에 Termux에서 termux-setup-storage 를 실행하면 됩니다.' 'Permission not granted. You can run termux-setup-storage in Termux later.')"; fi
  run "$(L '브리지 다시 시작' 'Restart the bridge')" pocket-bridge restart
fi
has_app() { pm list packages 2>/dev/null | grep -qx 'package:com.pocketclaude.app'; }
# No questions: an installed app is left alone (it updates itself from its update menu), a
# missing one is installed, and the end of its install is seen here (no "finished?" question).
if has_app && [ "${POCKET_APP:-}" != reinstall ]; then ok "$(L 'FieldWind 앱 설치되어 있음 (앱 업데이트는 앱의 업데이트 메뉴에서)' 'FieldWind app installed (the app updates from its own update menu)')"
else
  prog running "$(L 'FieldWind 앱 설치 화면에서 [설치]를 눌러 주세요' 'Tap [Install] on the FieldWind app install screen')"
  if curl -fsSL --retry 3 --speed-limit 1024 --speed-time 60 -o "$HOME/FieldWind.apk" "$BASE/FieldWind.apk" >>"$LOG" 2>&1; then
    if [ -n "$EN" ]; then cat <<'EOT'
  - If an 'unknown apps' window appears, tap [Settings], turn on 'Allow from this source' for Termux and come back.
  - On the install screen tap [Install] ([Update] if the app is already there).
  - If an 'Open with' window appears, choose [Package installer].
EOT
    else cat <<'EOT'
  - '출처를 알 수 없는 앱' 창이 뜨면 [설정] → 'Termux 허용'을 켜고 뒤로 오세요.
  - 설치 화면에서 [설치](이미 있으면 [업데이트])를 누르세요.
  - '다음으로 열기' 창이 뜨면 [패키지 설치 프로그램]을 고르세요.
EOT
    fi
    # Open the system installer directly: termux-open shows an 'Open with' chooser that lists
    # Termux itself, which is easy to pick by mistake. Fall back to termux-open.
    installer=$(pm list packages 2>/dev/null | grep -o 'com\.[a-z.]*\.packageinstaller$' | head -1)
    # A reinstall over the app (POCKET_APP=reinstall) cannot be seen ending: opened once only.
    had=; has_app && had=1; got=
    for try in 1 2; do
      if [ -z "$installer" ] || ! am start -a android.intent.action.VIEW -t application/vnd.android.package-archive \
          -d "content://com.termux.files$HOME/FieldWind.apk" -p "$installer" --grant-read-uri-permission >>"$LOG" 2>&1; then
        termux-open "$HOME/FieldWind.apk" >>"$LOG" 2>&1 || true
      fi
      # The installer screen is often closed after the 'unknown apps' setting is changed:
      # after 2 minutes without the app it is opened once more.
      n=0
      while [ $n -lt 120 ]; do
        if [ -n "$had" ] || has_app; then got=1; break; fi
        pause 2; n=$((n + 2)); [ $((n % 10)) -eq 0 ] && prog running "$(L 'FieldWind 앱 설치 화면에서 [설치]를 눌러 주세요' 'Tap [Install] on the FieldWind app install screen')"
      done
      [ -n "$got" ] && break
      [ "$try" = 1 ] && echo "  $(L '앱이 아직 설치되지 않았습니다. 설치 화면을 한 번 더 엽니다.' 'The app is not installed yet. Opening the install screen once more.')"
    done
    if [ -n "$had" ]; then ok "$(L '설치 화면을 열었습니다. [업데이트]를 눌러 주세요.' 'The install screen is open: tap [Update].')"
    elif [ -n "$got" ]; then ok "$(L 'FieldWind 앱 설치됨' 'FieldWind app installed')"
    else echo "  $(L "앱 설치를 확인하지 못했습니다. 설치가 끝나지 않았으면 브라우저로 $BASE/FieldWind.apk 를 받아 설치하세요." "Could not see the app installed. If it is not, download $BASE/FieldWind.apk in a browser and install it.")"; fi
  else echo "  $(L "APK 내려받기 실패. 브라우저로 $BASE/FieldWind.apk 를 받아 설치하세요." "APK download failed. Download $BASE/FieldWind.apk in a browser and install it.")"; fi
fi

step 6/6 "$(L 'Claude 로그인' 'Claude login')"
# The app has its own sign-in screen (bridge 0.8): no need to paste codes into Termux.
if { [ "$MODE" = native ] && [ -s "$HOME/.claude/.credentials.json" ]; } || { [ "$MODE" = ubuntu ] && ub test -s /root/.claude/.credentials.json; }; then ok "$(L '이미 로그인되어 있음' 'Already logged in')"
else
  echo "  $(L 'FieldWind 앱을 열면 로그인 화면이 나옵니다. 앱에서 로그인하세요.' 'Open the FieldWind app: it shows a login screen. Log in there.')"
  if [ "$MODE" = native ]; then echo "  ($(L 'Termux에서 하려면' 'To log in from Termux'):  claude auth login)"
  else echo "  ($(L 'Termux에서 하려면' 'To log in from Termux'):  proot-distro login ubuntu -- claude auth login)"; fi
fi

P_STEP=6/6; P_TITLE=$(L '설치 완료' 'Install complete'); prog done
printf '\n%s%s%s %s\n' "$c_ok" "$(L '설치 완료!' 'Install complete!')" "$c_off" "$(L 'FieldWind 앱을 열어 사용하세요.' 'Open the FieldWind app to start.')"
echo "  - $(L '브리지 관리' 'Manage the bridge'): pocket-bridge start | stop | status"
echo "  - $(L '도구 추가/업데이트: 같은 설치 명령을 다시 실행' 'Add tools / update: run the same install command again')"
echo "  - $(L '설치 기록' 'Install log'): $LOG"
}
main "$@"
