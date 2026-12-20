import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_MODEL, OTHER_VENDOR, runAgent } from './agents.ts'
import type { RepoSettings } from './config.ts'
import { readDesign } from './design.ts'
import { reasonsNotBuildable } from './readiness.ts'
import type { FixWave, Implementation, PullRequest, ReviewWave } from './store.ts'
import type { AgentChoice, Vendor } from './types.ts'

export interface BreakFinding {
  severity: 'P0' | 'P1' | 'P2' | 'P3'
  where: string
  problem: string
}

export interface ExcessFinding {
  where: string
  delete: string
  breaks: string
}

// One unresolved review thread that is waiting on the author, or one top-level comment from the owner.
export interface ReviewItem {
  id: string
  kind: 'thread' | 'comment'
  // The GitHub comment a reaction goes on.
  latest: string
  fromOwner: boolean
  where?: string
  text: string
}

export interface PullRequestState {
  state: 'open' | 'merged' | 'closed'
  head: string
  approved: boolean
  conflicts: boolean
  checks: 'pending' | 'passed' | 'failed'
  failedChecks: string[]
  greptileScore: number | null
  items: ReviewItem[]
}

export interface Workshop {
  // What the target repo's factory/config.json says, read from the base branch the build uses.
  readonly settings: RepoSettings
  // The vendor whose agents review the code: always the other vendor than the one writing it.
  readonly reviewerVendor: Vendor
  prepareWorktree(base: string, branch: string): string
  mergeBase(worktree: string, base: string): 'merged' | 'conflicts'
  implement(worktree: string, prompt: string, step: string): Promise<Implementation>
  breakIt(worktree: string, prompt: string, step: string): Promise<{ findings: BreakFinding[] }>
  auditExcess(worktree: string, prompt: string, step: string): Promise<{ findings: ExcessFinding[] }>
  fix(worktree: string, prompt: string, step: string): Promise<FixWave>
  head(worktree: string): string
  linesChanged(worktree: string, since: string): { added: number; deleted: number }
  commitMessages(worktree: string, base: string): string[]
  uncommittedFiles(worktree: string): string[]
  // Moves the design to factory/done in one commit; false when it is already there.
  markDesignBuilt(worktree: string, design: string): boolean
  openPullRequest(worktree: string, branch: string, base: string, title: string, body: string): PullRequest
  // Changes whenever the repo's afterPush command should run again: when its whenChanged files change, else on
  // every new commit.
  evidenceStamp(worktree: string): string
  // Runs the repo's afterPush command, if it has one.
  publishEvidence(worktree: string, number: number): void
  pullRequestState(number: number): PullRequestState
  answerReview(worktree: string, prompt: string, step: string): Promise<ReviewWave>
  push(worktree: string, branch: string): void
  // Marks a comment as seen with an eyes reaction.
  acknowledge(item: ReviewItem): void
  reply(number: number, item: ReviewItem, body: string, resolve: boolean): void
  requestReview(number: number): void
  merge(number: number, head: string): void
  wait(): Promise<void>
}

export function planIsIntact(worktree: string, design: string): boolean {
  try {
    return reasonsNotBuildable(worktree, readDesign(worktree, design.slice(0, 3))).length === 0
  } catch {
    return false
  }
}

export function branchProblems(workshop: Workshop, worktree: string, base: string, design: string): string[] {
  const commits = workshop.commitMessages(worktree, base)
  const uncommitted = workshop.uncommittedFiles(worktree)
  return [
    ...(commits.length === 0 ? ['No commits were made.'] : []),
    ...(commits.some((message) => /co-authored-by/i.test(message)) ? ['A commit message has a Co-Authored-By line.'] : []),
    ...(uncommitted.length > 0 ? [`Uncommitted changes: ${uncommitted.join(', ')}`] : []),
    ...(planIsIntact(worktree, design) ? [] : ['The design folder or its plan was changed.']),
  ]
}

const IMPLEMENT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const REVIEW_TIMEOUT_MS = 20 * 60 * 1000
const schema = (name: string) => path.join(import.meta.dirname, '..', 'schemas', `${name}.json`)

const POLL_MS = 2 * 60 * 1000

