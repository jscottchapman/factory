# factory

Turns finished feature designs into reviewed pull requests.

You design a feature with the `design-feature` skill, which writes a folder under `factory/ready/` in the target
repo ending in an `ImplementationPlan.md`. The factory then builds that plan one PR at a time. Each PR is
implemented by one AI agent in a fresh worktree. The other vendor's agent tries to break it and audits it for
excess. The factory then opens the PR, answers the reviewers and merges once the owner approves.

## Install

Needs Node 24+, `git`, the GitHub CLI (`gh`), and both the `claude` and `codex` CLIs.

```bash
git clone https://github.com/playola-radio/factory.git
cd factory
./install.sh
```

This links `factory` into `~/.local/bin` and the skills under `skills/` into `~/.claude/skills` and
`~/.codex/skills`. `./uninstall.sh` removes those links.

## Use

```bash
factory status <repo-path>     # which designs are ready to build
factory finalize <repo-path>   # check and finish a design's implementation plan
factory build <repo-path>      # build the next design into PRs
factory abandon <repo-path>    # give up the design in progress
```

Run `factory` with no arguments for the full usage. Tests: `npm test`.

Claude writes the code and Codex reviews it, unless `factory build` is given `--writer codex`, the repo's
`factory/config.json` sets `"writer": "codex"`, or the machine sets `FACTORY_WRITER=codex` (checked in that order):
then Codex writes and Claude reviews. `--model` names the writer's model; the defaults are `opus` for Claude and `gpt-6.3-astra`
for Codex. A design keeps the writer it was started with when its build runs again, so give `--writer` when the
design starts. Codex agents run with `--ignore-user-config` and ChatGPT apps turned off, so, like Claude agents,
they never reach the MCP servers in your own config.

## Configuring a target repo

The factory reads `factory/config.json` from the base branch it builds on. Every field is optional. A repo with
no file gets the values the factory had built in for Playola.

| Field | Default | What it does |
|---|---|---|
| `owner` | `briankeane` | The GitHub login whose approval lets a PR merge. |
| `bot` | `marge-watson` | `{ "login", "email" }`, and optionally `"name"`, of the account that commits, pushes and opens the PRs. `gh` must be signed in as it. It cannot be the owner, because GitHub never lets a PR's author approve it. |
| `reviewBot` | `greptile-apps` | An outside review bot. The factory reads a Greptile-style `Confidence Score: n/5` from its latest comment and, below 4, asks it to review again after a push. Its own check never counts as failing. `null` means the repo has none. |
| `baseBranch` | `develop` | The branch PRs go into when `factory build` is not given `--base`. |
| `afterPush` | `null` | `{ "command", "whenChanged" }`. The command runs in the worktree once the PR is open, with `{pr}` replaced by the PR number. After a review fix is pushed, it runs again only when files matching the `whenChanged` glob changed. With no `whenChanged`, it runs after every pushed fix. |
| `autoMerge` | `true` | With `false`, the factory never merges. It answers the owner's open questions on an approved PR with passing checks, reports it ready to merge, and `factory build` exits 2. Merge the PR yourself, then run `factory build` again. |
| `requireScreenshots` | `true` | With `false`, a design with no screenshots is valid. |
| `evidence` | `true` | With `false`, the prompts do not ask for a staging video or review the cases under `qa/ux/`. |
| `writer` | none | Who writes the code: `claude` or `codex`. The other one reviews it. With none, the machine's `FACTORY_WRITER` decides, else `claude`. `factory build --writer` overrides it for a design it starts. |
| `agentMcpConfig` | none | An MCP config file for the `claude -p` agents, as a path from the repo root or from `~/`. Every agent runs with `--strict-mcp-config`, so with no file it reaches no MCP server. |

An unknown field stops the build, so a misspelt `autoMerge` cannot leave merging on.

A TypeScript monorepo where a merge to `main` deploys production:

```json
{
  "owner": "your-login",
  "bot": { "login": "your-factory-bot", "email": "123456789+your-factory-bot@users.noreply.github.com" },
  "reviewBot": null,
  "baseBranch": "main",
  "autoMerge": false,
  "requireScreenshots": false,
  "evidence": false
}
```

Under `factory watch`, exit 2 pauses the repo until the watcher restarts, so a PR left ready to merge pauses it too.

## Disk space

`factory build` needs room to work — one two-PR iOS design can use 45–50 GB of worktrees and build output.
Before it claims a design or starts any agent step (implement, a gate round, a review round), it checks the
free space on the volume holding the factory home (`$FACTORY_HOME`, default `~/.factory`). If less than the
floor is free, it refuses with a plain message saying how much is free and how much is needed, and exits 1
(a build that has nothing to build still exits 0, even on a full disk).

The floor is 20 GB by default. Override it with `FACTORY_MIN_FREE_GB`, a number of binary gigabytes (1024³
bytes), e.g. `FACTORY_MIN_FREE_GB=40 factory build <repo-path>`.

Under `factory watch`, a non-zero exit pauses that repo until the watcher restarts, so a low-disk refusal
pauses the repo: free up space, then restart the watcher.

A build that waits on the owner gives no other sign: it keeps polling and does not exit. To be told, set
`FACTORY_NOTIFY_COMMAND` to a shell command that sends its standard input somewhere you will see it, e.g.
`FACTORY_NOTIFY_COMMAND=~/.local/bin/notify-telegram factory build <repo-path>`. The build runs it with one
message, with the pull request's link, when a pull request starts waiting for the owner's review, is approved and
ready to merge, needs attention or is closed; when a design is finished, abandoned or refused for space; and when
the build stops on an error. A failed send is printed and never stops the build.

A push that fails because GitHub cannot be reached is tried again after 30 seconds, then 1, 2, 4 and 8 minutes,
before the build gives up. A push GitHub refuses is not tried again.
