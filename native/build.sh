#!/usr/bin/env bash
# Builds attacut-media. With --sdk, links the static libav from scripts/build-media.sh
# (release builds). Without it, links the system FFmpeg found by pkg-config (development).
# Usage: native/build.sh [--sdk <prefix>] [--host <mingw triple>] [--out <file>]
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
sdk="" host="" out=""
while (($#)); do
   case "$1" in
   --sdk) sdk=$2; shift 2 ;;
   --host) host=$2; shift 2 ;;
   --out) out=$2; shift 2 ;;
   *) echo "Unknown option $1" >&2; exit 1 ;;
   esac
done
extension=$([[ -n "$host" || "${OS:-}" == Windows_NT ]] && echo .exe || echo "")
out=${out:-$root/build/attacut-media$extension}
mkdir -p "$(dirname "$out")"
version=$(node -p 'require(process.argv[1]).version' "$root/../package.json")
cc=${CC:-cc}
[[ -n "$host" ]] && cc=$host-gcc-posix
libraries="libavformat libavcodec libavfilter libswscale libswresample libavutil"
flags=(-std=gnu11 -O2 -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers -DATTACUT_MEDIA_VERSION="\"$version\"" -D_FILE_OFFSET_BITS=64)
link=()
if [[ -n "$sdk" ]]; then
   export PKG_CONFIG_PATH="$sdk/lib/pkgconfig" PKG_CONFIG_LIBDIR="$sdk/lib/pkgconfig"
   read -r -a cflags <<< "$(pkg-config --static --cflags $libraries)"
   read -r -a libs <<< "$(pkg-config --static --libs $libraries)"
   flags+=("${cflags[@]}" -I"$sdk/include")
   link+=("${libs[@]}")
   if [[ -n "$host" ]]; then
      link+=(-static -static-libgcc -static-libstdc++ -lstdc++ -lpthread -lbcrypt -lole32 -lstrmiids -luuid -loleaut32 -lshlwapi -lpsapi -luser32 -lws2_32 -lsecur32)
   elif [[ "$(uname -s)" == Darwin ]]; then
      flags+=(-mmacosx-version-min=12.0)
      link+=(-mmacosx-version-min=12.0 -lc++)
   else
      # The cc driver ignores -static-libstdc++, so the C++ runtime that codec libraries need is linked statically by hand.
      for i in "${!link[@]}"; do [[ "${link[$i]}" == -lstdc++ ]] && unset 'link[i]'; done
      link+=(-static-libgcc -Wl,-Bstatic -lstdc++ -Wl,-Bdynamic)
   fi
else
   read -r -a cflags <<< "$(pkg-config --cflags $libraries)"
   read -r -a libs <<< "$(pkg-config --libs $libraries)"
   flags+=("${cflags[@]}")
   link+=("${libs[@]}")
fi
[[ -z "$host" ]] && link+=(-lpthread)
link+=(-lm)
"$cc" "${flags[@]}" "$root"/src/*.c -o "$out" "${link[@]}"
echo "$out"