// What git prints when it could not reach GitHub at all, as opposed to GitHub refusing the push.
const UNREACHABLE = /Could not resolve host|Failed to connect to|Couldn't connect to server|Connection timed out|Connection refused|Connection reset|Operation timed out|Network is unreachable|SSL_ERROR|SSL_connect|unexpected disconnect|early EOF|RPC failed|remote end hung up|returned error: 5\d\d/i

// The waits between tries when GitHub cannot be reached: about 15 minutes in all before the build gives up.
export const PUSH_RETRY_DELAYS_MS = [30, 60, 120, 240, 480].map((seconds) => seconds * 1000)

const sleepSync = (ms: number) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// Runs attempt, and runs it again after each delay for as long as it fails because GitHub could not be reached.
// Any other failure, such as a rejected push, is thrown at once.
export function retryWhileUnreachable<T>(attempt: () => T, delays: number[], sleep: (ms: number) => void = sleepSync, warn: (message: string) => void = console.error): T {
  for (let tries = 0; ; tries++) {
    try {
      return attempt()
    } catch (error) {
      const text = `${(error as { stderr?: unknown }).stderr ?? ''}\n${(error as Error).message}`
      if (tries >= delays.length || !UNREACHABLE.test(text)) throw error
      warn(`factory: GitHub could not be reached, so the push will be tried again in ${delays[tries] / 1000} seconds.`)
      sleep(delays[tries])
    }
  }
}

