#!/bin/sh
set -efu

valid_name() { printf '%s\n' "$1" | grep -Eq '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'; }
valid_commit() { printf '%s\n' "$1" | grep -Eq '^[0-9a-f]{40}$'; }
valid_digest() { printf '%s\n' "$1" | grep -Eq '^sha256:[0-9a-f]{64}$'; }
valid_name "$COMPONENT"
valid_name "$BUILD_ENVIRONMENT"
valid_commit "$BUILT_REVISION"
valid_digest "$BUILT_DIGEST"
git check-ref-format "refs/heads/$SOURCE_BRANCH"
git check-ref-format "refs/heads/$DESIRED_BRANCH"
release="components/$COMPONENT/releases/$BUILD_ENVIRONMENT.yaml"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_HTTP_LOW_SPEED_LIMIT=1 GIT_HTTP_LOW_SPEED_TIME=30 LC_ALL=C

# Source is read without the desired-state credential. Redirects cannot
# forward either request to a different destination.
source_git() {
  GIT_ASKPASS=/bin/false git -c credential.helper= -c http.followRedirects=false "$@"
}

export PROMOTION_AUTH_DIRECTORY
cat > "$scratch/askpass" <<'ASKPASS'
#!/bin/sh
case "$1" in
  Username*) cat "$PROMOTION_AUTH_DIRECTORY/username" ;;
  Password*) cat "$PROMOTION_AUTH_DIRECTORY/password" ;;
  *) exit 1 ;;
esac
ASKPASS
chmod 700 "$scratch/askpass"
desired_git() {
  GIT_ASKPASS="$scratch/askpass" git -c credential.helper= -c http.followRedirects=false "$@"
}

format_release() {
  printf 'image:\n  digest: %s\n  sourceRevision: %s\n' "$1" "$2"
}
is_current_source() {
  current=$(source_git ls-remote --exit-code "$SOURCE_REPOSITORY" "refs/heads/$SOURCE_BRANCH") || return 2
  set -- $current
  test "$#" -eq 2 && test "$2" = "refs/heads/$SOURCE_BRANCH" || return 2
  valid_commit "$1" || return 2
  test "$1" = "$BUILT_REVISION"
}
require_current_source() {
  if is_current_source; then return; else status=$?; fi
  if test "$status" -eq 1; then
    echo 'Source branch has advanced. Development selection skipped.'
    exit 0
  fi
  echo 'Could not verify protected source HEAD.' >&2
  exit 1
}

require_current_source
git init --quiet "$scratch/repository"
cd "$scratch/repository"
desired_git fetch --quiet --no-tags --depth=1 "$DESIRED_REPOSITORY" "refs/heads/$DESIRED_BRANCH"
base=$(git rev-parse FETCH_HEAD)

if git cat-file -e "$base:$release" 2>/dev/null; then
  prior=$(git show "$base:$release")
  bootstrap=$(printf 'image:\n  tag: latest')
  if test "$prior" != "$bootstrap"; then
    digest=$(printf '%s\n' "$prior" | sed -n 's/^  digest: //p')
    revision=$(printf '%s\n' "$prior" | sed -n 's/^  sourceRevision: //p')
    if ! valid_commit "$revision" || ! valid_digest "$digest" ||
      test "$prior" != "$(format_release "$digest" "$revision")"; then
      echo 'Existing release is not a managed development selection.' >&2
      exit 1
    fi
    if test "$revision" = "$BUILT_REVISION"; then
      if test "$digest" = "$BUILT_DIGEST"; then
        echo 'The same immutable selection is already recorded.'
        exit 0
      fi
      echo 'Different digest already selected for this source revision.' >&2
      exit 1
    fi
    # Git fast-forward on the configuration branch is a separate condition.
    # The selected application revision must advance along source history.
    source_git fetch --quiet --no-tags "$SOURCE_REPOSITORY" "refs/heads/$SOURCE_BRANCH"
    if ! git merge-base --is-ancestor "$revision" "$BUILT_REVISION"; then
      echo 'Existing selection is not an ancestor of the built source revision.' >&2
      exit 1
    fi
  fi
fi

# Index-only update. No repository symlink, hook or executable is used
# while the publisher has its scoped write credential.
git read-tree "$base"
blob=$(format_release "$BUILT_DIGEST" "$BUILT_REVISION" | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$blob,$release"
tree=$(git write-tree)
commit=$(git -c user.name='CF-IDP Development Publisher' \
  -c user.email='cf-idp-publisher@users.noreply.invalid' commit-tree "$tree" -p "$base" \
  -m "Select $COMPONENT development image at $BUILT_REVISION")
require_current_source
# Normal fast-forward push is a CAS against the inspected configuration state.
# On transport error or conflict, Tekton reruns all checks from fresh remote state.
desired_git push "$DESIRED_REPOSITORY" "$commit:refs/heads/$DESIRED_BRANCH"
echo "Selected $BUILT_REVISION at $BUILT_DIGEST"
