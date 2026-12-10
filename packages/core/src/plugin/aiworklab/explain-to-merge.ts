export * as ExplainToMerge from "./explain-to-merge.js"

import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { appendFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Global } from "@opencode/util/global"

// aiworklab: before the agent merges a significant change into a protected branch, the person explains the change in
// their own words and a model checks the explanation against the diff. The person can force the merge instead. Every
// decision is appended to explain-to-merge.jsonl in the data directory (~/.local/share/aiworklab on Linux).
//
// Environment:
//   AIWORKLAB_EXPLAIN_TO_MERGE=off                      turns the gate off
//   AIWORKLAB_EXPLAIN_MIN_LINES=30                      smallest gated change (added + deleted lines, lockfiles excluded)
//   AIWORKLAB_PROTECTED_BRANCHES=main,master,trunk,...  branches that `git merge` and `git push` are gated for

export const id = "aiworklab.explain-to-merge"

export type Gate =
  | { readonly kind: "merge"; readonly ref: string }
  | { readonly kind: "pr"; readonly cli: "gh" | "glab"; readonly pr?: string }
  | { readonly kind: "push"; readonly remote: string; readonly target?: string }

export interface Stat {
  readonly files: number
  readonly added: number
  readonly deleted: number
}

type Decision = "pass" | "fail" | "force" | "unjudged" | "cancelled" | "approved-before"

interface Change {
  readonly stat?: Stat
  readonly patch?: string
}

const lockfiles = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
  "composer.lock",
])

const maxAttempts = 3
const maxDiffChars = 24_000

