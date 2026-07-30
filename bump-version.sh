#!/usr/bin/env bash
#
# bump-version.sh — bump the extension version, commit it, and tag it.
#
# Pushing the tag is what publishes a release (.github/workflows/release.yml), so this
# script deliberately stops short of pushing: the tag is the point of no return, and
# untagging a published release is far more work than tagging one.
#
# `manifest.json` is the source of truth — it is the version that actually ships and the one
# the store shows. `package.json` carries a copy, and the build refuses to run when the two
# disagree, so both are bumped together.
#
# Usage:
#   ./bump-version.sh              # asks: patch / minor / major
#   ./bump-version.sh patch        # non-interactive (patch|minor|major)
#   ./bump-version.sh --yes minor  # skip the final confirm
#   ./bump-version.sh --skip-tests patch
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="$ROOT/manifest.json"
PKG="$ROOT/package.json"
CONFIG="$ROOT/src/config.js"

die() { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }
info() { printf '\033[36m•\033[0m %s\n' "$*"; }

for f in "$MANIFEST" "$PKG" "$CONFIG"; do
  [[ -f "$f" ]] || die "not found: $f"
done

# ── parse args ──────────────────────────────────────────────────────────────
ASSUME_YES=0
SKIP_TESTS=0
BUMP=""
for a in "$@"; do
  case "$a" in
    -y|--yes) ASSUME_YES=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    major|minor|patch|1|2|3) BUMP="$a" ;;
    *) die "unknown arg: $a (want major|minor|patch [--yes] [--skip-tests])" ;;
  esac
done

# ── current version (manifest is the source of truth) ───────────────────────
CUR="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[0-9]+\.[0-9]+\.[0-9]+"' "$MANIFEST" | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
[[ -n "$CUR" ]] || die "could not read current version from $MANIFEST"
IFS='.' read -r MA MI PA <<<"$CUR"

PV="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[0-9]+\.[0-9]+\.[0-9]+"' "$PKG" | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
[[ "$PV" == "$CUR" ]] || info "warning: package.json ($PV) != manifest ($CUR) — both will be set to the new version"

PATCH_V="$MA.$MI.$((PA + 1))"
MINOR_V="$MA.$((MI + 1)).0"
MAJOR_V="$((MA + 1)).0.0"

# ── things that would make the tag fail in CI ───────────────────────────────
# The build refuses to package a source pointed anywhere but production, so tagging with
# ENVIRONMENT left on staging produces a tag whose only outcome is a red workflow — and a
# tag is the awkward thing to undo.
ENV_NOW="$(grep -oE '^const ENVIRONMENT = "[a-z]+"' "$CONFIG" | grep -oE '"[a-z]+"' | tr -d '"')"
[[ "$ENV_NOW" == "production" ]] || die "src/config.js has ENVIRONMENT = \"$ENV_NOW\"; set it to \"production\" first"

# Uncommitted changes to either version file would be swept into the release commit.
if ! git -C "$ROOT" diff --quiet -- "$MANIFEST" "$PKG"; then
  die "manifest.json or package.json has uncommitted changes — commit or stash them first"
fi

# ── pick the bump ───────────────────────────────────────────────────────────
if [[ -z "$BUMP" ]]; then
  echo "Current version: $CUR"
  echo "  1) patch  → $PATCH_V  (default)"
  echo "  2) minor  → $MINOR_V"
  echo "  3) major  → $MAJOR_V"
  read -rp "Bump [1/2/3] (Enter = patch): " BUMP
  BUMP="${BUMP:-patch}"
fi
case "$BUMP" in
  patch|1) NEW="$PATCH_V" ;;
  minor|2) NEW="$MINOR_V" ;;
  major|3) NEW="$MAJOR_V" ;;
  *) die "invalid choice: $BUMP" ;;
esac

TAG="v$NEW"
git -C "$ROOT" rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1 && die "tag $TAG already exists"

# ── tests ───────────────────────────────────────────────────────────────────
# CI runs these too, but it runs them after the tag exists. Cheaper to find out here.
if [[ "$SKIP_TESTS" -ne 1 ]]; then
  info "running tests…"
  (cd "$ROOT" && npm test --silent >/dev/null 2>&1) || die "tests fail — not tagging (--skip-tests to override)"
fi

echo
info "manifest.json   version  $CUR → $NEW"
info "package.json    version  $PV → $NEW"
info "commit + tag             $TAG"
echo

if [[ "$ASSUME_YES" -ne 1 ]]; then
  read -rp "Proceed? [y/N]: " ok
  [[ "$ok" == "y" || "$ok" == "Y" ]] || die "aborted"
fi

# ── apply edits ─────────────────────────────────────────────────────────────
# Matched against the exact current value, so `minimum_chrome_version` and any dependency
# version that happens to be nearby cannot be hit by accident.
perl -i -pe "s/(\"version\"\s*:\s*\")\Q$CUR\E(\")/\${1}$NEW\${2}/" "$MANIFEST"
perl -i -pe "s/(\"version\"\s*:\s*\")\Q$PV\E(\")/\${1}$NEW\${2}/" "$PKG"

# ── verify the edits took ───────────────────────────────────────────────────
grep -q "\"version\": \"$NEW\"" "$MANIFEST" || die "manifest bump failed"
grep -q "\"version\": \"$NEW\"" "$PKG" || die "package.json bump failed"
grep -q "\"minimum_chrome_version\"" "$MANIFEST" || die "manifest lost minimum_chrome_version"

# The build is the thing that will run in CI; run it here so a broken package is found
# before the tag exists rather than after.
if [[ "$SKIP_TESTS" -ne 1 ]]; then
  (cd "$ROOT" && npm run build --silent >/dev/null 2>&1) || die "build fails at $NEW — nothing committed"
fi

# ── commit + tag (never push — the user pushes himself) ─────────────────────
git -C "$ROOT" add "$MANIFEST" "$PKG"
git -C "$ROOT" commit -q -m "chore(release): $TAG"
git -C "$ROOT" tag -a "$TAG" -m "$TAG"

REMOTE="$(git -C "$ROOT" config --get "branch.$(git -C "$ROOT" branch --show-current).remote" || echo origin)"

printf '\033[32m✔\033[0m bumped to %s (commit %s, tag %s) — not pushed\n' \
  "$NEW" "$(git -C "$ROOT" rev-parse --short HEAD)" "$TAG"
printf '  publish it with:  git push %s %s && git push %s %s\n' \
  "$REMOTE" "$(git -C "$ROOT" branch --show-current)" "$REMOTE" "$TAG"
