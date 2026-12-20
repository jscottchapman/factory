import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { NO_MCP_SERVERS } from './agents.ts'
import type { Vendor } from './types.ts'

// How the factory works on one target repo, from that repo's factory/config.json. Every field is optional; the
// defaults are the values the factory had built in before the file existed, so a Playola repo needs none of them.
export interface RepoSettings {
  // The only account whose approval lets a PR merge.
  owner: string
  // The account that authors the factory's commits and opens its PRs, so the owner can review and approve them.
  bot: { login: string; name: string; email: string }
  // An outside review bot whose low score gets it asked to review again after a push; null when there is none.
  reviewBot: string | null
  // The branch PRs go into when `factory build` is not given --base.
  baseBranch: string
  // Run in the worktree once the PR is opened and again after a push; {pr} becomes the PR number. With
  // whenChanged (a glob), a push runs it only when the files matching the glob changed.
  afterPush: { command: string; whenChanged?: string } | null
  // false: an approved PR with passing checks is left for a person to merge, and the build stops there.
  autoMerge: boolean
  // false: a design may have no screenshots (work with no screen).
  requireScreenshots: boolean
  // false: the prompts neither ask for staging video evidence nor review the cases under qa/ux/.
  evidence: boolean
  // Checks the factory never counts, by their exact name on the PR, for a check the bot's commits can never pass:
  // Vercel refuses to deploy a commit whose author is not on the Vercel team, so its check stays red on every
  // factory PR until the bot joins that team.
  ignoreChecks: string[]
  // Who writes the code when `factory build` is not given --writer. The other vendor reviews it. null: this
  // machine's FACTORY_WRITER, else claude.
  writer: Vendor | null
  // The MCP servers a `claude -p` agent may use. None by default, so an unattended agent never reaches the
  // servers in the owner's own Claude config.
  agentMcpConfig: string
}

export const CONFIG_FILE = path.join('factory', 'config.json')

export const DEFAULT_SETTINGS: RepoSettings = {
  owner: 'briankeane',
  bot: { login: 'marge-watson', name: 'Marge', email: '263082108+marge-watson@users.noreply.github.com' },
  reviewBot: 'greptile-apps',
  baseBranch: 'develop',
  afterPush: null,
  autoMerge: true,
  requireScreenshots: true,
  evidence: true,
  ignoreChecks: [],
  writer: null,
  agentMcpConfig: NO_MCP_SERVERS,
}

// Reads factory/config.json from `repo`, a checkout of the branch being built, or the defaults when it has none.
export function readRepoSettings(repo: string): RepoSettings {
  const file = path.join(repo, CONFIG_FILE)
  return fs.existsSync(file) ? parseRepoSettings(fs.readFileSync(file, 'utf8'), repo) : DEFAULT_SETTINGS
}

const fail = (why: string): never => {
  throw new Error(`${CONFIG_FILE} ${why}`)
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const string = (key: string, value: unknown): string => (typeof value === 'string' && value !== '' ? value : fail(`${key} must be a non-empty string, not ${JSON.stringify(value)}.`))
const flag = (key: string, value: unknown): boolean => (typeof value === 'boolean' ? value : fail(`${key} must be true or false, not ${JSON.stringify(value)}.`))
// An unknown field is refused, so a misspelt "automerge" can never leave merging on by default.
function onlyKeys(object: Record<string, unknown>, allowed: string[], within = ''): void {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(`has an unknown field "${within}${key}"; allowed fields are ${allowed.join(', ')}.`)
}

export function parseRepoSettings(text: string, repo: string): RepoSettings {
  let config: unknown
  try {
    config = JSON.parse(text)
  } catch (error) {
    fail(`is not valid JSON: ${(error as Error).message}`)
  }
  if (!isObject(config)) return fail('must be a JSON object.')
  onlyKeys(config, Object.keys(DEFAULT_SETTINGS))
  const settings = { ...DEFAULT_SETTINGS }
  if ('owner' in config) settings.owner = string('owner', config.owner)
  if ('bot' in config) {
    const bot = isObject(config.bot) ? config.bot : fail('bot must be an object with "login" and "email".')
    onlyKeys(bot, ['login', 'name', 'email'], 'bot.')
    const login = string('bot.login', bot.login)
    settings.bot = { login, name: 'name' in bot ? string('bot.name', bot.name) : login, email: string('bot.email', bot.email) }
  }
  if ('reviewBot' in config) settings.reviewBot = config.reviewBot === null ? null : string('reviewBot', config.reviewBot)
  if ('baseBranch' in config) settings.baseBranch = string('baseBranch', config.baseBranch)
  if ('afterPush' in config && config.afterPush === null) settings.afterPush = null
  else if ('afterPush' in config) {
    const hook = isObject(config.afterPush) ? config.afterPush : fail('afterPush must be null or an object with "command" and, optionally, "whenChanged".')
    onlyKeys(hook, ['command', 'whenChanged'], 'afterPush.')
    settings.afterPush = { command: string('afterPush.command', hook.command), ...('whenChanged' in hook && { whenChanged: string('afterPush.whenChanged', hook.whenChanged) }) }
  }
  for (const key of ['autoMerge', 'requireScreenshots', 'evidence'] as const) if (key in config) settings[key] = flag(key, config[key])
  if ('ignoreChecks' in config) {
    const names = Array.isArray(config.ignoreChecks) ? config.ignoreChecks : fail(`ignoreChecks must be a list of check names, not ${JSON.stringify(config.ignoreChecks)}.`)
    settings.ignoreChecks = names.map((name, index) => string(`ignoreChecks[${index}]`, name))
  }
  if ('writer' in config) settings.writer = config.writer === 'claude' || config.writer === 'codex' ? config.writer : fail(`writer must be "claude" or "codex", not ${JSON.stringify(config.writer)}.`)
  if ('agentMcpConfig' in config) {
    const file = string('agentMcpConfig', config.agentMcpConfig)
    settings.agentMcpConfig = file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : path.resolve(repo, file)
    if (!fs.existsSync(settings.agentMcpConfig)) fail(`agentMcpConfig names a file that does not exist: ${settings.agentMcpConfig}`)
  }
  if (settings.owner === settings.bot.login) fail(`names ${settings.owner} as both owner and bot; GitHub never lets a PR's author approve it.`)
  return settings
}