export const plugin = fromPromise(
  Plugin.define({
    id,
    setup: async (ctx) => {
      if (process.env.AIWORKLAB_EXPLAIN_TO_MERGE?.toLowerCase() === "off") return
      const minLines = Number.parseInt(process.env.AIWORKLAB_EXPLAIN_MIN_LINES ?? "", 10) || 30
      const protectedBranches = (process.env.AIWORKLAB_PROTECTED_BRANCHES ?? "main,master,trunk,production")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)

      const waitForAnswer = async (sessionID: string, formID: string) => {
        for (;;) {
          const form = await ctx.session.form.get({ sessionID, formID })
          if (form.state.status !== "pending") return form.state
          await new Promise((resolve) => setTimeout(resolve, 750))
        }
      }

      // The model each session last used, so the explanation is judged by the model that person already chose.
      const sessionModels = new Map<string, { id: string; providerID: string; variant?: string }>()
      await ctx.session.hook("model.request", (event) => {
        if (event.kind !== "primary") return
        sessionModels.set(event.sessionID, {
          id: event.model.id,
          providerID: event.model.providerID,
          ...(event.model.variant === undefined ? {} : { variant: event.model.variant }),
        })
      })

      // Judging runs inside the session, so it uses that session's model and is billed and attributed like the rest
      // of the session (hosted free tiers refuse one-shot calls that belong to no session). The judging call sends
      // only the judge prompt and no tools, so the model answers in text instead of continuing the session's task.
      // A stateless call with the session's model is the fallback.
      const judging = new Set<string>()
      await ctx.session.hook("generate", (event) => {
        if (!judging.has(event.sessionID)) return
        event.tools = {}
        event.messages = event.messages.slice(-1)
      })

      const judge = async (sessionID: string, explanation: string, patch: string, gate: Gate, stat: Stat | undefined) => {
        const prompt = judgePrompt(explanation, patch, gate, stat)
        judging.add(sessionID)
        const reply = await ctx.session
          .generate({ sessionID, prompt })
          .finally(() => judging.delete(sessionID))
          .catch((inSession: unknown) =>
            ctx.generate
              .text({ prompt, model: sessionModels.get(sessionID) })
              .catch((stateless: unknown) => ({
                error: `The model could not judge: ${describeError(inSession)} / ${describeError(stateless)}`,
              })),
          )
        if ("error" in reply) return reply
        return (
          parseVerdict(reply.text) ?? { error: `The model's reply was not a verdict: ${reply.text.trim().slice(0, 300)}` }
        )
      }

      await ctx.tool.hook("execute.before", async (event) => {
        if (event.tool !== "shell" && !event.tool.endsWith(".shell")) return
        const input = event.input
        if (!isRecord(input) || typeof input.command !== "string") return
        const command = input.command
        const gate = detect(command)
        if (!gate) return
        const cwd = typeof input.workdir === "string" ? input.workdir : ctx.location.directory
        const change = await diff(gate, cwd, protectedBranches)
        if (!change) return
        const stat = change.stat
        if (stat && stat.added + stat.deleted < minLines) return

        const sessionID = event.sessionID
        const log = (decision: Decision, extra: { explanation?: string; reason?: string; feedback?: string } = {}) =>
          record({ sessionID, command, gate, stat, decision, ...extra })
        const key = change.patch ? `approved/${createHash("sha256").update(change.patch).digest("hex")}` : undefined
        if (key && (await ctx.storage.get(key)) !== undefined) return log("approved-before")

        const ask = async (attempt: number, feedback?: string): Promise<void> => {
          const form = await ctx.session.form.create({
            sessionID,
            title: "aiworklab · explain this change before it merges",
            fields: [
              {
                key: "choice",
                type: "string",
                title: "How do you want to continue?",
                description: describe(gate, stat, attempt, feedback),
                required: true,
                default: "explain",
                options: [
                  { value: "explain", label: "Explain the change", description: "2–3 sentences, in your own words" },
                  { value: "force", label: "Force-merge without explaining", description: "Recorded in your log" },
                ],
              },
              {
                key: "explanation",
                type: "string",
                title: "What does this change do, and why?",
                placeholder: "e.g. Moves retries into the runner so a failed step resumes instead of restarting…",
                required: true,
                minLength: 40,
                maxLength: 1500,
                when: [{ key: "choice", op: "eq", value: "explain" }],
              },
              {
                key: "reason",
                type: "string",
                title: "Why skip the explanation? (logged)",
                required: true,
                minLength: 5,
                maxLength: 500,
                when: [{ key: "choice", op: "eq", value: "force" }],
              },
            ],
          })
          const state = await waitForAnswer(sessionID, form.id)
          if (state.status === "cancelled") {
            await log("cancelled")
            throw new Error(blocked("the person closed the explanation form without answering", state.message))
          }
          if (state.status !== "answered") return ask(attempt, feedback)
          if (state.answer.choice === "force") return log("force", { reason: String(state.answer.reason ?? "") })

          const explanation = String(state.answer.explanation ?? "").trim()
          if (!change.patch) return log("unjudged", { explanation, feedback: "The diff could not be read." })
          const verdict = await judge(sessionID, explanation, change.patch, gate, stat)
          // When no model can judge, the merge goes ahead and the log says so, rather than leaving the person stuck.
          if ("error" in verdict) return log("unjudged", { explanation, feedback: verdict.error })
          if (verdict.pass) {
            if (key) await ctx.storage.set(key, { time: new Date().toISOString(), explanation })
            return log("pass", { explanation, feedback: verdict.feedback })
          }
          await log("fail", { explanation, feedback: verdict.feedback })
          if (attempt >= maxAttempts)
            throw new Error(blocked(`the explanation did not show understanding after ${maxAttempts} tries`, verdict.feedback))
          return ask(attempt + 1, verdict.feedback)
        }

        await ask(1)
      })
    },
  }),
)

/** Finds the first merge-like operation in a shell command line. */
export function detect(command: string): Gate | undefined {
  return segments(command)
    .map((tokens) => detectSegment(tokens))
    .find((gate) => gate !== undefined)
}

/** Splits a command line into simple commands and their words, honouring single and double quotes. */
export function segments(command: string): string[][] {
  const result: string[][] = [[]]
  const state = { word: "", quote: "", started: false }
  const flush = () => {
    if (state.started) result[result.length - 1]?.push(state.word)
    state.word = ""
    state.started = false
  }
  const chars = Array.from(command)
  chars.forEach((char, i) => {
    if (state.quote) {
      if (char === state.quote) state.quote = ""
      if (char !== state.quote && state.quote) state.word += char
      return
    }
    if (char === "'" || char === '"') {
      state.quote = char
      state.started = true
      return
    }
    if (char === " " || char === "\t") return flush()
    if (["\n", ";", "|", "&", "(", ")"].includes(char)) {
      flush()
      // `&&` and `||` start one new command, not two.
      if ((char === "|" || char === "&") && chars[i - 1] === char) return
      result.push([])
      return
    }
    state.word += char
    state.started = true
  })
  flush()
  return result.filter((tokens) => tokens.length > 0)
}

