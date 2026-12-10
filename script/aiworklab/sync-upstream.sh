#!/usr/bin/env bash
# Merges the newest OpenCode (anomalyco/opencode, branch dev) into the current aiworklab branch.
#
#   script/aiworklab/sync-upstream.sh            merge upstream/dev
#   script/aiworklab/sync-upstream.sh v2.6.0     merge an upstream tag or commit instead
#
# Files that aiworklab removed (OpenCode's CI, issue templates, translated READMEs) stay removed, and files that
# aiworklab owns keep aiworklab's version. Any other conflict is left for you to resolve; the script lists them.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
ref="${1:-upstream/dev}"

if [[ -n "$(git status --porcelain)" ]]; then
    echo "Commit or stash your changes first." >&2
    exit 1
fi

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream https://github.com/anomalyco/opencode.git
git fetch --no-tags upstream dev
[[ "$ref" == upstream/* ]] || git fetch --no-tags upstream "$ref" 2>/dev/null || true

removed() {
    case "$1" in
        .github/workflows/aiworklab-*) return 1 ;;
        .github/workflows/*|.github/ISSUE_TEMPLATE/*|.github/release/*|.github/CODEOWNERS|.github/pull_request_template.md) return 0 ;;
        README.*.md|screenshot-*.png) return 0 ;;
        *) return 1 ;;
    esac
}

owned() {
    case "$1" in
        README.md|NOTICE|install|.github/workflows/aiworklab-*|.github/aiworklab/*|script/aiworklab/*|packages/core/src/plugin/aiworklab/*) return 0 ;;
        *) return 1 ;;
    esac
}

git merge --no-ff --no-edit -m "chore: merge OpenCode $ref" "$ref" || true

# Conflicts on files aiworklab removed or owns resolve the same way every time.
git diff --name-only --diff-filter=U | while read -r file; do
    if removed "$file"; then git rm -q --cached "$file" 2>/dev/null || true; rm -f "$file"; continue; fi
    if owned "$file"; then git checkout --ours -- "$file" && git add "$file"; fi
done

# New upstream files in removed locations (a new workflow, a new translated README) are dropped too.
git ls-files | while read -r file; do
    if removed "$file"; then git rm -q "$file"; fi
done

remaining="$(git diff --name-only --diff-filter=U)"
if [[ -n "$remaining" ]]; then
    echo
    echo "Resolve these conflicts, then run: git commit"
    echo "$remaining" | sed 's/^/  /'
    echo
    echo "aiworklab's edits to OpenCode files are marked with an 'aiworklab:' comment."
    exit 1
fi

if git rev-parse -q --verify MERGE_HEAD >/dev/null; then git commit -q --no-edit; fi
git commit -q -m "chore: drop OpenCode-only files after sync" >/dev/null 2>&1 || true
echo "Merged $ref. Run the aiworklab check workflow (push to a branch) before releasing."
