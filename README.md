<a href="https://aiworklab.com">
  <img src=".github/aiworklab/cli-card.png" alt="aiworklab CLI. Explain it. Then merge it. A coding agent for your terminal: before it merges a significant change, you explain it in your own words and your model checks you against the diff. curl -fsSL https://aiworklab.com/install | bash" width="100%">
</a>

<p align="center">
  <a href="https://aiworklab.com"><b>aiworklab.com</b></a> &nbsp;·&nbsp;
  <a href="#install">Install</a> &nbsp;·&nbsp;
  <a href="#explain-to-merge">Explain-to-merge</a> &nbsp;·&nbsp;
  <a href="#models">Models</a> &nbsp;·&nbsp;
  <a href="#build-from-source">Build from source</a> &nbsp;·&nbsp;
  <a href="https://github.com/ai-worklab/aiworklab/releases">Releases</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-141414?style=flat-square"></a>
  <a href="https://github.com/ai-worklab/aiworklab/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/ai-worklab/aiworklab?style=flat-square&label=release&color=E8A33D&labelColor=141414"></a>
  <a href="https://github.com/anomalyco/opencode"><img alt="Built on OpenCode" src="https://img.shields.io/badge/built%20on-OpenCode-F2EDE2?style=flat-square&labelColor=141414"></a>
</p>

**aiworklab** is an open-source AI coding agent for your terminal, from [AI Work Lab](https://aiworklab.com). It does everything you expect from a coding agent: it reads your code, edits files, runs commands and works with the model you choose. It adds one thing: **before the agent merges a significant change, you explain that change in your own words.** Coding agents make engineers faster; aiworklab is built to keep them sharp too.

## Install

One command, on macOS, Linux or Windows (Git Bash):

```sh
curl -fsSL https://aiworklab.com/install | bash
```

`aiworklab.com/install` serves the [`install`](install) script from this repository. To fetch it from GitHub directly:

```sh
curl -fsSL https://raw.githubusercontent.com/ai-worklab/aiworklab/main/install | bash
```

The installer picks the right build for your machine, checks it against the release's SHA-256 checksums, puts it in `~/.aiworklab/bin`, and links it into a folder already on your `PATH` so it works in the same terminal. Then, in any project:

```sh
cd your-project
aiworklab
```

On first launch, aiworklab asks you to sign in with an account you already have (ChatGPT, Claude or GitHub Copilot) or an API key. Your prompts go straight to that provider; AI Work Lab never sees them and never charges for tokens. See [Models](#models).

| | |
| --- | --- |
| **Update** | `aiworklab upgrade` (aiworklab also checks for new releases on its own) |
| **A specific version** | `curl -fsSL https://aiworklab.com/install \| bash -s -- --version 2.5.1-awl.2` |
| **Uninstall** | `curl -fsSL https://aiworklab.com/install \| bash -s -- --uninstall` |
| **Where things live** | Binary in `~/.aiworklab/bin`; sessions and settings in `~/.local/share/aiworklab` and `~/.config/aiworklab` |

aiworklab keeps its own folders and its own background-service port, so it runs side by side with an OpenCode install without sharing state.

---

## Explain-to-merge

When the agent is about to merge agent-written work into a protected branch, aiworklab stops and asks you to explain the change first.

1. **It notices the merge.** Before any shell command runs, aiworklab checks for `git merge` into a protected branch, `git push` to one, `gh pr merge` or `glab mr merge`.
2. **It skips small changes.** Under 30 changed lines (lockfiles don't count), the merge goes through untouched. One beat of friction where it teaches, none where it doesn't.
3. **You explain it.** A form opens in the session: *in 2 to 3 sentences, what does this change do and why?* You type the answer yourself, in your own words.
4. **Your model checks you.** The explanation and the diff go to the model you already use. If the explanation is specific and matches the diff, the merge runs. If not, you get feedback on what it misses, without the answer, and up to three tries. If the model can't be reached, your explanation is still required and logged, marked as not graded.
5. **Or force it, on the record.** You can choose to force-merge without explaining. You give a reason, and it is logged.

Every decision (pass, fail, not graded, force, cancel) is appended to `explain-to-merge.jsonl` in aiworklab's data folder (`~/.local/share/aiworklab` on Linux). A change you have already explained isn't asked about again.

| Setting | Default | |
| --- | --- | --- |
| `AIWORKLAB_EXPLAIN_TO_MERGE` | on | `off` turns the gate off |
| `AIWORKLAB_EXPLAIN_MIN_LINES` | `30` | Smallest change, in added plus deleted lines, that is gated |
| `AIWORKLAB_PROTECTED_BRANCHES` | `main,master,trunk,production` | Branches that `git merge` and `git push` are gated for |

The gate lives in the agent, so it covers merges the agent makes. To require an explanation for every pull request, whoever opens it, add a required status check on GitHub as well.

The code is in [`packages/core/src/plugin/aiworklab/explain-to-merge.ts`](packages/core/src/plugin/aiworklab/explain-to-merge.ts).

---

## Models

Bring your own model. The first time you start aiworklab, it offers:

| | |
| --- | --- |
| **Sign in with ChatGPT** | Your ChatGPT plan |
| **Sign in with Claude** | Your Claude plan, through [Claude Code](https://code.claude.com/docs/en/setup) on your computer |
| **Sign in with GitHub Copilot** | Your Copilot plan |
| **Use an API key** | Anthropic, OpenAI, Google, OpenRouter, Amazon Bedrock, Azure and many more, plus local models through Ollama, LM Studio, vLLM or any OpenAI-compatible server |

Sign in or add another provider at any time with `/connect` inside aiworklab, or from the terminal:

```sh
aiworklab auth login
```

An API key in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` and so on) is picked up without signing in. Prompts go from your machine to your provider; AI Work Lab never sees them and never charges for tokens.

Project configuration uses the same files as OpenCode (`opencode.json` and the `.opencode/` folder), so an existing OpenCode setup works as it is.

---

## Build from source

You need [Bun](https://bun.sh) 1.4.4.

```sh
git clone https://github.com/ai-worklab/aiworklab.git
cd aiworklab
bun install
cd packages/cli
bun run build --single              # builds dist/cli-<os>-<arch>/bin/aiworklab for this machine
../../install --binary dist/cli-linux-x64/bin/aiworklab   # optional: install what you built
```

Releases are built by [GitHub Actions](.github/workflows/aiworklab-release.yml) for every platform when a `v*` tag is pushed, and published with checksums on the [releases page](https://github.com/ai-worklab/aiworklab/releases).

### Staying close to OpenCode

aiworklab is a small, deliberate fork. Changes to upstream files are kept short and marked with an `aiworklab:` comment, so new OpenCode releases merge cleanly:

```sh
script/aiworklab/sync-upstream.sh
```

---

## Contact

| | |
| --- | --- |
| Website | [aiworklab.com](https://aiworklab.com) |
| Bugs and requests | [GitHub issues](https://github.com/ai-worklab/aiworklab/issues) |
| Everything else | [aiworklab.com](https://aiworklab.com) |

---

<sub>aiworklab is free software under the MIT License. It is a fork of [OpenCode](https://github.com/anomalyco/opencode) (MIT), whose authors keep their copyright; see [LICENSE](LICENSE) and [NOTICE](NOTICE). aiworklab is not affiliated with or endorsed by Anomaly or the OpenCode project.</sub>
