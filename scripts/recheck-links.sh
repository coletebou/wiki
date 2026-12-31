#!/usr/bin/env bash
# Second look at the links a lychee run reported as broken. One slow site or a passing 503 is not a dead link, so only
# a link that still fails minutes later fails the check.
#
#   scripts/recheck-links.sh <lychee markdown report> <lychee exit code>
#
# RECHECK_PAUSES sets the seconds to wait before each try (default "300 600").
set -euo pipefail

report="${1:?usage: recheck-links.sh <report> <exit code>}"
code="${2:?usage: recheck-links.sh <report> <exit code>}"
read -ra pauses <<< "${RECHECK_PAUSES:-300 600}"

# lychee exits 2 for broken links; anything else means the run itself went wrong.
if [[ "$code" != 2 ]]; then
  echo "lychee exited $code, which is not a list of broken links" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
broken() { { grep -oE '\[(ERROR|TIMEOUT|[0-9]{3})\] <[^>]+>' "$1" || true; } | sed -E 's/^[^<]*<(.*)>$/\1/' | sort -u; }

broken "$report" > "$work/links.txt"
if [[ ! -s "$work/links.txt" ]]; then
  echo "lychee reported broken links, but none could be read from $report" >&2
  exit 1
fi

for pause in "${pauses[@]}"; do
  echo "$(wc -l < "$work/links.txt" | tr -d ' ') broken; checking again in ${pause}s:"
  sed 's/^/  /' "$work/links.txt"
  sleep "$pause"
  status=0
  lychee --no-progress --format markdown --output "$work/again.md" --max-concurrency 2 --max-retries 2 \
    --retry-wait-time 5 --timeout 60 --host-concurrency 1 --host-request-interval 2s \
    --accept '200..=299,403,429' "$work/links.txt" || status=$?
  if [[ "$status" == 0 ]]; then
    echo "All of them load now."
    exit 0
  fi
  broken "$work/again.md" > "$work/still.txt"
  if [[ "$status" != 2 || ! -s "$work/still.txt" ]]; then
    echo "the recheck itself failed (lychee exited $status)" >&2
    exit 1
  fi
  mv "$work/still.txt" "$work/links.txt"
done

echo "Still broken, with the pages that link to them:"
while IFS= read -r url; do
  echo "::error::$url"
  awk -v url="<$url>" '/^### /{page=$NF} index($0, url){print "  " page}' "$report" | sort -u
done < "$work/links.txt"
exit 1
