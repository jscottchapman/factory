import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { NO_MCP_SERVERS } from '../lib/agents.ts'
import { DEFAULT_SETTINGS, parseRepoSettings, readRepoSettings } from '../lib/config.ts'

// Brian's playola-radio-ios factory/config.json, byte for byte.
const PLAYOLA_IOS = '{ "afterPush": { "command": "make ux-evidence-publish PR={pr}", "whenChanged": ".qa-artifacts/*/result.json" } }\n'

function repoWithConfig(text: string | null, files: Record<string, string> = {}): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-config-'))
  fs.mkdirSync(path.join(repo, 'factory'), { recursive: true })
  if (text !== null) fs.writeFileSync(path.join(repo, 'factory', 'config.json'), text)
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), content)
  return repo
}

test('a repo with no factory/config.json gets the settings the factory had built in', () => {
  const settings = readRepoSettings(repoWithConfig(null))
  assert.deepEqual(settings, DEFAULT_SETTINGS)
  assert.deepEqual([settings.owner, settings.bot.login, settings.reviewBot, settings.baseBranch], ['briankeane', 'marge-watson', 'greptile-apps', 'develop'])
  assert.deepEqual([settings.afterPush, settings.autoMerge, settings.requireScreenshots, settings.evidence, settings.agentMcpConfig], [null, true, true, true, NO_MCP_SERVERS])
})

test("the Playola iOS repo's config reads as its afterPush hook with every other setting as before", () => {
  assert.deepEqual(readRepoSettings(repoWithConfig(PLAYOLA_IOS)), {
    ...DEFAULT_SETTINGS,
    afterPush: { command: 'make ux-evidence-publish PR={pr}', whenChanged: '.qa-artifacts/*/result.json' },
  })
})

test('every field of a full config is read, with the agent MCP file found from the repo root', () => {
  const repo = repoWithConfig(JSON.stringify({
    owner: 'jscottchapman',
    bot: { login: 'dit-factory', email: 'factory@example.com' },
    reviewBot: null,
    baseBranch: 'main',
    afterPush: { command: 'echo {pr}' },
    autoMerge: false,
    requireScreenshots: false,
    evidence: false,
    ignoreChecks: ['Vercel'],
    writer: 'codex',
    agentMcpConfig: 'factory/agents-mcp.json',
  }))
  fs.writeFileSync(path.join(repo, 'factory', 'agents-mcp.json'), '{"mcpServers":{}}')
  assert.deepEqual(readRepoSettings(repo), {
    owner: 'jscottchapman',
    bot: { login: 'dit-factory', name: 'dit-factory', email: 'factory@example.com' },
    reviewBot: null,
    baseBranch: 'main',
    afterPush: { command: 'echo {pr}' },
    autoMerge: false,
    requireScreenshots: false,
    evidence: false,
    ignoreChecks: ['Vercel'],
    writer: 'codex',
    agentMcpConfig: path.join(repo, 'factory', 'agents-mcp.json'),
  })
})

test('an agent MCP file under ~/ is found in the home directory', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-config-home-'))
  fs.writeFileSync(path.join(home, 'mcp.json'), '{"mcpServers":{}}')
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(() => {
    process.env.HOME = previous
  })
  assert.equal(parseRepoSettings('{"agentMcpConfig": "~/mcp.json"}', '/nowhere').agentMcpConfig, path.join(home, 'mcp.json'))
})

test('a misspelt or mistyped field is refused, so merging is never left on by mistake', () => {
  const refuses = (text: string, message: RegExp) => assert.throws(() => parseRepoSettings(text, '/repo'), message)
  refuses('{"automerge": false}', /unknown field "automerge"/)
  refuses('{"autoMerge": "false"}', /autoMerge must be true or false, not "false"/)
  refuses('{"bot": {"login": "dit-factory"}}', /bot\.email must be a non-empty string/)
  refuses('{"bot": {"login": "a", "email": "b", "token": "c"}}', /unknown field "bot\.token"/)
  refuses('{"afterPush": "make publish"}', /afterPush must be null or an object/)
  refuses('{"reviewBot": ""}', /reviewBot must be a non-empty string/)
  refuses('{"ignoreChecks": "Vercel"}', /ignoreChecks must be a list of check names, not "Vercel"/)
  refuses('{"ignoreChecks": ["Vercel", ""]}', /ignoreChecks\[1\] must be a non-empty string/)
  refuses('["owner"]', /must be a JSON object/)
  refuses('{"owner": ', /is not valid JSON/)
})

test('the owner and the bot must be two accounts, since GitHub never lets a PR author approve it', () => {
  assert.throws(() => parseRepoSettings('{"owner": "dit", "bot": {"login": "dit", "email": "e"}}', '/repo'), /dit as both owner and bot/)
})

test('an agent MCP file that does not exist is refused', () => {
  assert.throws(() => readRepoSettings(repoWithConfig('{"agentMcpConfig": "missing.json"}')), /agentMcpConfig names a file that does not exist/)
})

test('a writer other than claude or codex is refused', () => {
  assert.throws(() => readRepoSettings(repoWithConfig('{ "writer": "gemini" }')), /writer must be "claude" or "codex"/)
})
