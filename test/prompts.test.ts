import assert from 'node:assert/strict'
import test from 'node:test'

import { renderPrompt } from '../lib/prompts.ts'

const VALUES = { design_dir: 'factory/ready/001-x', design_files: '`Design.md`', pr_number: '1', pr_title: 'feature: x', base: 'main', branch: 'factory/001-x/pr-1', no_delegation: 'Do it yourself.' }

test('with evidence on, the prompts ask for staging video evidence exactly as they did before', () => {
  const implement = renderPrompt('implement', VALUES, { evidence: true })
  assert.match(implement, /`--no-verify`\.\n5\. Where the repo's rules call for UX evidence: .* on staging, /)
  assert.match(implement, /and why\.\n6\. Commit everything\./)
  const breakIt = renderPrompt('gate-break', VALUES, { evidence: true })
  assert.match(breakIt, /is a finding\. So is UX evidence \(the cases under `qa\/ux\/`\) .* carrying those items out\. Do not report style/)
  assert.doesNotMatch(implement + breakIt, /\{\{/)
})

test('with evidence off, no prompt asks for staging video evidence or the cases under qa/ux/', () => {
  const implement = renderPrompt('implement', VALUES, { evidence: false })
  assert.match(implement, /`--no-verify`\.\n6\. Commit everything\./)
  const breakIt = renderPrompt('gate-break', VALUES, { evidence: false })
  assert.match(breakIt, /is a finding\. Do not report style/)
  assert.doesNotMatch(implement + breakIt, /staging|UX evidence|qa\/ux|\{\{/)
})

test('a prompt with an evidence section is not rendered without being told whether evidence is on', () => {
  assert.throws(() => renderPrompt('implement', VALUES), /Prompt implement needs a value for evidence/)
})
