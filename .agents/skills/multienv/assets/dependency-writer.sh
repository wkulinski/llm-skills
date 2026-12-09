#!/bin/sh
# The caller holds assets.lock on this filesystem while the writer runs.
set -eu
root=$1 stage=$2 expected=$3
shift 3
metadata="$root/var/agent/dependency-evidence"

valid_step() {
    case "$1" in
        [!a-zA-Z_]*|*[!a-zA-Z0-9_-]*|'') return 1 ;;
    esac
}

replace_generation() {
    temporary=$(mktemp "$1.XXXXXX")
    printf '%s' "writer-${temporary##*/}-$$-$(date +%s)" > "$temporary"
    chmod "$2" "$temporary"
    mv -f "$temporary" "$1"
}

valid_step "$stage" || exit 2
if [ "$expected" = invalidate ]; then
    stages=$1
    shift
    set -f
    for name in $stages; do valid_step "$name" || exit 2; done
    case "$stages" in "$stage"|"$stage "*) ;; *) exit 2 ;; esac
    ownership="$root/var/agent/dependency-ownership"
    [ ! -L "$ownership" ] || exit 2
    mkdir -p "$metadata" "$ownership"
    replace_generation "$ownership/generation" 600
    rm -f "$ownership/success.json"
    # Retire consumers before the step they depend on.
    reverse=''
    for name in $stages; do reverse="$name $reverse"; done
    for name in $reverse; do replace_generation "$metadata/$name.generation" 644; done
else
    actual=$(cat "$metadata/$stage.generation" 2>/dev/null) || actual=''
    [ -n "$expected" ] && [ "$actual" = "$expected" ] || { echo 'Stale dependency writer refused.' >&2; exit 75; }
fi
[ "$#" -gt 0 ] || exit 2
exec "$@"
