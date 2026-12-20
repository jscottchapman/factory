import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentChoice, Vendor } from './types.ts'

const STAGE_TIMEOUT_MS = 30 * 60 * 1000
// An agent never inherits the MCP servers in the user's own Claude config: a writer runs with bypassPermissions.
export const NO_MCP_SERVERS = path.join(import.meta.dirname, 'empty-mcp.json')

export const OTHER_VENDOR: Record<Vendor, Vendor> = { claude: 'codex', codex: 'claude' }
export const DEFAULT_MODEL: Record<Vendor, string> = { claude: 'opus', codex: 'gpt-6.3-astra' }
// Who writes a design's code when `factory build` is not told otherwise. The other vendor reviews it.
export const DEFAULT_WRITER: AgentChoice = { vendor: 'claude', model: DEFAULT_MODEL.claude }

// This machine's default writer for a repo that does not choose one: FACTORY_WRITER, else claude.
export function machineWriter(env: NodeJS.ProcessEnv = process.env): Vendor {
  const value = env.FACTORY_WRITER?.trim()
  if (!value) return DEFAULT_WRITER.vendor
  if (value === 'claude' || value === 'codex') return value
  throw new Error(`FACTORY_WRITER must be claude or codex, not ${JSON.stringify(value)}`)
}

// The writer for a build: --writer and --model when given, else what the design's build saved when it started,
// else Claude. A --writer naming another vendor than the saved one takes that vendor's default model.
export function chooseWriter(vendor: string | undefined, model: string | undefined, saved?: AgentChoice): AgentChoice {
  if (vendor !== undefined && !(vendor in OTHER_VENDOR)) throw new Error(`--writer must be claude or codex, not ${vendor}`)
  const chosen = (vendor as Vendor | undefined) ?? saved?.vendor ?? DEFAULT_WRITER.vendor
  return { vendor: chosen, model: model || (chosen === saved?.vendor ? saved.model : DEFAULT_MODEL[chosen]) }
}
export const NO_DELEGATION: Record<Vendor, string> = {
  claude: 'Do this work yourself in this Claude session. Do NOT hand any of it to Codex (`codex exec` or any other Codex call), and do not invoke skills.',
  codex: 'Do this work yourself in this Codex session. Do NOT delegate any of it to Claude (`claude -p` or any other Claude invocation). Do not read or follow files under `~/.claude/` or `.claude/skills/`.',
}

interface StageCall {
  model: string
  prompt: string
  schemaFile: string
  cwd: string
  traceFile: string
  canWrite?: boolean
  timeoutMs?: number
  env?: Record<string, string>
  // The only MCP servers a Claude agent may use (it runs with --strict-mcp-config); none when not given.
  mcpConfig?: string
}

export interface AgentCall extends Omit<StageCall, 'traceFile'> {
  vendor: Vendor
  runDir: string
  step: string
}

function runProcess(command: string, args: string[], { cwd, prompt, traceFile, timeoutMs = STAGE_TIMEOUT_MS, env }: StageCall): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const trace = fs.createWriteStream(traceFile, { flags: 'a' })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      trace.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      trace.end()
      if (code === 0) resolve(stdout)
      else reject(new Error(`${command} ended with ${code ?? signal}: ${stderr.slice(-2000)}`))
    })
    child.stdin.end(prompt)
  })
}

async function runClaude(call: StageCall): Promise<unknown> {
  const schema = fs.readFileSync(call.schemaFile, 'utf8')
  const stdout = await runProcess(
    'claude',
    ['-p', '--model', call.model, '--output-format', 'stream-json', '--verbose', '--json-schema', schema, '--strict-mcp-config', '--mcp-config', call.mcpConfig ?? NO_MCP_SERVERS, ...(call.canWrite ? ['--permission-mode', 'bypassPermissions'] : ['--allowedTools', 'Read,Grep,Glob'])],
    call,
  )
  const events = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const result = events.findLast((event) => event.type === 'result')
  if (!result || result.is_error || !result.structured_output) {
    throw new Error(`claude returned no structured result; see ${call.traceFile}`)
  }
  return result.structured_output
}

// A codex agent never reads the owner's own ~/.codex/config.toml, so it gets none of the MCP servers there, and it
// gets none of the ChatGPT account's apps either. It never stops to ask for approval, since nobody is watching.
export const CODEX_ISOLATION = ['--ignore-user-config', '-c', 'features.apps=false', '-c', 'approval_policy="never"', '-c', 'model_reasoning_effort="xhigh"']

async function runCodex(call: StageCall): Promise<unknown> {
  const lastMessageFile = call.traceFile.replace(/\.jsonl$/, '.last-message.json')
  await runProcess(
    'codex',
    ['exec', ...CODEX_ISOLATION, '-m', call.model, '--sandbox', call.canWrite ? 'danger-full-access' : 'read-only', '--json', '--output-schema', call.schemaFile, '-o', lastMessageFile, '-'],
    call,
  )
  return JSON.parse(fs.readFileSync(lastMessageFile, 'utf8'))
}

const RUNNERS = { claude: runClaude, codex: runCodex }

export function runAgent({ vendor, runDir, step, ...call }: AgentCall): Promise<unknown> {
  const traceDir = path.join(runDir, 'traces')
  fs.mkdirSync(traceDir, { recursive: true })
  return RUNNERS[vendor]({ ...call, traceFile: path.join(traceDir, `${step}.jsonl`) })
}
