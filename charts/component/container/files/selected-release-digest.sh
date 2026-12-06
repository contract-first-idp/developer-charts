#!/bin/sh
set -efu

valid_name() { printf '%s\n' "$1" | grep -Eq '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'; }
valid_name "$COMPONENT"
valid_name "$BUILD_ENVIRONMENT"
printf '%s\n' "$TAGGED_REVISION" | grep -Eq '^[0-9a-f]{40}$'
git check-ref-format "refs/heads/$DESIRED_BRANCH"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false
export GIT_HTTP_LOW_SPEED_LIMIT=1 GIT_HTTP_LOW_SPEED_TIME=30 LC_ALL=C
git init --quiet "$scratch"
cd "$scratch"
git -c credential.helper= -c http.followRedirects=false fetch --quiet --no-tags \
  "$DESIRED_REPOSITORY" "refs/heads/$DESIRED_BRANCH"

# The protected System repository already records the digest for each selected
# source revision. Read mainline history so a later selection cannot change an
# earlier release's input. No checkout or publication credential is needed.
release="components/$COMPONENT/releases/$BUILD_ENVIRONMENT.yaml"
git log --first-parent --format=%H FETCH_HEAD -- "$release" > revision-history
selected=
while IFS= read -r commit; do
  if ! entry=$(git show "$commit:$release" 2>/dev/null); then continue; fi
  recorded_digest=$(printf '%s\n' "$entry" | sed -n 's/^  digest: //p')
  expected=$(printf 'image:\n  digest: %s\n  sourceRevision: %s\n' "$recorded_digest" "$TAGGED_REVISION")
  if test "$entry" != "$expected"; then continue; fi
  printf '%s\n' "$recorded_digest" | grep -Eq '^sha256:[0-9a-f]{64}$'
  if test -n "$selected" && test "$recorded_digest" != "$selected"; then
    echo "Conflicting immutable selections for tagged revision $TAGGED_REVISION." >&2
    exit 1
  fi
  selected=$recorded_digest
done < revision-history

if test -z "$selected"; then
  echo "Tagged revision $TAGGED_REVISION has no selected build digest. Retry after its development build is selected." >&2
  exit 1
fi
printf '%s' "$selected" > "$DIGEST_RESULT"