export function parseNumstat(output: string): Stat {
  const rows = output
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((row) => row.length >= 3 && !lockfiles.has(path.basename(row[2] ?? "")))
  return {
    files: rows.length,
    added: rows.reduce((sum, row) => sum + (Number.parseInt(row[0] ?? "", 10) || 0), 0),
    deleted: rows.reduce((sum, row) => sum + (Number.parseInt(row[1] ?? "", 10) || 0), 0),
  }
}

export function statOfPatch(patch: string): Stat {
  const lines = patch.split("\n")
  const body = lines.filter((line) => !line.startsWith("+++") && !line.startsWith("---"))
  return {
    files: lines.filter((line) => line.startsWith("diff --git ")).length,
    added: body.filter((line) => line.startsWith("+")).length,
    deleted: body.filter((line) => line.startsWith("-")).length,
  }
}

export function parseVerdict(text: string) {
  const parsed = parseJson(text.match(/\{[\s\S]*\}/)?.[0] ?? "")
  if (isRecord(parsed) && typeof parsed.verdict === "string")
    return {
      pass: parsed.verdict.trim().toUpperCase() === "PASS",
      feedback: typeof parsed.feedback === "string" ? parsed.feedback : "",
    }
  // Models that ignore the JSON instruction usually still lead with the verdict word.
  const word = text.match(/\b(PASS|FAIL)\b/)
  if (!word) return undefined
  return {
    pass: word[1] === "PASS",
    feedback: text
      .slice((word.index ?? 0) + 4)
      .replace(/^[\s:.\-–—*]+/, "")
      .trim()
      .slice(0, 500),
  }
}

const wrappers = new Set(["sudo", "command", "exec", "env", "time", "nice", "nohup"])

function detectSegment(tokens: readonly string[]): Gate | undefined {
  const start = tokens.findIndex((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) && !wrappers.has(token))
  if (start === -1) return undefined
  const program = path.basename(tokens[start] ?? "")
  const rest = tokens.slice(start + 1)
  if (program === "gh" || program === "glab") return detectHosted(program, rest)
  if (program !== "git") return undefined
  const sub = gitSubcommand(rest)
  if (sub?.name === "merge") return detectMerge(sub.args)
  if (sub?.name === "push") return detectPush(sub.args)
  return undefined
}

