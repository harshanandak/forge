export const packageManager = "npm";
export const hostProbe = `sh -c '
export LC_ALL=C
flag() { if "$@" >/dev/null 2>&1; then echo y; else echo n; fi; }
os=$(sed -n "s/^ID=//p" /etc/os-release)
case "$os" in debian|ubuntu|\\"debian\\"|\\"ubuntu\\") echo y;; "") echo u;; *) echo n;; esac
case "$(getconf GNU_LIBC_VERSION)" in
  "glibc "*) echo y;;
  *) case "$(ldd --version 2>&1)" in *musl*|*uClibc*) echo n;; *GLIBC*|*"GNU libc"*) echo y;; *) echo u;; esac;;
esac
case "$(uname -m)" in x86_64|aarch64) echo y;; "") echo u;; *) echo n;; esac
uid=$(id -u)
owner=$(stat -Lc %u -- "$HOME") || owner=
case "$uid" in 0) echo n;; ""|*[!0-9]*) echo u;; *) echo y;; esac
case "$uid:$owner" in :*|*:|*[!0-9:]*) echo u;; *) flag test "$uid" = "$owner";; esac
safe=y
for name in forge-next forge; do
  case "$(command -v "$name")" in
    ""|"$HOME/.local/bin/$name"|"$HOME"/.nvm/versions/node/*/bin/"$name"|/usr/local/bin/"$name"|/opt/homebrew/bin/"$name") ;;
    *) safe=n;;
  esac
done
echo "$safe"
flag command -v git
flag test -s /etc/ssl/certs/ca-certificates.crt -a -r /etc/ssl/certs/ca-certificates.crt
flag command -v npm
for file in /bin/ps /bin/df /bin/cat; do flag test -f "$file" -a -x "$file"; done
flag test -f /proc/vmstat -a -r /proc/vmstat
prefix="$HOME/.local"
[ -e "$prefix" ] || [ -L "$prefix" ] || prefix="$HOME"
flag test -d "$prefix" -a -w "$prefix" -a -x "$prefix"
version=$(node --version) || version=missing
printf "%s\\n" "$version"
usage=$(/bin/df --output=pcent -- "$HOME") || usage=
used=$(printf "%s\\n" "$usage" | sed -n "2s/^ *\\([0-9]*\\)%$/\\1/p")
[ -n "$used" ] && echo "$used" || echo unknown
'`;
