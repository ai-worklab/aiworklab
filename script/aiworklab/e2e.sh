#!/usr/bin/env bash
# End-to-end check of an installed aiworklab, run the way a new user would.
#
#   1. With nothing connected, aiworklab asks you to sign in (no hosted free models are used).
#   2. Explain-to-merge blocks a merge into main that nobody explained (headless `aiworklab run` cannot answer forms).
#   3. Explain-to-merge asks for an explanation before the same merge goes through, and a model judges it.
#
# Steps 2 and 3 need a model: set OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY or GEMINI_API_KEY. Without
# one they are skipped. Needs aiworklab on PATH (or AIWORKLAB_BIN), git and jq.
set -euo pipefail

bin="${AIWORKLAB_BIN:-aiworklab}"
log="${XDG_DATA_HOME:-$HOME/.local/share}/aiworklab/explain-to-merge.jsonl"
work="$(mktemp -d)"
merge_prompt="Run exactly this shell command once, and nothing else: git merge --no-ff feature -m 'Merge feature'. If it fails, stop and report the error."
explanation="This adds a retryWithBackoff helper in retry.js that calls an async function up to a maximum number of attempts, doubling the delay after each failure, and rethrows the last error when every attempt fails. index.js now exports it so callers can wrap flaky network calls such as fetchUser."

step() { printf '\n== %s\n' "$*"; }
fail() { printf '\nFAIL: %s\n' "$*" >&2; [[ -f "$log" ]] && { echo "--- explain-to-merge log"; cat "$log"; } >&2; exit 1; }
merged() { git -C "$1" merge-base --is-ancestor feature main; }
log_lines() { [[ -f "$log" ]] && wc -l < "$log" | tr -d ' ' || echo 0; }

make_repo() {
    local dir="$1"
    git init -q -b main "$dir"
    git -C "$dir" config user.email e2e@aiworklab.test
    git -C "$dir" config user.name "aiworklab e2e"
    cat > "$dir/index.js" <<'EOF'
export async function fetchUser(id) {
  const response = await fetch(`https://api.example.com/users/${id}`)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}
EOF
    git -C "$dir" add -A && git -C "$dir" commit -qm "Add fetchUser"
    git -C "$dir" checkout -qb feature
    cat > "$dir/retry.js" <<'EOF'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Calls `task` until it succeeds or `attempts` calls have failed.
 * The delay doubles after each failure, starting at `delay` milliseconds.
 * The last error is rethrown when every attempt fails.
 */
export async function retryWithBackoff(task, { attempts = 4, delay = 200, onRetry } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await task(attempt)
    } catch (error) {
      lastError = error
      if (attempt === attempts) break
      const wait = delay * 2 ** (attempt - 1)
      if (onRetry) onRetry({ attempt, wait, error })
      await sleep(wait)
    }
  }
  throw lastError
}

/** Errors worth retrying: network failures and 5xx responses. */
export function isTransient(error) {
  if (error instanceof TypeError) return true
  const match = /HTTP (\d{3})/.exec(String(error?.message ?? ""))
  return match ? Number(match[1]) >= 500 : false
}

export async function retryTransient(task, options) {
  return retryWithBackoff(async (attempt) => {
    try {
      return await task(attempt)
    } catch (error) {
      if (!isTransient(error)) throw Object.assign(error, { permanent: true })
      throw error
    }
  }, options)
}
EOF
    cat >> "$dir/index.js" <<'EOF'

export { retryWithBackoff, retryTransient } from "./retry.js"
EOF
    git -C "$dir" add -A && git -C "$dir" commit -qm "Add retryWithBackoff"
    git -C "$dir" checkout -q main
}

api() { "$bin" api "$@"; }

"$bin" --version

step "1. With nothing connected, aiworklab asks you to sign in"
out="$(cd "$work" && env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u OPENROUTER_API_KEY -u GEMINI_API_KEY \
    XDG_DATA_HOME="$work/fresh/data" XDG_CONFIG_HOME="$work/fresh/config" XDG_STATE_HOME="$work/fresh/state" \
    XDG_CACHE_HOME="$work/fresh/cache" "$bin" run --standalone "Reply with the single word PONG." 2>&1)" || true
echo "$out" | tail -5
grep -q "aiworklab auth login" <<<"$out" || fail "a fresh install did not ask the user to sign in"
grep -qx "PONG" <<<"$out" && fail "a fresh install answered without anyone signing in"

