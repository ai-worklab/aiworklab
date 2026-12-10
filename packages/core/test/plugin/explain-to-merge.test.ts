import { describe, expect, test } from "bun:test"
import { ExplainToMerge } from "../../src/plugin/aiworklab/explain-to-merge"

describe("aiworklab explain-to-merge", () => {
  describe("detect", () => {
    test.each([
      ["git merge feature/login", { kind: "merge", ref: "feature/login" }],
      ['git merge --no-ff -m "Merge the login work" feature/login', { kind: "merge", ref: "feature/login" }],
      ["git -C ../app merge dev", { kind: "merge", ref: "dev" }],
      ["cd app && git merge dev", { kind: "merge", ref: "dev" }],
      ["GIT_EDITOR=true git merge dev", { kind: "merge", ref: "dev" }],
      ["git push origin main", { kind: "push", remote: "origin", target: "main" }],
      ["git push origin HEAD:refs/heads/main", { kind: "push", remote: "origin", target: "main" }],
      ["git push --force-with-lease origin +feature:main", { kind: "push", remote: "origin", target: "main" }],
      ["git push", { kind: "push", remote: "origin" }],
      ["git push upstream", { kind: "push", remote: "upstream" }],
      ["gh pr merge 42 --squash --delete-branch", { kind: "pr", cli: "gh", pr: "42" }],
      ['gh pr merge --squash --subject "Add login"', { kind: "pr", cli: "gh" }],
      ["glab mr merge 7", { kind: "pr", cli: "glab", pr: "7" }],
    ] as const)("gates %s", (command, expected) => {
      expect(ExplainToMerge.detect(command)).toEqual(expected)
    })

    test.each([
      "git merge --abort",
      "git merge --continue",
      "git push --tags",
      "git push origin --delete old-branch",
      "git push --dry-run origin main",
      "git log --merges",
      "gh pr view 42",
      "echo 'git merge feature/login'",
      "grep -r 'git push' docs",
    ])("ignores %s", (command) => {
      expect(ExplainToMerge.detect(command)).toBeUndefined()
    })

    test("finds the merge in a later command of a chain", () => {
      expect(ExplainToMerge.detect("git fetch origin; git checkout main || true\ngit merge origin/feature")).toEqual({
        kind: "merge",
        ref: "origin/feature",
      })
    })
  })

  test("segments split on operators and keep quoted words whole", () => {
    expect(ExplainToMerge.segments(`git commit -m "a; b" && git push | tee log`)).toEqual([
      ["git", "commit", "-m", "a; b"],
      ["git", "push"],
      ["tee", "log"],
    ])
  })

  test("numstat ignores lockfiles and counts binary files without lines", () => {
    expect(ExplainToMerge.parseNumstat("10\t2\tsrc/a.ts\n100\t50\tbun.lock\n-\t-\tassets/logo.png\n")).toEqual({
      files: 2,
      added: 10,
      deleted: 2,
    })
  })

  test("patch stats skip the file header lines", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1",
      "+const a = 2",
      "+const b = 3",
    ].join("\n")
    expect(ExplainToMerge.statOfPatch(patch)).toEqual({ files: 1, added: 2, deleted: 1 })
  })

  test("verdicts are read from fenced or bare JSON", () => {
    expect(ExplainToMerge.parseVerdict('```json\n{"verdict": "PASS", "feedback": "Accurate."}\n```')).toEqual({
      pass: true,
      feedback: "Accurate.",
    })
    expect(ExplainToMerge.parseVerdict('{"verdict":"fail","feedback":"Too vague."}')).toEqual({
      pass: false,
      feedback: "Too vague.",
    })
    expect(ExplainToMerge.parseVerdict("I think it passes")).toBeUndefined()
    expect(ExplainToMerge.parseVerdict("")).toBeUndefined()
  })

  test("verdicts fall back to a leading PASS or FAIL word", () => {
    expect(ExplainToMerge.parseVerdict("PASS — it names the helper and the backoff.")).toEqual({
      pass: true,
      feedback: "it names the helper and the backoff.",
    })
    expect(ExplainToMerge.parseVerdict("**FAIL**: it does not say why the export was added.")).toEqual({
      pass: false,
      feedback: "it does not say why the export was added.",
    })
    expect(ExplainToMerge.parseVerdict('{"verdict": PASS}')).toEqual({ pass: true, feedback: "}" })
  })
})
