#!/bin/bash
# Put one realm pack into this PC's cache. push-pack.ts runs it on a spare PC from a staging folder that holds the pack
# files beside this script; realm.ts then finds them by the pack's hash.
#
# usage: bash fill.sh <pack-hash> <mysql-tarball> <ace-tarball> <world-dump>     (file names, beside this script)
# Reads SHA256SUMS beside the script. Downloads MySQL's two or three libraries with apt-get download (no root).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hash="$1" mysql_tar="$2" ace_tar="$3" world="$4"
cache="${DW_REALM_CACHE:-$HOME/.cache/dw-release-realm}"
final="$cache/pack/$hash"

if [ -f "$final/pack.ok" ]; then echo "fill: pack $hash is already on $(hostname)"; exit 0; fi
(cd "$here" && sha256sum --check --quiet SHA256SUMS)

mkdir -p "$cache/pack" "$cache/locks"
# One fill of a pack at a time; realm.ts takes the same lock before it removes a left-over .part.
exec 9>"$cache/locks/fill-$hash.lock"
flock 9
if [ -f "$final/pack.ok" ]; then echo "fill: pack $hash is already on $(hostname)"; exit 0; fi
part="$final.part"
rm -rf "$part"
mkdir -p "$part/mysql" "$part/syslib" "$part/debs" "$part/deb-root"

tar -xJf "$here/$mysql_tar" -C "$part/mysql" --strip-components=1
tar -xJf "$here/$ace_tar" -C "$part"
[ -d "$part/ace-server" ] || { echo "fill: the server tarball has no ace-server folder" >&2; exit 1; }
cp "$here/$world" "$part/$world"

# MySQL's generic build wants libaio and libnuma (which a newer Ubuntu may not install) and the ncurses 5 names.
(cd "$part/debs" && for p in libaio1t64 libnuma1 libncursesw6 libtinfo6; do apt-get download "$p" >/dev/null || echo "fill: no package $p" >&2; done)
for deb in "$part"/debs/*.deb; do [ -e "$deb" ] && dpkg -x "$deb" "$part/deb-root"; done
find "$part/deb-root" \( -name 'libaio.so*' -o -name 'libnuma.so*' -o -name 'libncursesw.so*' -o -name 'libtinfo.so*' \) -exec cp -a {} "$part/syslib/" \;
# The old name, the name this Ubuntu ships it under: libaio became libaio.so.1t64, and only ncurses 6 (wide) exists.
alias_lib() {
  [ -e "$part/syslib/$1" ] && return 0
  local real
  real="$({ ls "$part/syslib/$2"* /usr/lib/x86_64-linux-gnu/"$2"* 2>/dev/null || true; } | head -1)"
  [ -z "$real" ] && return 0
  case "$real" in "$part"/syslib/*) real="${real##*/}" ;; esac
  ln -s "$real" "$part/syslib/$1"
}
alias_lib libaio.so.1 libaio.so.1t64
alias_lib libncurses.so.5 libncursesw.so.6
alias_lib libtinfo.so.5 libtinfo.so.6
rm -rf "$part/debs" "$part/deb-root"

missing="$(LD_LIBRARY_PATH="$part/syslib:$part/mysql/lib:$part/mysql/lib/private" ldd "$part/mysql/bin/mysqld" "$part/mysql/bin/mysql" "$part/mysql/bin/mysqldump" | grep 'not found' || true)"
[ -z "$missing" ] || { echo "fill: MySQL is missing libraries: $missing" >&2; exit 1; }

date -u +%FT%TZ > "$part/pack.ok"
rm -rf "$final"
mv "$part" "$final"
echo "fill: pack $hash is ready on $(hostname): $(du -sh "$final" | cut -f1)"
