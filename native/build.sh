#!/data/data/com.termux/files/usr/bin/bash
# Build launcher and execpath.so here (in Termux, needs clang). Same flags as
# claude-code-android's scripts/build-native-runtime.sh.
set -e
cd "$(dirname "$0")"
P=/data/data/com.termux/files/usr
clang -O2 -Wall -Wextra -Werror -Wl,-z,max-page-size=16384 -DCC_PREFIX="\"$P\"" launcher.c -o launcher
clang -O2 -Wall -Wextra -Werror -shared -fPIC -nostdlib -ffreestanding -fno-stack-protector -fno-builtin \
  -Wl,-z,max-page-size=16384 -DLAUNCHER_PATH="\"$P/libexec/claude-code-android/launcher\"" execpath-shim.c -o execpath.so
sha256sum launcher execpath.so