function authorToken(login: string): string {
  try {
    return execFileSync('gh', ['auth', 'token', '--user', login], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new Error(`gh is not signed in as ${login}. Run: gh auth login, sign in as ${login}, then gh auth switch to go back to your own account.`)
  }
}

const STATE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  state headRefOid mergeable
  reviews(last:100){nodes{id databaseId author{login} state body commit{oid}}}
  comments(last:100){nodes{id databaseId author{login} body}}
  reviewThreads(first:100){nodes{id isResolved path line comments(first:50){nodes{id author{login} body}}}}
  commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{... on CheckRun{name status conclusion} ... on StatusContext{context state}}}}}}}
}}}`

// A factory-owned checkout of the base branch as GitHub has it, so picking the next design never depends on the owner's checkout.
export function baseView(repo: string, worktreesDir: string, base: string): string {
  const view = path.join(worktreesDir, 'base')
  git(repo, 'fetch', 'origin', base)
  if (fs.existsSync(view)) git(view, 'checkout', '--detach', `origin/${base}`)
  else git(repo, 'worktree', 'add', '--detach', view, `origin/${base}`)
  return view
}

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

export function realWorkshop(repo: string, repoId: string, worktreesDir: string, runDir: string, writerChoice: AgentChoice, settings: RepoSettings): Workshop {
  const { bot, reviewBot, afterPush } = settings
  const reviewerVendor = OTHER_VENDOR[writerChoice.vendor]
  // The name a review bot goes by in its checks and mentions: greptile-apps is @greptile.
  const reviewBotName = reviewBot?.split(/[-[]/)[0].toLowerCase()
  const AUTHOR_ENV = { GIT_AUTHOR_NAME: bot.name, GIT_AUTHOR_EMAIL: bot.email, GIT_COMMITTER_NAME: bot.name, GIT_COMMITTER_EMAIL: bot.email }
  const asAuthor = (cwd: string) => ({ cwd, encoding: 'utf8' as const, env: { ...process.env, GH_TOKEN: authorToken(bot.login) } })
  const gh = (...args: string[]) => execFileSync('gh', args, asAuthor(process.cwd())).trim()
  const writer = (schemaName: string, cwd: string, prompt: string, step: string) =>
    runAgent({ ...writerChoice, prompt, schemaFile: schema(schemaName), cwd, runDir, step, canWrite: true, timeoutMs: IMPLEMENT_TIMEOUT_MS, env: AUTHOR_ENV, mcpConfig: settings.agentMcpConfig })
  const reviewer = (schemaName: string, cwd: string, prompt: string, step: string) =>
    runAgent({ vendor: reviewerVendor, model: DEFAULT_MODEL[reviewerVendor], prompt, schemaFile: schema(schemaName), cwd, runDir, step, timeoutMs: REVIEW_TIMEOUT_MS })
  return {
    settings,
    reviewerVendor,
    prepareWorktree(base, branch) {
      const worktree = path.join(worktreesDir, branch.replaceAll('/', '__'))
      if (fs.existsSync(worktree)) return worktree
      git(repo, 'fetch', 'origin', base)
      fs.mkdirSync(worktreesDir, { recursive: true })
      git(repo, 'worktree', 'add', '-b', branch, worktree, `origin/${base}`)
      return worktree
    },
    mergeBase(worktree, base) {
      git(worktree, 'fetch', 'origin', base)
      try {
        git(worktree, 'merge', '--no-edit', `origin/${base}`)
        return 'merged'
      } catch {
        if (git(worktree, 'diff', '--name-only', '--diff-filter=U') === '') throw new Error(`Could not merge origin/${base} into ${worktree}`)
        return 'conflicts'
      }
    },
    implement: (worktree, prompt, step) => writer('implementation', worktree, prompt, step) as Promise<Implementation>,
    breakIt: (worktree, prompt, step) => reviewer('gate-break', worktree, prompt, step) as Promise<{ findings: BreakFinding[] }>,
    auditExcess: (worktree, prompt, step) => reviewer('gate-excess', worktree, prompt, step) as Promise<{ findings: ExcessFinding[] }>,
    fix: (worktree, prompt, step) => writer('gate-fix', worktree, prompt, step) as Promise<FixWave>,
    head: (worktree) => git(worktree, 'rev-parse', 'HEAD'),
    linesChanged(worktree, since) {
      const rows = git(worktree, 'diff', '--numstat', `${since}..HEAD`).split('\n').filter(Boolean).map((row) => row.split('\t'))
      const sum = (column: number) => rows.reduce((total, row) => total + (Number(row[column]) || 0), 0)
      return { added: sum(0), deleted: sum(1) }
    },
    commitMessages: (worktree, base) => git(worktree, 'log', '--format=%B%x00', `origin/${base}..HEAD`).split('\0').map((message) => message.trim()).filter(Boolean),
    uncommittedFiles: (worktree) => git(worktree, 'status', '--porcelain').split('\n').filter(Boolean),
    markDesignBuilt(worktree, design) {
      if (!fs.existsSync(path.join(worktree, 'factory', 'ready', design))) return false
      fs.mkdirSync(path.join(worktree, 'factory', 'done'), { recursive: true })
      git(worktree, 'mv', `factory/ready/${design}`, `factory/done/${design}`)
      execFileSync('git', ['-C', worktree, 'commit', '-m', `chore: mark design ${design} as built`], { env: { ...process.env, ...AUTHOR_ENV } })
      return true
    },
    openPullRequest(worktree, branch, base, title, body) {
      const options = asAuthor(worktree)
      const gh = (...args: string[]) => execFileSync('gh', args, options).trim()
      this.push(worktree, branch)
      const existing = JSON.parse(gh('pr', 'list', '-R', repoId, '--head', branch, '--state', 'open', '--json', 'number,url'))[0] as PullRequest | undefined
      const url = existing?.url ?? gh('pr', 'create', '-R', repoId, '--head', branch, '--base', base, '--title', title, '--body', body)
      const pullRequest = { number: Number(url.split('/').pop()), url }
      this.publishEvidence(worktree, pullRequest.number)
      return pullRequest
    },
    evidenceStamp(worktree) {
      if (!afterPush) return ''
      if (!afterPush.whenChanged) return git(worktree, 'rev-parse', 'HEAD')
      return fs.globSync(afterPush.whenChanged, { cwd: worktree }).sort().map((file) => fs.readFileSync(path.join(worktree, file), 'utf8')).join('\n')
    },
    publishEvidence(worktree, number) {
      if (afterPush) execFileSync('sh', ['-c', afterPush.command.replaceAll('{pr}', String(number))], asAuthor(worktree))
    },
    push(worktree, branch) {
      retryWhileUnreachable(
        () => execFileSync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', `https://github.com/${repoId}.git`, branch], asAuthor(worktree)),
        PUSH_RETRY_DELAYS_MS,
      )
    },
    pullRequestState(number) {
      const [owner, name] = repoId.split('/')
      const pr = JSON.parse(gh('api', 'graphql', '-f', `query=${STATE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`)).data.repository.pullRequest
      const checks: { name?: string; context?: string; status?: string; conclusion?: string; state?: string }[] = (pr.commits.nodes[0].commit.statusCheckRollup?.contexts.nodes ?? [])
        .filter((check: { name?: string; context?: string }) => !settings.ignoreChecks.includes(check.name ?? check.context ?? ''))
      const pending = checks.some((check) => (check.status ?? 'COMPLETED') !== 'COMPLETED' || ['PENDING', 'EXPECTED'].includes(check.state ?? ''))
      const failedChecks = checks
        .filter((check) => ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'ERROR', 'STARTUP_FAILURE', 'STALE'].includes(check.conclusion ?? check.state ?? ''))
        .map((check) => check.name ?? check.context ?? 'a check')
        .filter((check) => !reviewBotName || !check.toLowerCase().includes(reviewBotName))
      const login = (node: { author: { login: string } | null }) => node.author?.login ?? ''
      const verdict = pr.reviews.nodes.filter((review: any) => login(review) === settings.owner && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)).at(-1)
      const greptile = reviewBot && pr.comments.nodes.filter((comment: any) => login(comment) === reviewBot).at(-1)
      const threads: ReviewItem[] = pr.reviewThreads.nodes
        .filter((thread: any) => !thread.isResolved && login(thread.comments.nodes.at(-1)) !== bot.login)
        .map((thread: any) => ({
          id: thread.id,
          kind: 'thread',
          latest: thread.comments.nodes.at(-1).id,
          fromOwner: thread.comments.nodes.some((comment: any) => login(comment) === settings.owner),
          where: `${thread.path}${thread.line ? `:${thread.line}` : ''}`,
          text: thread.comments.nodes.map((comment: any) => `${login(comment)}: ${comment.body}`).join('\n\n'),
        }))
      const comments: ReviewItem[] = [...pr.comments.nodes, ...pr.reviews.nodes]
        .filter((comment: any) => login(comment) === settings.owner && comment.body.trim() !== '')
        .map((comment: any) => ({ id: comment.id, kind: 'comment', latest: comment.id, fromOwner: true, text: comment.body }))
      return {
        state: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open',
        head: pr.headRefOid,
        approved: verdict?.state === 'APPROVED' && verdict.commit?.oid === pr.headRefOid,
        conflicts: pr.mergeable === 'CONFLICTING',
        checks: pending ? 'pending' : failedChecks.length > 0 ? 'failed' : 'passed',
        failedChecks,
        greptileScore: greptile ? Number(/Confidence Score: (\d)\/5/.exec(greptile.body)?.[1] ?? NaN) : null,
        items: [...threads, ...comments],
      }
    },
    answerReview: (worktree, prompt, step) => writer('review-fix', worktree, prompt, step) as Promise<ReviewWave>,
    acknowledge: (item) => void gh('api', 'graphql', '-f', 'query=mutation($subject:ID!){addReaction(input:{subjectId:$subject,content:EYES}){reaction{id}}}', '-f', `subject=${item.latest}`),
    reply(number, item, body, resolve) {
      if (item.kind === 'comment') {
        gh('pr', 'comment', String(number), '-R', repoId, '--body', `> ${item.text.split('\n')[0]}\n\n${body}`)
        return
      }
      gh('api', 'graphql', '-f', 'query=mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}', '-f', `thread=${item.id}`, '-f', `body=${body}`)
      if (resolve) gh('api', 'graphql', '-f', 'query=mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id}}}', '-f', `thread=${item.id}`)
    },
    requestReview: (number) => void gh('pr', 'comment', String(number), '-R', repoId, '--body', `@${reviewBotName} review this`),
    merge: (number, head) => void gh('pr', 'merge', String(number), '-R', repoId, '--merge', '--match-head-commit', head),
    wait: () => new Promise((resolve) => setTimeout(resolve, POLL_MS)),
  }
}
