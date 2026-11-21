import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { NO_MCP_SERVERS, runAgent } from '../lib/agents.ts'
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
  await realWorkshop(claude.dir, 'owner/app', claude.dir, claude.dir, 'opus', settings).implement(claude.dir, 'build it', 'implement-pr-1')
  assert.equal(claude.mcpConfig(), '/repo/agents-mcp.json')
  assert.ok(claude.args().includes('bypassPermissions'))
})