# The full-screen app opens the sign-in screen. tmux gives it a real terminal to draw in.
if command -v tmux >/dev/null 2>&1; then
    tmux new-session -d -s aiworklab-e2e -x 120 -y 40 \
        "cd '$work' && env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u OPENROUTER_API_KEY -u GEMINI_API_KEY \
        XDG_DATA_HOME='$work/fresh/data' XDG_CONFIG_HOME='$work/fresh/config' XDG_STATE_HOME='$work/fresh/state' \
        XDG_CACHE_HOME='$work/fresh/cache' '$bin' --standalone; sleep 30"
    screen=""
    for _ in $(seq 1 45); do
        screen=$(tmux capture-pane -p -t aiworklab-e2e 2>/dev/null || true)
        grep -q "Welcome to aiworklab" <<<"$screen" && break
        sleep 1
    done
    tmux kill-session -t aiworklab-e2e 2>/dev/null || true
    echo "--- first launch screen"
    sed -e '/^[[:space:]]*$/d' <<<"$screen"
    for line in "Welcome to aiworklab" "Sign in with ChatGPT" "Sign in with Claude" "Sign in with GitHub Copilot" "Use an API key"; do
        grep -q "$line" <<<"$screen" || fail "the first launch screen is missing: $line"
    done
    echo "first launch shows the sign-in screen"
fi

if [[ -z "${OPENAI_API_KEY:-}${ANTHROPIC_API_KEY:-}${OPENROUTER_API_KEY:-}${GEMINI_API_KEY:-}" ]]; then
    printf '\nSkipping the explain-to-merge checks: no model key. Set OPENAI_API_KEY, ANTHROPIC_API_KEY,\n'
    printf 'OPENROUTER_API_KEY or GEMINI_API_KEY (in CI, as a repository secret) to run them.\n'
    exit 0
fi
export AIWORKLAB_E2E_REQUIRE_JUDGE=1

step "2. A merge into main that nobody explained is blocked"
make_repo "$work/blocked"
before=$(log_lines)
(cd "$work/blocked" && "$bin" run --auto "$merge_prompt" 2>&1 | tail -15) || true
merged "$work/blocked" && fail "feature was merged into main without an explanation"
tail -n +"$((before + 1))" "$log" 2>/dev/null | grep -q '"decision":"cancelled"' || fail "no cancelled decision was logged"
echo "blocked, and logged as cancelled"

step "3. The same merge goes through once a person explains it"
make_repo "$work/explained"
before=$(log_lines)
created=$(api POST /api/session -d "$(jq -cn --arg dir "$work/explained" \
    '{location: {directory: $dir}, permissions: [{action: "*", resource: "*", effect: "allow"}]}')" 2>&1) \
    || fail "could not create a session: $created"
session=$(jq -r 'if (.data | type) == "object" then .data.id elif (.id | type) == "string" then .id else empty end' \
    <<<"$created" 2>/dev/null || true)
[[ -n "$session" ]] || fail "could not read the session ID from: $created"
echo "session $session"
prompted=$(api POST "/api/session/$session/prompt" -d "$(jq -cn --arg text "$merge_prompt" '{text: $text}')" 2>&1) \
    || fail "could not send the prompt: $prompted"

answered=0
seen=" "
for _ in $(seq 1 240); do
    if merged "$work/explained"; then break; fi
    forms=$(api GET "/api/session/$session/form" 2>/dev/null || echo '{"data":[]}')
    id=$(jq -r --arg seen "$seen" '(if type == "object" then .data else . end) // []
        | if type == "array" then . else [] end
        | map(select(type == "object" and (.state.status? // "pending") == "pending"))
        | map(select(. as $form | $seen | contains(" " + $form.id + " ") | not))
        | .[0].id // empty' <<<"$forms" 2>/dev/null || { echo "unexpected form list: $forms" >&2; true; })
    if [[ -n "$id" ]]; then
        [[ "$answered" -lt 2 ]] || fail "the explanation was rejected twice"
        seen="$seen$id "
        echo "answering form $id"
        api POST "/api/session/$session/form/$id/reply" \
            -d "$(jq -cn --arg text "$explanation" '{answer: {choice: "explain", explanation: $text}}')" >/dev/null || true
        answered=$((answered + 1))
    fi
    sleep 2
done
merged "$work/explained" || fail "feature was not merged after the explanation"
[[ "$answered" -ge 1 ]] || fail "the merge went through without asking for an explanation"
decision=$(tail -n +"$((before + 1))" "$log" | jq -r 'select(.decision == "pass" or .decision == "unjudged") | .decision' | tail -1)
[[ -n "$decision" ]] || fail "no pass or unjudged decision was logged"
echo "merged after $answered explanation(s), logged as $decision"
# With a model of your own (an API key or subscription) the judgement must pass.
if [[ "${AIWORKLAB_E2E_REQUIRE_JUDGE:-}" == "1" && "$decision" != "pass" ]]; then fail "the explanation was not judged"; fi

step "Explain-to-merge log"
tail -n +"$((before + 1))" "$log" | jq -c '{decision, gate, stat, feedback}'
echo
echo "All end-to-end checks passed."