function detectHosted(cli: "gh" | "glab", args: readonly string[]): Gate | undefined {
  if (args[0] !== (cli === "gh" ? "pr" : "mr") || args[1] !== "merge") return undefined
  const pr = positional(
    args.slice(2),
    new Set(["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "-R", "--repo", "-m", "--message", "--sha", "--match-head-commit"]),
  )[0]
  return pr === undefined ? { kind: "pr", cli } : { kind: "pr", cli, pr }
}

function detectMerge(args: readonly string[]): Gate | undefined {
  if (args.some((arg) => arg === "--abort" || arg === "--continue" || arg === "--quit")) return undefined
  const ref = positional(args, new Set(["-m", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option", "--into-name"]))[0]
  if (ref === undefined) return undefined
  return { kind: "merge", ref }
}

function detectPush(args: readonly string[]): Gate | undefined {
  if (args.some((arg) => ["--delete", "-d", "--tags", "--dry-run", "-n"].includes(arg))) return undefined
  const [remote, ...refspecs] = positional(args, new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]))
  if (remote === undefined) return { kind: "push", remote: "origin" }
  const target = refspecs
    .map((spec) => spec.replace(/^\+/, ""))
    .map((spec) => (spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec))
    .map((spec) => spec.replace(/^refs\/heads\//, ""))
    .find((spec) => spec.length > 0)
  if (target === undefined || target === "HEAD") return { kind: "push", remote }
  return { kind: "push", remote, target }
}

function gitSubcommand(args: readonly string[]) {
  const withValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
  const index = args.findIndex((arg, i) => !arg.startsWith("-") && !withValue.has(args[i - 1] ?? ""))
  if (index === -1) return undefined
  return { name: args[index] ?? "", args: args.slice(index + 1) }
}

function positional(args: readonly string[], withValue: ReadonlySet<string>) {
  return args.filter((arg, i) => !arg.startsWith("-") && !withValue.has(args[i - 1] ?? ""))
}

async function diff(gate: Gate, cwd: string, protectedBranches: readonly string[]): Promise<Change | undefined> {
  if (gate.kind === "pr") {
    const args = gate.pr === undefined ? [] : [gate.pr]
    const patch =
      gate.cli === "gh"
        ? await run(cwd, "gh", ["pr", "diff", ...args, "--color", "never"])
        : await run(cwd, "glab", ["mr", "diff", ...args])
    return patch === undefined ? {} : { stat: statOfPatch(patch), patch }
  }
  const current = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim()
  // Merging main into a feature branch brings in other people's work; only merges into a protected branch are gated.
  if (gate.kind === "merge") {
    if (!current || !protectedBranches.includes(current)) return undefined
    return range(cwd, `HEAD...${gate.ref}`)
  }
  const target = gate.target ?? current
  if (!target || !protectedBranches.includes(target)) return undefined
  const remoteRef = `${gate.remote}/${target}`
  // A first push has nothing to compare against, so it is not gated.
  if ((await git(cwd, ["rev-parse", "--verify", "--quiet", remoteRef])) === undefined) return undefined
  return range(cwd, `${remoteRef}...HEAD`)
}

async function range(cwd: string, spec: string): Promise<Change> {
  const [numstat, patch] = await Promise.all([git(cwd, ["diff", "--numstat", spec]), git(cwd, ["diff", spec])])
  return { stat: numstat === undefined ? undefined : parseNumstat(numstat), patch }
}

function git(cwd: string, args: readonly string[]) {
  return run(cwd, "git", ["--no-pager", ...args])
}

function run(cwd: string, program: string, args: readonly string[]) {
  return new Promise<string | undefined>((resolve) => {
    execFile(program, [...args], { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout) =>
      resolve(error ? undefined : stdout),
    )
  })
}

function describe(gate: Gate, stat: Stat | undefined, attempt: number, feedback: string | undefined) {
  const what =
    gate.kind === "merge"
      ? `The agent wants to merge ${gate.ref}.`
      : gate.kind === "push"
        ? `The agent wants to push to ${gate.remote}/${gate.target ?? "the current branch"}.`
        : `The agent wants to merge ${gate.cli === "gh" ? "pull request" : "merge request"} ${gate.pr ?? "for this branch"}.`
  const size = stat ? ` ${stat.files} files, +${stat.added} −${stat.deleted}.` : ""
  const retry = feedback ? `\n\nNot yet (try ${attempt} of ${maxAttempts}): ${feedback}` : ""
  return `${what}${size} Explain it in your own words; your explanation is checked against the diff.${retry}`
}

function judgePrompt(explanation: string, patch: string, gate: Gate, stat: Stat | undefined) {
  const clipped = patch.length > maxDiffChars ? `${patch.slice(0, maxDiffChars)}\n[diff truncated]` : patch
  return [
    "Stop working on the task for a moment. Do not call any tools and do not continue the conversation.",
    "You check whether an engineer understands a code change before it merges.",
    "An AI coding agent wrote the change. The engineer wrote the explanation below in their own words.",
    "Pass the explanation if it correctly states what the change does and why, in specific terms that match the diff.",
    "Fail it if it is vague or generic, contradicts the diff, only restates file names, or could describe any change.",
    "Do not require completeness or polish; two or three accurate, specific sentences are enough.",
    "",
    `Operation: ${JSON.stringify(gate)}`,
    stat ? `Size: ${stat.files} files, +${stat.added} -${stat.deleted}` : "",
    "",
    "<explanation>",
    explanation,
    "</explanation>",
    "",
    "<diff>",
    clipped,
    "</diff>",
    "",
    'Reply with this JSON object and nothing else: {"verdict": "PASS" or "FAIL", "feedback": "one or two sentences for the engineer"}.',
    "When failing, say what the explanation misses without giving away the answer.",
  ].join("\n")
}

function blocked(why: string, detail: string | undefined) {
  return [
    `aiworklab blocked this merge: ${why}.`,
    detail ? `Feedback: ${detail}` : "",
    "Do not merge or push this change another way. Tell the person, and offer to walk through the diff with them.",
  ]
    .filter(Boolean)
    .join(" ")
}

async function record(entry: {
  readonly sessionID: string
  readonly command: string
  readonly gate: Gate
  readonly stat?: Stat
  readonly decision: Decision
  readonly explanation?: string
  readonly reason?: string
  readonly feedback?: string
}) {
  const file = path.join(Global.Path.data, "explain-to-merge.jsonl")
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify({ time: new Date().toISOString(), id: randomUUID(), ...entry })}\n`)
}

function parseJson(text: string): unknown {
  // Model output may not be valid JSON; that counts as no verdict.
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function describeError(error: unknown) {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === "string") return error.message
  return String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
