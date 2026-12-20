import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { chooseWriter, CODEX_ISOLATION, machineWriter, NO_MCP_SERVERS, runAgent } from '../lib/agents.ts'
import { DEFAULT_SETTINGS } from '../lib/config.ts'
import { realWorkshop } from '../lib/workshop.ts'

const SCHEMA = path.resolve(import.meta.dirname, '..', 'schemas', 'review.json')

// A `claude` on PATH that records its arguments and returns a structured result, so no real agent runs.
function fakeClaude(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claude-'))
  const argsFile = path.join(dir, 'args')
  fs.writeFileSync(path.join(dir, 'claude'), [
    '#!/bin/sh',
    'cat > /dev/null',
    `printf '%s\\0' "$@" > '${argsFile}'`,
    `echo '{"type":"result","is_error":false,"structured_output":{"status":"done","summary":"","checks":[],"blockers":[]}}'`,
    '',
  ].join('\n'))
  fs.chmodSync(path.join(dir, 'claude'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous}`
  t.after(() => {
    process.env.PATH = previous
  })
  const args = () => fs.readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
  // The value after --mcp-config, checked to be followed by another flag: the option takes several values, so a
  // bare argument after it would be read as one more MCP config.
  const mcpConfig = () => {
    const all = args()
    const at = all.indexOf('--mcp-config')
    assert.ok(all.includes('--strict-mcp-config'), 'claude must run with --strict-mcp-config')
    assert.ok(at >= 0 && all[at + 2]?.startsWith('--'), '--mcp-config must take exactly one value')
    return all[at + 1]
  }
  return { dir, args, mcpConfig }
}

test('a claude agent runs with only an empty set of MCP servers by default', async (t) => {
  const claude = fakeClaude(t)
  await runAgent({ vendor: 'claude', model: 'opus', prompt: 'review', schemaFile: SCHEMA, cwd: claude.dir, runDir: claude.dir, step: 'review' })
  assert.equal(claude.mcpConfig(), NO_MCP_SERVERS)
  assert.deepEqual(JSON.parse(fs.readFileSync(NO_MCP_SERVERS, 'utf8')), { mcpServers: {} })
})

test('a read-only claude agent can be given the MCP servers a repo names', async (t) => {
  const claude = fakeClaude(t)
  await runAgent({ vendor: 'claude', model: 'opus', prompt: 'review', schemaFile: SCHEMA, cwd: claude.dir, runDir: claude.dir, step: 'review', mcpConfig: '/repo/agents-mcp.json' })
  assert.equal(claude.mcpConfig(), '/repo/agents-mcp.json')
  assert.ok(claude.args().includes('--allowedTools'))
})

test("the writer, which bypasses permissions, gets the repo's agent MCP config and nothing else", async (t) => {
  const claude = fakeClaude(t)
  const settings = { ...DEFAULT_SETTINGS, agentMcpConfig: '/repo/agents-mcp.json' }
  await realWorkshop(claude.dir, 'owner/app', claude.dir, claude.dir, { vendor: 'claude', model: 'opus' }, settings).implement(claude.dir, 'build it', 'implement-pr-1')
  assert.equal(claude.mcpConfig(), '/repo/agents-mcp.json')
  assert.ok(claude.args().includes('bypassPermissions'))
})

// A `codex` on PATH that records its arguments and the author it was given, and writes a structured result to the
// file after -o, so no real agent runs.
function fakeCodex(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-codex-'))
  const argsFile = path.join(dir, 'args')
  const authorFile = path.join(dir, 'author')
  fs.writeFileSync(path.join(dir, 'codex'), [
    '#!/bin/sh',
    'cat > /dev/null',
    `printf '%s\\0' "$@" > '${argsFile}'`,
    `printf '%s' "$GIT_AUTHOR_NAME" > '${authorFile}'`,
    'while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done',
    `echo '{"status":"done","summary":"","checks":[],"blockers":[],"findings":[]}' > "$out"`,
    '',
  ].join('\n'))
  fs.chmodSync(path.join(dir, 'codex'), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous}`
  t.after(() => {
    process.env.PATH = previous
  })
  const args = () => (fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').split('\0').slice(0, -1) : [])
  const author = () => fs.readFileSync(authorFile, 'utf8')
  return { dir, args, author }
}

const valueAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

test("a codex agent never reads the owner's Codex settings, MCP servers or ChatGPT apps, and never waits for approval", async (t) => {
  const codex = fakeCodex(t)
  await runAgent({ vendor: 'codex', model: 'gpt-6.3-astra', prompt: 'review', schemaFile: SCHEMA, cwd: codex.dir, runDir: codex.dir, step: 'review' })
  const args = codex.args()
  for (const flag of CODEX_ISOLATION) assert.ok(args.includes(flag), flag)
  assert.ok(args.includes('--ignore-user-config'))
  assert.ok(args.includes('features.apps=false'))
  assert.ok(args.includes('approval_policy="never"'))
  assert.equal(valueAfter(args, '--sandbox'), 'read-only')
})

test('with codex writing, codex builds with full access as the bot, and claude reviews read-only', async (t) => {
  const codex = fakeCodex(t)
  const claude = fakeClaude(t)
  const settings = { ...DEFAULT_SETTINGS, bot: { login: 'dit-factory', name: 'dit-factory', email: 'factory@example.com' } }
  const workshop = realWorkshop(codex.dir, 'owner/app', codex.dir, codex.dir, { vendor: 'codex', model: 'gpt-6.3-astra' }, settings)
  assert.equal(workshop.reviewerVendor, 'claude')
  await workshop.implement(codex.dir, 'build it', 'implement-pr-1')
  assert.equal(valueAfter(codex.args(), '-m'), 'gpt-6.3-astra')
  assert.equal(valueAfter(codex.args(), '--sandbox'), 'danger-full-access')
  assert.equal(codex.author(), 'dit-factory')
  await workshop.breakIt(codex.dir, 'break it', 'gate-pr-1-round-1-break-it').catch(() => {})
  assert.equal(valueAfter(claude.args(), '--model'), 'opus')
  assert.equal(valueAfter(claude.args(), '--allowedTools'), 'Read,Grep,Glob')
  assert.ok(!claude.args().includes('bypassPermissions'))
})

test('with claude writing, as before, codex reviews on gpt-6.3-astra', async (t) => {
  const codex = fakeCodex(t)
  fakeClaude(t)
  const workshop = realWorkshop(codex.dir, 'owner/app', codex.dir, codex.dir, { vendor: 'claude', model: 'opus' }, DEFAULT_SETTINGS)
  assert.equal(workshop.reviewerVendor, 'codex')
  await workshop.breakIt(codex.dir, 'break it', 'gate-pr-1-round-1-break-it')
  assert.equal(valueAfter(codex.args(), '-m'), 'gpt-6.3-astra')
  assert.equal(valueAfter(codex.args(), '--sandbox'), 'read-only')
})

test('the writer comes from --writer and --model, else from the build in progress, else claude', () => {
  assert.deepEqual(chooseWriter(undefined, undefined), { vendor: 'claude', model: 'opus' })
  assert.deepEqual(chooseWriter('codex', undefined), { vendor: 'codex', model: 'gpt-6.3-astra' })
  assert.deepEqual(chooseWriter(undefined, 'sonnet'), { vendor: 'claude', model: 'sonnet' })
  const saved = { vendor: 'codex' as const, model: 'gpt-6.2-astra' }
  assert.deepEqual(chooseWriter(undefined, undefined, saved), saved)
  assert.deepEqual(chooseWriter('claude', undefined, saved), { vendor: 'claude', model: 'opus' })
  assert.deepEqual(chooseWriter('codex', 'gpt-6.3-astra', saved), { vendor: 'codex', model: 'gpt-6.3-astra' })
  assert.throws(() => chooseWriter('gemini', undefined), /--writer must be claude or codex/)
})

test("a repo that does not choose a writer gets this machine's FACTORY_WRITER, else claude", () => {
  assert.equal(machineWriter({}), 'claude')
  assert.equal(machineWriter({ FACTORY_WRITER: 'codex' }), 'codex')
  assert.equal(machineWriter({ FACTORY_WRITER: ' ' }), 'claude')
  assert.throws(() => machineWriter({ FACTORY_WRITER: 'gemini' }), /FACTORY_WRITER must be claude or codex/)
})
